import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { prepareAdapterInvocation, type AdapterInvocationAgent } from "../packages/runtime/src/adapters/invocation.js";
import { ATTACHMENT_IMPORT_TTL_MS, cleanupExpiredAttachments, importStdinAttachment, resolveImportedAttachment, stageAttachments, validateAttachmentInputs } from "../packages/runtime/src/attachments.js";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import { cliPath, makeWorkspace, runCli, writeConfig, writeExecutable } from "./helpers/write-side-runtime.js";

function runCliStdin(workspace: string, args: string[], input: Buffer | string) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: workspace,
    encoding: "utf-8",
    env: { ...process.env, AGENTMESH_RUNTIME_WORKER: "1", HOME: path.join(workspace, ".home") },
    input,
  });
}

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
  assert.equal(opencode.command.filter(item => item === "--file").length, 1);
  assert.ok(opencode.command.includes("/tmp/staged/shot.png"));
  assert.equal(opencode.command.includes("/tmp/staged/report.pdf"), false, "OpenCode native file flags only carry image files");
  assert.equal(opencode.command.at(-1), "inspect");

  const claude = prepareAdapterInvocation(agent("claude-code-cli", "claude"), { prompt: "inspect", attachments });
  assert.deepEqual(claude.command.slice(claude.command.indexOf("--add-dir"), claude.command.indexOf("--add-dir") + 2), ["--add-dir", "/tmp/staged"]);
  assert.equal(claude.stdin, "inspect");
});

test("agentmesh call stages --file attachments and sends extracted file content to the provider", async () => {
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

  const result = await captureSideRuntimeCli(workspace, [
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

test("agentmesh call rejects missing --file attachments before recording a call", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "noop.sh");
  writeExecutable(reader, "#!/usr/bin/env bash\ncat >/dev/null\nprintf ok\\n");
  const config = writeConfig(workspace, `[agents.reader]\nadapter = "command"\ncommand = ${JSON.stringify(reader)}\nargs = []\ncapabilities = ["review"]\nstdin = true\n`);
  const result = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "x", "--file", "missing.pdf"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /attachment not found: missing\.pdf/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "calls")), false);
});

test("agentmesh run create stages --file attachments for every stage prompt and provider invocation", async () => {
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
    'if grep -q "attachments.md" "$prompt_file" && grep -q "report.csv" "$prompt_file" && ! grep -q "alpha,42" "$prompt_file"; then',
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

  const created = await captureSideRuntimeCli(workspace, [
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

  const validated = await captureSideRuntimeCli(workspace, ["--config", config, "run", "validate", "attach-run", "--json"]);
  assert.equal(validated.status, 0, validated.stderr);

  const prompt = await captureSideRuntimeCli(workspace, ["--config", config, "run", "prompt", "attach-run", "--node", "plan"]);
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /## Attachments/);
  assert.doesNotMatch(prompt.stdout, /alpha,42/);
  assert.match(prompt.stdout, /attachments\.md/);
  assert.match(prompt.stdout, /shot\.png/);

  const dispatch = await captureSideRuntimeCli(workspace, ["--config", config, "run", "dispatch", "attach-run", "--node", "plan"]);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  assert.match(readFileSync(path.join(runDir, "plan.md"), "utf-8"), /SAW_ATTACHMENT/);
  const stagePrompt = readFileSync(path.join(runDir, "prompts", "plan.md"), "utf-8");
  assert.doesNotMatch(stagePrompt, /alpha,42/);
  assert.match(stagePrompt, /attachments\.md/);
  assert.match(stagePrompt, /attachments\/report\.csv/);

  const missing = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "missing", "--file", "missing.pdf", "--run-id", "missing-run",
  ]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /attachment not found: missing\.pdf/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "missing-run")), false);
});

test("call deduplicates --file inputs before the attachment count limit and rejects missing values", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "dup-reader.sh");
  writeExecutable(reader, "#!/usr/bin/env bash\nset -euo pipefail\ncat >/dev/null\nprintf ok\\n");
  const config = writeConfig(workspace, `[agents.reader]\nadapter = "command"\ncommand = ${JSON.stringify(reader)}\nargs = []\ncapabilities = ["review"]\nstdin = true\n`);
  writeFileSync(path.join(workspace, "report.csv"), "alpha,42\n");
  const duplicateArgs = Array.from({ length: 36 }, () => ["--file", "report.csv"]).flat();
  const result = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "dedupe", ...duplicateArgs, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { call_id: string; attachments: unknown[] };
  assert.equal(payload.attachments.length, 1);
  const missingValue = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "x", "--file"]);
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /--file requires a path/);
  assert.equal(readdirSync(path.join(workspace, ".agentmesh", "calls")).length, 1);
});

