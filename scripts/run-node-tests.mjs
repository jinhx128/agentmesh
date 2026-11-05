import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-tests-")));
const preload = fileURLToPath(new URL("./test-environment.mjs", import.meta.url));
const requested = process.argv.slice(2);
const tests = requested.length ? requested : readdirSync(path.join(root, "dist-node/tests-node"))
  .filter(name => name.endsWith(".test.js")).sort().map(name => path.join(root, "dist-node/tests-node", name));
// Process-heavy tests share one permit registry. Bound contention so short
// lifecycle/probe deadlines measure behavior rather than parallel test load.
const child = spawn(process.execPath, ["--test", "--test-concurrency=2", ...tests], {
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
