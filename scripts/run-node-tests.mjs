import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const preload = fileURLToPath(new URL("./test-environment.mjs", import.meta.url));

const NODE_TEST_OPTIONS_WITH_VALUE = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-concurrency",
  "--test-timeout",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-coverage-include",
  "--test-coverage-exclude",
]);

export function isSlowTestFile(file) {
  return /(^|[\\/])conversation-session-decision-closure-round\d+\.test\.js$/.test(file);
}

export function parseNodeTestArgs(args) {
  const includeSlow = args.includes("--slow");
  const nodeOptions = [];
  const requested = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--slow") continue;
    if (arg.startsWith("-")) {
      nodeOptions.push(arg);
      if (!arg.includes("=") && NODE_TEST_OPTIONS_WITH_VALUE.has(arg)
        && index + 1 < args.length && !args[index + 1].startsWith("-")) {
        nodeOptions.push(args[++index]);
      }
    } else {
      requested.push(arg);
    }
  }
  return { includeSlow, nodeOptions, requested };
}

export function selectNodeTestFiles(allTests, args) {
  const { includeSlow, requested } = parseNodeTestArgs(args);
  if (requested.length) return requested;
  return includeSlow ? allTests : allTests.filter(file => !isSlowTestFile(file));
}

async function main() {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-tests-")));
  const allTests = readdirSync(path.join(root, "dist-node/tests-node"))
    .filter(name => name.endsWith(".test.js")).sort().map(name => path.join(root, "dist-node/tests-node", name));
  const { includeSlow, nodeOptions, requested } = parseNodeTestArgs(process.argv.slice(2));
  const tests = selectNodeTestFiles(allTests, process.argv.slice(2));
  if (!includeSlow && requested.length === 0) {
    const skipped = allTests.length - tests.length;
    if (skipped > 0) console.error(`[test] fast layer skipped ${skipped} slow test files; pass --slow for the full suite`);
  }
  // Process-heavy tests share one permit registry. Bound contention so short
  // lifecycle/probe deadlines measure behavior rather than parallel test load.
  const child = spawn(process.execPath, ["--test", "--test-concurrency=2", ...nodeOptions, ...tests], {
    cwd: root, stdio: "inherit", env: {
      ...process.env,
      AGENTMESH_TEST_HOME: directory,
      AGENTMESH_TEST_ORIGINAL_HOME: process.env.HOME ?? "",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${JSON.stringify(preload)}`.trim(),
    },
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => resolve(status ?? 1));
  });
  // Failed runs and remaining claims retain their registry for diagnosis; never
  // erase an unknown spawn merely because the assertions passed.
  const claims = path.join(directory, ".local/share/agentmesh/invocation-permits/claims");
  const retained = existsSync(claims) && readdirSync(claims).some(name => name.endsWith(".json"));
  if (code === 0 && !retained) rmSync(directory, { recursive: true, force: true });
  else console.error(`Test environment retained: ${directory}`);
  process.exitCode = code;
}

const invokedPath = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : "";
if (invokedPath && invokedPath === realpathSync(fileURLToPath(import.meta.url))) await main();
