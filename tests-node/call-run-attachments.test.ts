import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { prepareAdapterInvocation, type AdapterInvocationAgent } from "../packages/runtime/src/adapters/invocation.js";
import { makeWorkspace, runCli, writeConfig, writeExecutable } from "./helpers/write-side-runtime.js";

function agent(adapter: string, command: string): AdapterInvocationAgent {
  return {
    id: `test-${adapter}`,
    adapter,
    command,
    args: adapter === "codex-cli" ? ["exec", "--skip-git-repo-check"]
      : adapter === "claude-code-cli" ? ["-p"]
      : adapter === "opencode-cli" ? ["run"]
      : [],
    model: adapter === "antigravity-cli" ? undefined : "test-model",
    context_level: "full",
  };
}

test("provider invocations pass staged files through native attachment flags where supported", () => {
  const attachments = [
    { name: "shot.png", path: "/tmp/staged/shot.png", mime_type: "image/png" },
    { name: "report.pdf", path: "/tmp/staged/report.pdf", mime_type: "application/pdf" },
  ];
  const codex = prepareAdapterInvocation(agent("codex-cli", "codex"), { prompt: "inspect", attachments });
  assert.deepEqual(codex.command.slice(codex.command.indexOf("-i"), codex.command.indexOf("-i") + 2), ["-i", "/tmp/staged/shot.png"]);
  assert.equal(codex.command.includes("/tmp/staged/report.pdf"), false, "Codex image flag only carries image files");
  assert.equal(codex.stdin, "inspect");

  const opencode = prepareAdapterInvocation(agent("opencode-cli", "opencode"), { prompt: "inspect", attachments });
  assert.equal(opencode.command.filter(item => item === "--file").length, 2);
  assert.ok(opencode.command.includes("/tmp/staged/shot.png"));
  assert.ok(opencode.command.includes("/tmp/staged/report.pdf"));
  assert.equal(opencode.command.at(-1), "inspect");

  const claude = prepareAdapterInvocation(agent("claude-code-cli", "claude"), { prompt: "inspect", attachments });
  assert.deepEqual(claude.command.slice(claude.command.indexOf("--add-dir"), claude.command.indexOf("--add-dir") + 2), ["--add-dir", "/tmp/staged"]);
  assert.equal(claude.stdin, "inspect");
});

test("agentmesh call stages --file attachments and sends extracted file content to the provider", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const stdinFile = path.join(workspace, "provider-stdin.txt");
  const reader = path.join(workspace, "attachment-reader.sh");
  writeExecutable(reader, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `cat > ${JSON.stringify(stdinFile)}`,
    "printf 'attachment answer\\n'",
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[agents.reader]",
    'adapter = "command"',
    `command = ${JSON.stringify(reader)}`,
    "args = []",
    'capabilities = ["review"]',
    "stdin = true",
    "",
  ].join("\n"));
  writeFileSync(path.join(workspace, "report.csv"), "name,amount\nalpha,42\n");
  writeFileSync(path.join(workspace, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));

  const result = runCli(workspace, [
    "--config", config, "call", "--agent", "reader", "--prompt", "请检查附件",
    "--file", "report.csv", "--file", "blob.bin", "--json",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { call_id: string; status: string; attachments: Array<{ name: string; path: string; mime_type: string }> };
  assert.equal(payload.status, "success");
  assert.deepEqual(payload.attachments.map(item => [item.name, item.path, item.mime_type]), [
    ["report.csv", "attachments/report.csv", "text/csv"],
    ["blob.bin", "attachments/blob.bin", "application/octet-stream"],
  ]);
  const callsDir = path.join(workspace, ".agentmesh", "calls");
  assert.equal(readdirSync(callsDir).length, 1);
  const callDir = path.join(callsDir, payload.call_id);
  assert.equal(readFileSync(path.join(callDir, "attachments", "report.csv"), "utf-8"), "name,amount\nalpha,42\n");
  const record = JSON.parse(readFileSync(path.join(callDir, "call.json"), "utf-8"));
  assert.equal(record.attachments.length, 2);
  assert.match(record.attachments[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(record.attachments[0].size, Buffer.byteLength("name,amount\nalpha,42\n"));
  const prompt = readFileSync(path.join(callDir, "prompt.md"), "utf-8");
  assert.match(prompt, /## Attachments/);
  assert.match(prompt, /report\.csv/);
  assert.match(prompt, /alpha,42/);
  const stdin = readFileSync(stdinFile, "utf-8");
  assert.match(stdin, /请检查附件/);
  assert.match(stdin, /## Attachments/);
  assert.match(stdin, /alpha,42/);
  assert.match(stdin, /blob\.bin/);
  assert.match(stdin, /No readable text was extracted/);
  assert.ok(stdin.includes(path.join("attachments", "report.csv")), "prompt names the staged file path");
});

test("agentmesh call rejects missing --file attachments before recording a call", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "noop.sh");
  writeExecutable(reader, "#!/usr/bin/env bash\ncat >/dev/null\nprintf ok\\n");
  const config = writeConfig(workspace, `[agents.reader]\nadapter = "command"\ncommand = ${JSON.stringify(reader)}\nargs = []\ncapabilities = ["review"]\nstdin = true\n`);
  const result = runCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "x", "--file", "missing.pdf"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /attachment not found: missing\.pdf/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "calls")), false);
});

