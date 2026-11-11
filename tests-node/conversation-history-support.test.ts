import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationCapabilities } from "../packages/runtime/src/conversations/capabilities.js";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";

const tools = [
  { id: "claude-code-cli", command: "claude", version: "2.1.319 (Claude Code)", help: "--bare auto-memory --safe-mode --tools --session-id --resume" },
  { id: "codex-cli", command: "codex", version: "codex-cli 0.167.0", help: "resume --json --sandbox --skip-git-repo-check --ephemeral --ignore-rules" },
  { id: "opencode-cli", command: "opencode", version: "opencode v2.2.6", help: "run api --format --session --agent --model --standalone --archived" },
];

for (const tool of tools) test(`${tool.command} supports selective history without model probes or expiring per-model evidence`, async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-history-support-")));
  const previousPath = process.env.PATH, previousHome = process.env.CODEX_HOME;
  mkdirSync(path.join(root, "bin")); mkdirSync(path.join(root, "codex"));
  mkdirSync(path.join(root, "authority"));
  writeFileSync(path.join(root, "codex/config.toml"), "", { mode: 0o600 });
  const binary = path.join(root, "bin", tool.command), calls = path.join(root, "calls.json");
  writeFileSync(calls, "[]");
  const install = (version: string) => writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (args.includes('--version')) console.log(${JSON.stringify(version)});
else if (args.includes('--help')) console.log(${JSON.stringify(tool.help)});
else { fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify([...JSON.parse(fs.readFileSync(${JSON.stringify(calls)})), args])); process.exitCode = 1; }
`, { mode: 0o700 });
  install(tool.version);
  process.env.PATH = path.join(root, "bin") + path.delimiter + previousPath;
  process.env.CODEX_HOME = path.join(root, "codex");
  const capabilities = new ConversationCapabilities(path.join(root, "authority"));
  try {
    for (const model of ["model-a", "model-b"]) for (const reasoningEffort of ["none", "high"]) {
      const profile = { toolId: tool.id, model, reasoningEffort };
      await prepareConversationProvider(profile, { historyIsolation: true });
      assert.deepEqual(await capabilities.status(profile), { state: "verified" });
      assert.deepEqual(await capabilities.request(profile), { state: "verified" });
      assert.equal(capabilities.activeCount(), 0);
    }
    assert.deepEqual(JSON.parse(readFileSync(calls, "utf8")), [], "capability reads must never start paid model calls");
    install(tool.version.replace(/\d+\.\d+\.\d+/, "99.0.0"));
    assert.equal((await capabilities.status({ toolId: tool.id, model: "model-a", reasoningEffort: "none" })).state, "unverified", "unrecognized CLI versions must not inherit the integrated contract");
  } finally {
    await capabilities.stop(); process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});
