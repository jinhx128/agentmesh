import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import { makeWorkspace, runCli, writeConfig, writeExecutable } from "./helpers/write-side-runtime.js";

test("call accepts three context levels, records the effective level, and rejects unsupported adapters", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const marker = path.join(workspace, "spawned"), provider = path.join(workspace, "agent.sh");
  writeExecutable(provider, `#!/usr/bin/env bash\ncat >/dev/null\nprintf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}' '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'\n`);
  const commandMarker = path.join(workspace, "command-spawned"), commandProvider = path.join(workspace, "command.sh");
  writeExecutable(commandProvider, `#!/usr/bin/env bash\necho spawned >> ${JSON.stringify(commandMarker)}\ncat >/dev/null\nprintf 'answer'\n`);
  const config = writeConfig(workspace, `[agents.worker]\nadapter = "codex-cli"\ncommand = ${JSON.stringify(provider)}\nargs = []\nmodel = "fixture"\ncapabilities = ["plan"]\n\n[agents.command_worker]\nadapter = "command"\ncommand = ${JSON.stringify(commandProvider)}\nargs = []\nstdin = true\ncapabilities = ["plan"]\n`);
  for (const level of ["full", "skills", "lean"] as const) {
    const result = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--context", level, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.context_level, level);
    assert.equal(output.output, "answer");
  }
  const rejected = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--context", "minimal", "--json"]);
  assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /--context must be one of: full, skills, lean/);
  const unsupported = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "command_worker", "--prompt", "hi", "--context", "skills", "--json"]);
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /CONTEXT_LEVEL_UNSUPPORTED/);
  assert.throws(() => readFileSync(commandMarker), /ENOENT/);
  const invalid = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--context", "tiny"]);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /must be one of: full, skills, lean/);
  const purpose = runCli(workspace, ["--config", config, "call", "--agent", "worker", "--prompt", "hi", "--purpose", "review"]);
  assert.equal(purpose.status, 2);
  assert.match(purpose.stderr, /unsupported option: --purpose/);
});
