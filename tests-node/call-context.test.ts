import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeWorkspace, runCli, writeConfig, writeExecutable } from "./helpers/write-side-runtime.js";

test("explicit minimal rejects before a provider runs and full or lean records its effective profile", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const marker = path.join(workspace, "spawned"), provider = path.join(workspace, "agent.sh");
  writeExecutable(provider, `#!/usr/bin/env bash\necho spawned >> ${JSON.stringify(marker)}\ncat >/dev/null\nprintf 'answer'\n`);
  const config = writeConfig(workspace, `[agents.worker]\nadapter = "command"\ncommand = ${JSON.stringify(provider)}\nargs = []\nstdin = true\ncapabilities = ["plan"]\n`);
  const rejected = runCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--context", "minimal", "--json"]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /CALL_CONTEXT_UNSUPPORTED/);
  assert.throws(() => readFileSync(marker), /ENOENT/);
  const lean = runCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--context", "lean", "--json"]);
  assert.equal(lean.status, 0, lean.stderr);
  assert.equal(JSON.parse(lean.stdout).context_profile, "lean");
  assert.equal(readFileSync(marker, "utf8"), "spawned\n");
  const invalid = runCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--context", "tiny"]);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /must be full, lean, or minimal/);
});