test("call with --prompt-file and --file passes the merged staged prompt to prompt-file adapters", async () => {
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
  const result = await captureSideRuntimeCli(workspace, [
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

test("run create applies context policy to --file attachments and redacts their document", async () => {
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
  const denied = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "denied attachment", "--file", "secret.txt", "--run-id", "denied-attach",
  ]);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /denied_paths|denied/i);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "denied-attach")), false);
  const allowed = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "redacted attachment", "--file", "token.txt", "--run-id", "redacted-attach",
  ]);
  assert.equal(allowed.status, 0, allowed.stderr);
  const document = readFileSync(path.join(workspace, ".agentmesh", "runs", "redacted-attach", "attachments.md"), "utf-8");
  assert.match(document, /TOKEN=\[REDACTED\]/);
  assert.doesNotMatch(document, /TOKEN=visible/);
});

test("attachments import --stdin creates a workspace-bound handle that call and run create stage as original bytes", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const reader = path.join(workspace, "handle-reader.sh");
  writeExecutable(reader, "#!/usr/bin/env bash\nset -euo pipefail\ncat >/dev/null\nprintf ok\\n");
  const config = writeConfig(workspace, `[agents.reader]\nadapter = "command"\ncommand = ${JSON.stringify(reader)}\nargs = []\ncapabilities = ["plan", "review"]\nstdin = true\n`);
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89]);

  const imported = runCliStdin(workspace, ["attachments", "import", "--stdin", "--name", "shot.png", "--json"], image);
  assert.equal(imported.status, 0, imported.stderr);
  const handle = JSON.parse(imported.stdout) as { id: string; name: string; mime_type: string; size: number; sha256: string; expires_at: string; workspace: string; created_at: string };
  assert.match(handle.id, /^att-[0-9a-f-]{36}$/);
  assert.equal(handle.name, "shot.png");
  assert.equal(handle.mime_type, "image/png");
  assert.equal(handle.size, image.length);
  assert.equal(handle.workspace, realpathSync(workspace));
  assert.ok(Date.parse(handle.expires_at) - Date.parse(handle.created_at) === ATTACHMENT_IMPORT_TTL_MS, "handles carry a short expiry");

  const call = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "看截图", "--attachment", handle.id, "--json"]);
  assert.equal(call.status, 0, call.stderr);
  const payload = JSON.parse(call.stdout) as { call_id: string; attachments: Array<{ name: string; path: string; mime_type: string; sha256: string }> };
  assert.deepEqual(payload.attachments.map(item => [item.name, item.path, item.mime_type, item.sha256]), [
    ["shot.png", "attachments/shot.png", "image/png", handle.sha256],
  ]);
  const callDir = path.join(workspace, ".agentmesh", "calls", payload.call_id);
  assert.deepEqual(readFileSync(path.join(callDir, "attachments", "shot.png")), image);
  assert.match(readFileSync(path.join(callDir, "prompt.md"), "utf-8"), /Image file:/);

  const workflow = path.join(workspace, "handle-flow.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'name = "Handle Flow"',
    'stages = ["plan"]',
    'description = "Run one handle-aware plan."',
    'when_to_use = ["Testing imported attachments."]',
    'packet_artifacts = ["request.md", "plan.md"]',
    'quality_gates = ["plan written"]',
    "",
  ].join("\n"));
  const created = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "检查截图", "--attachment", handle.id, "--run-id", "handle-run",
  ]);
  assert.equal(created.status, 0, created.stderr);
  const runDir = path.join(workspace, ".agentmesh", "runs", "handle-run");
  assert.deepEqual(readFileSync(path.join(runDir, "attachments", "shot.png")), image);
  assert.match(readFileSync(path.join(runDir, "attachments.md"), "utf-8"), /Image file:/);

  const otherWorkspace = makeWorkspace();
  test.after(() => rmSync(otherWorkspace, { recursive: true, force: true }));
  mkdirSync(path.join(otherWorkspace, ".agentmesh"));
  const wrongWorkspace = spawnSync(process.execPath, [cliPath, "--config", config, "call", "--agent", "reader", "--prompt", "x", "--attachment", handle.id], {
    cwd: otherWorkspace,
    encoding: "utf-8",
    env: { ...process.env, AGENTMESH_RUNTIME_WORKER: "1", HOME: path.join(workspace, ".home") },
  });
  assert.equal(wrongWorkspace.status, 2);
  assert.match(wrongWorkspace.stderr, /not authorized for workspace/);
  assert.equal(existsSync(path.join(otherWorkspace, ".agentmesh", "calls")), false);

  const missingHandle = "att-00000000-0000-4000-8000-000000000000";
  const missing = await captureSideRuntimeCli(workspace, ["--config", config, "call", "--agent", "reader", "--prompt", "x", "--attachment", missingHandle]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /attachment handle not found/);
  assert.match(missing.stderr, /agentmesh attachments import --stdin/);
  assert.equal(readdirSync(path.join(workspace, ".agentmesh", "calls")).length, 1, "failed handles do not record a call");
});