test("agentmesh run create stages --file attachments for every stage prompt and provider invocation", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "stage-reader.sh");
  writeExecutable(reader, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "prompt_file=''",
    "output_file=''",
    "while [[ $# -gt 0 ]]; do",
    '  case "$1" in',
    '    --prompt-file) prompt_file="$2"; shift 2 ;;',
    '    --output-file) output_file="$2"; shift 2 ;;',
    "    *) shift ;;",
    "  esac",
    "done",
    'if grep -q "alpha,42" "$prompt_file" && grep -q "report.csv" "$prompt_file"; then',
    "  printf '# Plan\\n\\nSAW_ATTACHMENT\\n' > \"$output_file\"",
    "else",
    "  printf '# Plan\\n\\nMISSING_ATTACHMENT\\n' > \"$output_file\"",
    "fi",
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[agents.reader]",
    'adapter = "command"',
    `command = ${JSON.stringify(reader)}`,
    "args = []",
    'capabilities = ["plan", "execute", "review", "decide"]',
    'prompt_file_arg = "--prompt-file"',
    'output_file_arg = "--output-file"',
    "",
  ].join("\n"));
  const workflow = path.join(workspace, "attachment-flow.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'name = "Attachment Flow"',
    'stages = ["plan"]',
    'description = "Run one attachment-aware plan."',
    'when_to_use = ["Testing attachments."]',
    'packet_artifacts = ["request.md", "plan.md"]',
    'quality_gates = ["plan written"]',
    "",
  ].join("\n"));
  writeFileSync(path.join(workspace, "report.csv"), "name,amount\nalpha,42\n");
  writeFileSync(path.join(workspace, "shot.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]));

  const created = runCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "检查用户附件", "--file", "report.csv", "--file", "shot.png", "--run-id", "attach-run", "--title", "附件测试",
  ]);
  assert.equal(created.status, 0, created.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "attach-run");
  const status = JSON.parse(readFileSync(path.join(runDir, "status.json"), "utf-8"));
  assert.deepEqual(status.attachments.map((item: { name: string; path: string; mime_type: string }) => [item.name, item.path, item.mime_type]), [
    ["report.csv", "attachments/report.csv", "text/csv"],
    ["shot.png", "attachments/shot.png", "image/png"],
  ]);
  assert.equal(readFileSync(path.join(runDir, "attachments", "report.csv"), "utf-8"), "name,amount\nalpha,42\n");
  const attachmentDoc = readFileSync(path.join(runDir, "attachments.md"), "utf-8");
  assert.match(attachmentDoc, /## Attachments/);
  assert.match(attachmentDoc, /alpha,42/);
  assert.match(attachmentDoc, /Image file:/);
  assert.match(readFileSync(path.join(runDir, "artifacts.toml"), "utf-8"), /\[artifacts\.attachments\][\s\S]*kind = "attachment"/);

  const validated = runCli(workspace, ["--config", config, "run", "validate", "attach-run", "--json"]);
  assert.equal(validated.status, 0, validated.stderr);

  const prompt = runCli(workspace, ["--config", config, "run", "prompt", "attach-run", "--node", "plan"]);
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /## Attachments/);
  assert.match(prompt.stdout, /alpha,42/);
  assert.match(prompt.stdout, /shot\.png/);

  const dispatch = runCli(workspace, ["--config", config, "run", "dispatch", "attach-run", "--node", "plan"]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /SAW_ATTACHMENT/);
  assert.match(readFileSync(path.join(runDir, "prompts", "plan.md"), "utf-8"), /alpha,42/);

  const missing = runCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "missing", "--file", "missing.pdf", "--run-id", "missing-run",
  ]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /attachment not found: missing\.pdf/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "missing-run")), false);
});