test("imported attachment handles reject expired, tampered, and malformed inputs", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const previousHome = process.env.AGENTMESH_HOME;
  process.env.AGENTMESH_HOME = path.join(workspace, ".home");
  test.after(() => {
    if (previousHome === undefined) delete process.env.AGENTMESH_HOME;
    else process.env.AGENTMESH_HOME = previousHome;
  });
  const bytes = Buffer.from("name,amount\nalpha,42\n");
  const imported = importStdinAttachment(bytes, { name: "report.csv", workspace });
  assert.equal(imported.mime_type, "text/csv");
  assert.equal(resolveImportedAttachment(imported.id, workspace).metadata.sha256, imported.sha256);
  assert.throws(
    () => resolveImportedAttachment(imported.id, workspace, new Date(Date.parse(imported.expires_at) + 1)),
    /attachment handle expired/,
  );
  const importsDir = path.join(workspace, ".home", ".local", "share", "agentmesh", "attachment-imports-v1");
  assert.equal(existsSync(path.join(importsDir, `${imported.id}.json`)), false, "expired handle metadata is cleaned up");
  assert.equal(existsSync(path.join(importsDir, `${imported.id}.bin`)), false, "expired handle content is cleaned up");
  assert.throws(() => resolveImportedAttachment("att-not-a-handle", workspace), /invalid attachment handle/);
  const tampered = importStdinAttachment(bytes, { name: "tampered.csv", workspace });
  writeFileSync(path.join(importsDir, `${tampered.id}.bin`), "tampered bytes\n");
  assert.throws(() => resolveImportedAttachment(tampered.id, workspace), /content check failed/);
  const sweep = importStdinAttachment(bytes, { name: "sweep.csv", workspace });
  cleanupExpiredAttachments(new Date(Date.parse(sweep.expires_at) + 1));
  assert.equal(existsSync(path.join(importsDir, `${sweep.id}.json`)), false, "sweep removes expired metadata");
  assert.equal(existsSync(path.join(importsDir, `${sweep.id}.bin`)), false, "sweep removes expired content");
  const sanitized = importStdinAttachment(Buffer.from(""), { name: "../evil.txt", workspace });
  assert.equal(sanitized.name, "evil.txt");
});

test("attachment count limit covers --file and imported handles together", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const previousHome = process.env.AGENTMESH_HOME;
  process.env.AGENTMESH_HOME = path.join(workspace, ".home");
  test.after(() => {
    if (previousHome === undefined) delete process.env.AGENTMESH_HOME;
    else process.env.AGENTMESH_HOME = previousHome;
  });
  writeFileSync(path.join(workspace, "one.txt"), "one");
  const handles = Array.from({ length: 32 }, (_, index) =>
    importStdinAttachment(Buffer.from(`handle-${index}`), { name: `h${index}.txt`, workspace }).id);
  assert.throws(
    () => validateAttachmentInputs(["one.txt"], handles, workspace),
    /too many attachments: 33 \(max 32\)/,
  );
  const recordDir = path.join(workspace, "record");
  mkdirSync(recordDir);
  assert.throws(
    () => stageAttachments(["one.txt"], workspace, recordDir, handles),
    /too many attachments: 33 \(max 32\)/,
  );
  assert.equal(existsSync(path.join(recordDir, "attachments")), false, "rejected attachments are not staged");
});