test("call deduplicates --file inputs before the attachment count limit and rejects missing values", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "dup-reader.sh");
  writeExecutable(reader, "#!/usr/bin/env bash\nset -euo pipefail\ncat >/dev/null\nprintf ok\\n");
  const config = writeConfig(workspace, `[agents.reader]\nadapter = "command"\ncommand = ${JSON.stringify(reader)}\nargs = []\ncapabilities = ["review"]\nstdin = true\n`);
  writeFileSync(path.join(workspace, "report.csv"), "alpha,42\n");
  const duplicateArgs = Array.from({ length: 36 }, () => ["--file", "report.csv"]).flat();
  const result = runCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "dedupe", ...duplicateArgs, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { call_id: string; attachments: unknown[] };
  assert.equal(payload.attachments.length, 1);
  const missingValue = runCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "x", "--file"]);
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /--file requires a path/);
  assert.equal(readdirSync(path.join(workspace, ".agentmesh", "calls")).length, 1);
});

test("call with --prompt-file and --file passes the merged staged prompt to prompt-file adapters", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "prompt-file-reader.sh");
  writeExecutable(reader, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "prompt_file=''",
    "while [[ $# -gt 0 ]]; do",
    '  case "$1" in',
    '    --prompt-file) prompt_file="$2"; shift 2 ;;',
    "    *) shift ;;",
    "  esac",
    "done",
    'if grep -q "BASE_PROMPT" "$prompt_file" && grep -q "alpha,42" "$prompt_file"; then',
    "  printf 'MERGED_OK\\n'",
    "else",
    "  printf 'MISSING_MATERIAL\\n'",
    "  exit 3",
    "fi",
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[agents.reader]",
    'adapter = "command"',
    `command = ${JSON.stringify(reader)}`,
    "args = []",
    'capabilities = ["review"]',
    'prompt_file_arg = "--prompt-file"',
    "",
  ].join("\n"));
  writeFileSync(path.join(workspace, "base.md"), "BASE_PROMPT\n");
  writeFileSync(path.join(workspace, "report.csv"), "alpha,42\n");
  const result = runCli(workspace, [
    "--config", config, "call", "--agent", "reader",
    "--prompt-file", "base.md", "--file", "report.csv", "--json",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { call_id: string; status: string; output: string };
  assert.equal(payload.status, "success");
  assert.match(payload.output, /MERGED_OK/);
  const prompt = readFileSync(path.join(workspace, ".agentmesh", "calls", payload.call_id, "prompt.md"), "utf-8");
  assert.match(prompt, /BASE_PROMPT/);
  assert.match(prompt, /alpha,42/);
});

test("run create applies context policy to --file attachments and redacts their document", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(workspace, [
    "[context_policy]",
    "max_files = 2",
    'denied_paths = ["secret.txt"]',
    'redact_patterns = ["TOKEN=[A-Za-z0-9]+"]',
    "",
    "[agents.reader]",
    'adapter = "command"',
    `command = ${JSON.stringify(process.execPath)}`,
    "args = []",
    'capabilities = ["plan"]',
    "",
  ].join("\n"));
  const workflow = path.join(workspace, "policy-attachment.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'name = "Policy Attachment Flow"',
    'stages = ["plan"]',
    'description = "Run one policy-aware plan."',
    'when_to_use = ["Testing attachment policy."]',
    'packet_artifacts = ["request.md", "plan.md"]',
    'quality_gates = ["plan written"]',
    "",
  ].join("\n"));
  writeFileSync(path.join(workspace, "secret.txt"), "TOKEN=supersecret\n");
  writeFileSync(path.join(workspace, "token.txt"), "TOKEN=visible\n");
  const denied = runCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "denied attachment", "--file", "secret.txt", "--run-id", "denied-attach",
  ]);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /denied_paths|denied/i);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "denied-attach")), false);
  const allowed = runCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "redacted attachment", "--file", "token.txt", "--run-id", "redacted-attach",
  ]);
  assert.equal(allowed.status, 0, allowed.stderr);
  const document = readFileSync(path.join(workspace, ".agentmesh", "runs", "redacted-attach", "attachments.md"), "utf-8");
  assert.match(document, /TOKEN=\[REDACTED\]/);
  assert.doesNotMatch(document, /TOKEN=visible/);
});