test("duplicate imported attachment handles count and stage once", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const previousHome = process.env.AGENTMESH_HOME;
  process.env.AGENTMESH_HOME = path.join(workspace, ".home");
  test.after(() => {
    if (previousHome === undefined) delete process.env.AGENTMESH_HOME;
    else process.env.AGENTMESH_HOME = previousHome;
  });
  const handle = importStdinAttachment(Buffer.from("handle"), { name: "shot.png", workspace });
  assert.doesNotThrow(() => validateAttachmentInputs([], Array(40).fill(handle.id), workspace));
  const recordDir = path.join(workspace, "duplicate-record");
  mkdirSync(recordDir);
  const staged = stageAttachments([], workspace, recordDir, [handle.id, handle.id, handle.id]);
  assert.equal(staged.length, 1);
  assert.deepEqual(readdirSync(path.join(recordDir, "attachments")), ["shot.png"]);
});

test("expired handle cleanup never follows a mismatched metadata id", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const previousHome = process.env.AGENTMESH_HOME;
  process.env.AGENTMESH_HOME = path.join(workspace, ".home");
  test.after(() => {
    if (previousHome === undefined) delete process.env.AGENTMESH_HOME;
    else process.env.AGENTMESH_HOME = previousHome;
  });
  const importsDir = path.join(workspace, ".home", ".local", "share", "agentmesh", "attachment-imports-v1");
  const tampered = importStdinAttachment(Buffer.from("tampered"), { name: "tampered.txt", workspace });
  const other = importStdinAttachment(Buffer.from("other"), { name: "other.txt", workspace });
  const metadataPath = path.join(importsDir, `${tampered.id}.json`);
  const metadata = JSON.parse(readFileSync(metadataPath, "utf-8"));
  writeFileSync(metadataPath, JSON.stringify({ ...metadata, id: other.id, expires_at: new Date(0).toISOString() }));
  cleanupExpiredAttachments(new Date());
  assert.equal(existsSync(path.join(importsDir, `${tampered.id}.json`)), false);
  assert.equal(existsSync(path.join(importsDir, `${tampered.id}.bin`)), false);
  assert.equal(existsSync(path.join(importsDir, `${other.id}.json`)), true, "other handle metadata stays");
  assert.equal(existsSync(path.join(importsDir, `${other.id}.bin`)), true, "other handle content stays");
  assert.equal(resolveImportedAttachment(other.id, workspace).metadata.name, "other.txt");
});

test("run create applies context policy limits to imported attachment handles", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const workflow = path.join(workspace, "handle-policy.toml");
  writeFileSync(workflow, [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    'name = "Handle Policy Flow"',
    'stages = ["plan"]',
    'description = "Run one handle policy plan."',
    'when_to_use = ["Testing handle policy."]',
    'packet_artifacts = ["request.md", "plan.md"]',
    'quality_gates = ["plan written"]',
    "",
  ].join("\n"));
  const config = writeConfig(workspace, [
    "[context_policy]",
    "max_files = 1",
    "max_bytes = 100",
    "",
    "[agents.reader]",
    'adapter = "command"',
    `command = ${JSON.stringify(process.execPath)}`,
    "args = []",
    'capabilities = ["plan"]',
    "",
  ].join("\n"));
  writeFileSync(path.join(workspace, "one.txt"), "one");
  const imported = runCliStdin(workspace, ["attachments", "import", "--stdin", "--name", "report.csv", "--json"], "name,amount\nalpha,42\n");
  assert.equal(imported.status, 0, imported.stderr);
  const handle = JSON.parse(imported.stdout) as { id: string };
  const handleOnly = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "handle only", "--attachment", handle.id, "--run-id", "handle-only",
  ]);
  assert.equal(handleOnly.status, 0, handleOnly.stderr);
  const mixed = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "mixed", "--file", "one.txt", "--attachment", handle.id, "--run-id", "mixed-handle",
  ]);
  assert.equal(mixed.status, 2);
  assert.match(mixed.stderr, /context_policy max_files exceeded: 2 > 1/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "mixed-handle")), false);
  writeConfig(workspace, [
    "[context_policy]",
    "max_bytes = 4",
    "",
    "[agents.reader]",
    'adapter = "command"',
    `command = ${JSON.stringify(process.execPath)}`,
    "args = []",
    'capabilities = ["plan"]',
    "",
  ].join("\n"));
  const tooLarge = await captureSideRuntimeCli(workspace, [
    "--config", config, "run", "create", "--workflow-file", workflow, "--assign", "plan=reader",
    "--task", "too large", "--attachment", handle.id, "--run-id", "handle-too-large",
  ]);
  assert.equal(tooLarge.status, 2);
  assert.match(tooLarge.stderr, /context_policy max_bytes exceeded: 21 > 4/);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs", "handle-too-large")), false);
});
