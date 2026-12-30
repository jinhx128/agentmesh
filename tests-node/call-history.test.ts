import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  markCallResult,
  completeCallRecord,
  createCallRecord,
  formatCallIdTimestamp,
  listCallRecords,
  listCallResultEvents,
  readCallRecord,
} from "../packages/runtime/src/calls/history.js";
import { listRegisteredWorkspaces } from "../packages/runtime/src/workspaces/registry.js";
import { captureSideRuntimeCli } from "./helpers/cli-in-process.js";
import { cliPath, makeWorkspace, writeConfig, writeExecutable } from "./helpers/write-side-runtime.js";

function writeCommandAgentConfig(
  workspace: string,
  agentId: string,
  command: string,
  extraLines: string[] = [],
): string {
  mkdirSync(path.join(workspace, ".agentmesh"), { recursive: true });
  writeConfig(workspace, [
    `[agents.${agentId}]`,
    `label = ${JSON.stringify(agentId)}`,
    'adapter = "command"',
    `command = ${JSON.stringify(command)}`,
    "args = []",
    'capabilities = ["plan"]',
    ...extraLines,
    "",
  ].join("\n"));
  return path.join(workspace, ".home", ".config", "agentmesh", "config.toml");
}

function onlyCallDir(workspace: string): string {
  const callsDir = path.join(workspace, ".agentmesh", "calls");
  const entries = readdirSync(callsDir);
  assert.equal(entries.length, 1);
  return path.join(callsDir, entries[0]);
}

test("direct call ids use local second precision without ISO separators", () => {
  const previousTimezone = process.env.TZ;
  try {
    process.env.TZ = "Asia/Shanghai";
    assert.equal(
      formatCallIdTimestamp(new Date("2026-05-18T08:59:12.861Z")),
      "20260518165912",
    );

    const workspace = makeWorkspace();
    test.after(() => rmSync(workspace, { recursive: true, force: true }));
    mkdirSync(path.join(workspace, ".agentmesh"), { recursive: true });

    const created = createCallRecord({
      workspace,
      cwd: workspace,
      agentId: "agent",
      adapter: "command",
      promptSource: "inline",
      createdAt: new Date(2026, 5, 16, 10, 42, 52),
    });
    const second = createCallRecord({
      workspace,
      cwd: workspace,
      agentId: "agent",
      adapter: "command",
      promptSource: "inline",
      createdAt: new Date(2026, 5, 16, 10, 42, 52),
    });
    assert.equal(created.record.id, "call-20260616104252");
    assert.equal(second.record.id, "call-20260616104252-1");
    assert.equal(created.record.title, `${path.basename(workspace)}-10:42:52`);
    assert.doesNotMatch(created.record.id, /T|Z|\.\d/);
    assert.equal(completeCallRecord(created, { status: "success", stdout: "ok" }).title, created.record.title);
  } finally {
    if (previousTimezone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousTimezone;
    }
  }
});

test("agentmesh call records successful direct call evidence in the workspace", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const agent = path.join(workspace, "echo-agent.sh");
  writeExecutable(
    agent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "payload=$(cat)",
      "printf '# Call Output\\n\\n%s\\n' \"$payload\"",
      "",
    ].join("\n"),
  );
  writeCommandAgentConfig(workspace, "caller", agent, ["stdin = true"]);

  const result = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "caller",
    "--prompt",
    "hello call history",
    "--title",
    "审查调用历史",
  ]);

  assert.equal(result.status, 0, result.stderr);
  const callDir = onlyCallDir(workspace);
  const call = readCallRecord(callDir);
  assert.equal(call.status, "success");
  assert.equal(call.title, "审查调用历史");
  assert.equal(call.agent_id, "caller");
  assert.equal(call.adapter, "command");
  assert.equal(call.model, null);
  assert.equal(Object.hasOwn(call, "purpose"), false);
  assert.equal(call.prompt_source, "inline");
  assert.equal(call.prompt_ref?.path, "prompt.md");
  assert.equal(call.output_ref?.path, "output.md");
  assert.equal(call.output_path, null);
  assert.equal(call.exit_code, 0);
  assert.equal(call.error_kind, "none");
  assert.equal(call.tokens_in, null);
  assert.equal(call.tokens_out, null);
  assert.equal(call.result_status, "unprocessed");
  assert.match(readFileSync(path.join(callDir, "prompt.md"), "utf-8"), /hello call history/);
  assert.match(readFileSync(path.join(callDir, "output.md"), "utf-8"), /# Call Output/);
  assert.deepEqual(listCallRecords(workspace).map((item) => item.id), [call.id]);
  assert.deepEqual(
    listRegisteredWorkspaces({
      registryPath: path.join(workspace, ".home", ".config", "agentmesh", "workspaces.json"),
    }).map((entry) => ({
      path: entry.path,
      enabled: entry.enabled,
      recorded: Boolean(entry.last_recorded_at),
    })),
    [{ path: realpathSync(workspace), enabled: true, recorded: true }],
  );
});

test("agentmesh call json returns the recorded call id for caller-owned result decisions", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const agent = path.join(workspace, "json-agent.sh");
  writeExecutable(
    agent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "cat >/dev/null",
      "printf 'candidate output\\n'",
      "printf 'provider note\\n' >&2",
      "",
    ].join("\n"),
  );
  writeCommandAgentConfig(workspace, "caller", agent, ["stdin = true"]);

  const result = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "caller",
    "--prompt",
    "produce a candidate",
    "--json",
  ]);

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as {
    schema_version: number;
    call_id: string;
    status: string;
    result_status: string;
    output: string;
    stderr: string;
    stderr_bytes: number;
    stderr_truncated: boolean;
  };
  assert.equal(payload.schema_version, 2);
  assert.match(payload.call_id, /^call-\d{14}$/);
  assert.equal(payload.status, "success");
  assert.equal(payload.result_status, "unprocessed");
  assert.equal(payload.output, "candidate output\n");
  // Provider stderr stays out of the caller's context on success; the record keeps it.
  assert.equal(payload.stderr, "");
  assert.equal(payload.stderr_bytes, 14);
  assert.equal(payload.stderr_truncated, true);
  assert.doesNotMatch(result.stderr, /provider note/);
  assert.equal(readFileSync(path.join(onlyCallDir(workspace), "stderr.txt"), "utf-8"), "provider note\n");
  assert.equal(readCallRecord(onlyCallDir(workspace)).id, payload.call_id);

  const full = await captureSideRuntimeCli(workspace, ["call", "--agent", "caller", "--prompt", "again", "--json", "--stderr", "full"]);
  assert.equal(full.status, 0, full.stderr);
  const fullPayload = JSON.parse(full.stdout) as { stderr: string; stderr_truncated: boolean };
  assert.equal(fullPayload.stderr, "provider note\n");
  assert.equal(fullPayload.stderr_truncated, false);
});

test("agentmesh call prints a stderr summary on success and the last lines on failure", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const noisy = path.join(workspace, "noisy-agent.sh");
  writeExecutable(noisy, [
    "#!/usr/bin/env bash",
    "cat >/dev/null",
    "for i in $(seq 1 100); do printf 'progress %s\\n' \"$i\" >&2; done",
    "printf 'answer\\n'",
    "exit \"${NOISY_EXIT:-0}\"",
    "",
  ].join("\n"));
  writeCommandAgentConfig(workspace, "noisy", noisy, ["stdin = true"]);

  const ok = await captureSideRuntimeCli(workspace, ["call", "--agent", "noisy", "--prompt", "go"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "answer\n");
  assert.doesNotMatch(ok.stderr, /progress/);
  assert.match(ok.stderr, /provider stderr: \d+ bytes omitted; full text is in call record call-/);

  const failed = await captureSideRuntimeCli(workspace, ["call", "--agent", "noisy", "--prompt", "go"], { NOISY_EXIT: "3" });
  assert.equal(failed.status, 3);
  assert.doesNotMatch(failed.stderr, /progress 60\n/);
  assert.match(failed.stderr, /progress 61\nprogress 62\n[\s\S]*progress 100\n\[agentmesh\] provider stderr: \d+ bytes, last lines above/);
});

test("agentmesh call default id uses call timestamp prefix", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const agent = path.join(workspace, "echo-agent.sh");
  writeExecutable(
    agent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "cat >/dev/null",
      "printf '# Call Output\\n'",
      "",
    ].join("\n"),
  );
  writeCommandAgentConfig(workspace, "caller", agent, ["stdin = true"]);

  const result = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "caller",
    "--prompt",
    "hello generated call id",
  ]);

  assert.equal(result.status, 0, result.stderr);
  const call = readCallRecord(onlyCallDir(workspace));
  assert.match(call.id, /^call-\d{14}$/);
  assert.equal(call.title, `${path.basename(workspace)}-hello generated call id`);
});

test("agentmesh call records prompt-file evidence while adapters receive file content", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const promptFile = path.join(workspace, "review-prompt.md");
  writeFileSync(promptFile, "review from file\n");
  const stdinFile = path.join(workspace, "provider-stdin.txt");
  const argsFile = path.join(workspace, "provider-args.txt");
  const agent = path.join(workspace, "prompt-file-agent.sh");
  writeExecutable(
    agent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `printf '%s\\n' "$@" > ${JSON.stringify(argsFile)}`,
      `cat > ${JSON.stringify(stdinFile)}`,
      "printf '# Prompt File Output\\n'",
      "",
    ].join("\n"),
  );
  writeCommandAgentConfig(workspace, "prompt_file_reader", agent, ["stdin = true"]);

  const result = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "prompt_file_reader",
    "--prompt-file",
    "review-prompt.md",
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(stdinFile, "utf-8"), "review from file\n");
  assert.equal(readFileSync(argsFile, "utf-8"), "\n");
  const call = readCallRecord(onlyCallDir(workspace));
  assert.equal(call.prompt_source, "file");
  assert.equal(call.prompt_ref?.path, "prompt.md");
  assert.equal(call.prompt_ref?.authoritative, true);
  assert.match(readFileSync(path.join(workspace, ".agentmesh", "calls", call.id, "prompt.md"), "utf-8"), /review from file/);
});

test("managed call registers an ordinary directory without creating project packet copies; no-record is rejected", () => {
  const workspace = makeWorkspace();
  const outside = makeWorkspace();
  const runtimeRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "call-service-")));
  const env = { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: path.join(runtimeRoot, "runtime") };
  test.after(() => {
    spawnSync(process.execPath, [cliPath, "service", "stop", "--json"], { env });
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    rmSync(runtimeRoot, { recursive: true, force: true });
  });
  const marker = path.join(outside, "provider-ran.txt");
  const agent = path.join(workspace, "marker-agent.sh");
  writeExecutable(
    agent,
    [
      "#!/usr/bin/env bash",
      `printf ran > ${JSON.stringify(marker)}`,
      "printf '# Output\\n'",
      "",
    ].join("\n"),
  );
  const configPath = writeCommandAgentConfig(workspace, "marker", agent, ["stdin = true"]);

  const refused = spawnSync(
    process.execPath,
    [cliPath, "--config", configPath, "call", "--agent", "marker", "--prompt", "no workspace"],
    { cwd: outside, env, encoding: "utf-8" },
  );
  assert.equal(refused.status, 0, refused.stderr);
  assert.equal(existsSync(marker), true);
  assert.equal(existsSync(path.join(outside, ".agentmesh", "calls")), false);

  rmSync(marker, { force: true });
  const unrecorded = spawnSync(
    process.execPath,
    [
      cliPath,
      "--config",
      configPath,
      "call",
      "--agent",
      "marker",
      "--prompt",
      "explicitly invisible",
      "--no-record",
    ],
    { cwd: outside, env, encoding: "utf-8" },
  );
  assert.equal(unrecorded.status, 2, unrecorded.stderr);
  assert.match(unrecorded.stderr, /unsupported option: --no-record/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(path.join(outside, ".agentmesh", "calls")), false);
});

test("agentmesh call records adapter failures and timeouts", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const failing = path.join(workspace, "failing-agent.sh");
  writeExecutable(
    failing,
    [
      "#!/usr/bin/env bash",
      "printf 'adapter failed\\n' >&2",
      "exit 7",
      "",
    ].join("\n"),
  );
  const slow = path.join(workspace, "slow-agent.sh");
  writeExecutable(slow, ["#!/usr/bin/env bash", "sleep 2", ""].join("\n"));
  writeConfig(workspace, [
    `[agents.failing]`,
    'label = "failing"',
    'adapter = "command"',
    `command = ${JSON.stringify(failing)}`,
    "args = []",
    'capabilities = ["plan"]',
    "stdin = true",
    "",
    `[agents.slow]`,
    'label = "slow"',
    'adapter = "command"',
    `command = ${JSON.stringify(slow)}`,
    "args = []",
    'capabilities = ["plan"]',
    "stdin = true",
    "",
  ].join("\n"));
  mkdirSync(path.join(workspace, ".agentmesh"), { recursive: true });

  const failed = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "failing",
    "--prompt",
    "please fail",
  ]);
  assert.equal(failed.status, 7);
  const failedCall = readCallRecord(onlyCallDir(workspace));
  assert.equal(failedCall.status, "failed");
  assert.equal(failedCall.exit_code, 7);
  assert.equal(failedCall.error_kind, "adapter_error");
  assert.match(failedCall.error_summary ?? "", /adapter failed/);
  assert.equal(failedCall.summary?.origin, "runtime");
  assert.equal(failedCall.summary?.status, "failed");
  assert.equal(failedCall.summary?.outcome, "未产出：退出码 7");
  assert.match(readFileSync(path.join(workspace, ".agentmesh", "calls", failedCall.id, "stderr.txt"), "utf-8"), /adapter failed/);

  const timedOut = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "slow",
    "--prompt",
    "please timeout",
    "--timeout-secs",
    "0.05",
    "--json",
  ]);
  assert.equal(timedOut.status, 1);
  const timeoutPayload = JSON.parse(timedOut.stdout) as {
    call_id: string;
    status: string;
    result_status: string;
  };
  const calls = listCallRecords(workspace).sort((left, right) => left.created_at.localeCompare(right.created_at));
  assert.equal(calls.length, 2);
  const timeoutCall = calls[1];
  assert.equal(timeoutPayload.call_id, timeoutCall.id);
  assert.equal(timeoutPayload.status, "timeout");
  assert.equal(timeoutPayload.result_status, "unprocessed");
  assert.equal(timeoutCall.status, "timeout");
  assert.equal(timeoutCall.exit_code, null);
  assert.equal(timeoutCall.error_kind, "timeout");
  assert.match(timeoutCall.error_summary ?? "", /timed out after 0.05s/);
  assert.equal(timeoutCall.summary?.origin, "runtime");
  assert.equal(timeoutCall.summary?.status, "timed_out");
  assert.equal(timeoutCall.summary?.outcome, "未产出：执行超时");
});

test("agentmesh call records workspace-relative external output files and rejects path escapes", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const agent = path.join(workspace, "file-agent.sh");
  writeExecutable(
    agent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "output_file=''",
      "while [[ $# -gt 0 ]]; do",
      "  case \"$1\" in",
      "    --output-file) output_file=\"$2\"; shift 2 ;;",
      "    *) shift ;;",
      "  esac",
      "done",
      "printf '# External Output\\n' > \"$output_file\"",
      "",
    ].join("\n"),
  );
  writeCommandAgentConfig(workspace, "file_agent", agent, ['output_file_arg = "--output-file"']);

  const outputFile = path.join(workspace, "outputs", "call.md");
  mkdirSync(path.dirname(outputFile), { recursive: true });
  const result = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "file_agent",
    "--prompt",
    "write external",
    "--output-file",
    outputFile,
  ]);
  assert.equal(result.status, 0, result.stderr);
  const call = readCallRecord(onlyCallDir(workspace));
  assert.equal(call.output_path, "outputs/call.md");
  assert.equal(call.output_ref?.path, "outputs/call.md");
  assert.equal(call.output_ref?.authoritative, true);
  assert.equal(existsSync(path.join(workspace, ".agentmesh", "calls", call.id, "output.md")), false);

  const escape = await captureSideRuntimeCli(workspace, [
    "call",
    "--agent",
    "file_agent",
    "--prompt",
    "escape",
    "--output-file",
    path.join(path.dirname(workspace), "escape.md"),
  ]);
  assert.equal(escape.status, 1);
  assert.match(escape.stderr, /output file escapes workspace/);
  assert.equal(listCallRecords(workspace).length, 1);
});

test("call records in a private authority validate output files against the real workspace", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agentmesh-authority-call-")));
  const workspace = path.join(root, "workspace"), authority = path.join(root, "activity", "workspace-authority");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(authority, { recursive: true, mode: 0o700 });
  const previousAuthority = process.env.AGENTMESH_ACTIVITY_AUTHORITY;
  process.env.AGENTMESH_ACTIVITY_AUTHORITY = authority;
  try {
    const created = createCallRecord({ workspace, cwd: workspace, agentId: "agent", adapter: "command", promptSource: "inline" });
    assert.ok(created.callDir.startsWith(`${authority}${path.sep}calls${path.sep}`), "records live under the private authority");
    const completed = completeCallRecord(created, { status: "success", stdout: "ok", outputFile: path.join(workspace, "outputs", "answer.md") });
    assert.equal(completed.output_path, "outputs/answer.md", "a workspace-relative output stays valid when records live elsewhere");
    assert.throws(
      () => completeCallRecord(created, { status: "success", stdout: "ok", outputFile: path.join(root, "escape.md") }),
      /output file escapes workspace/,
    );
  } finally {
    if (previousAuthority === undefined) delete process.env.AGENTMESH_ACTIVITY_AUTHORITY;
    else process.env.AGENTMESH_ACTIVITY_AUTHORITY = previousAuthority;
    rmSync(root, { recursive: true, force: true });
  }
});

test("call record reader marks stale running records and newer schemas as read-only", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const created = createCallRecord({
    workspace,
    cwd: workspace,
    agentId: "reader",
    adapter: "command",
    promptSource: "inline",
    promptContent: "reader prompt",
  });
  assert.equal(created.record.title, `${path.basename(workspace)}-reader prompt`);

  const staleRecord = {
    ...created.record,
    heartbeat_at: "2026-05-17T00:00:00.000Z",
  };
  writeFileSync(
    path.join(created.callDir, "call.json"),
    `${JSON.stringify(staleRecord, null, 2)}\n`,
  );
  const stale = readCallRecord(created.callDir);
  assert.equal(stale.status, "stale");
  assert.equal(stale.summary?.source, "runtime");
  assert.equal(stale.summary?.origin, "runtime");
  assert.equal(stale.summary?.status, "failed");
  assert.equal(stale.summary?.task, staleRecord.title);
  assert.equal(stale.summary?.outcome, "未产出：执行中断（心跳超时）");
  assert.equal(stale.summary?.process, "超过 2 小时无心跳更新");
  assert.equal(stale.summary?.generated_at, "2026-05-17T00:00:00.000Z");
  assert.equal(stale.summary?.source_ref, null);
  assert.equal(
    readFileSync(path.join(created.callDir, "call.json"), "utf-8"),
    `${JSON.stringify(staleRecord, null, 2)}\n`,
  );

  const { title: _title, ...legacyRecord } = created.record;
  writeFileSync(
    path.join(created.callDir, "call.json"),
    `${JSON.stringify(legacyRecord, null, 2)}\n`,
  );
  assert.equal(readCallRecord(created.callDir).title, undefined);

  const newerRecord = {
    ...created.record,
    schema_version: 99,
    status: "success",
    completed_at: "2026-05-17T00:00:01.000Z",
  };
  writeFileSync(
    path.join(created.callDir, "call.json"),
    `${JSON.stringify(newerRecord, null, 2)}\n`,
  );
  const readOnly = readCallRecord(created.callDir) as {
    read_only?: boolean;
    schema_warning?: string;
  };
  assert.equal(readOnly.read_only, true);
  assert.match(readOnly.schema_warning ?? "", /newer than supported/);
});

test("call adoption records a single append-only transition without changing artifacts", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const created = createCallRecord({
    workspace,
    cwd: workspace,
    agentId: "reviewer",
    adapter: "command",
    promptSource: "inline",
    promptContent: "review this output",
  });
  writeFileSync(path.join(created.callDir, "output.md"), "accepted evidence\n");

  const promptBefore = readFileSync(path.join(created.callDir, "prompt.md"), "utf-8");
  const outputBefore = readFileSync(path.join(created.callDir, "output.md"), "utf-8");
  const updated = markCallResult({
    callDir: created.callDir,
    status: "accepted",
    updatedByEntrypoint: "cli",
    reason: "used in changelog",
    updatedAt: "2026-05-17T10:00:00.000Z",
  });

  assert.equal(updated.result_status, "accepted");
  assert.equal(updated.title, created.record.title);
  assert.deepEqual(updated.related_run_ids, []);
  assert.deepEqual(readCallRecord(created.callDir).related_run_ids, []);
  assert.equal(readFileSync(path.join(created.callDir, "prompt.md"), "utf-8"), promptBefore);
  assert.equal(readFileSync(path.join(created.callDir, "output.md"), "utf-8"), outputBefore);

  const events = listCallResultEvents(created.callDir);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    schema_version: 2,
    call_id: created.record.id,
    previous_status: "unprocessed",
    status: "accepted",
    updated_at: "2026-05-17T10:00:00.000Z",
    updated_by_entrypoint: "cli",
    reason: "used in changelog",
    replaced_by_call_id: null,
  });

  markCallResult({
    callDir: created.callDir,
    status: "rejected",
    updatedByEntrypoint: "cli",
    reason: "changed my mind",
  });
  assert.equal(listCallResultEvents(created.callDir).length, 2);
});

test("calls mark CLI records result status through the runtime boundary", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeCommandAgentConfig(workspace, "caller", process.execPath);
  const created = createCallRecord({
    workspace,
    cwd: workspace,
    agentId: "reviewer",
    adapter: "command",
    promptSource: "inline",
    promptContent: "review this output",
  });

  const adopted = await captureSideRuntimeCli(workspace, [
    "calls",
    "mark",
    created.record.id,
    "--status",
    "accepted",
    "--reason",
    "used in implementation",
    "--json",
  ]);
  assert.equal(adopted.status, 0, adopted.stderr);
  const payload = JSON.parse(adopted.stdout);
  assert.equal(payload.result_status, "accepted");
  assert.equal(payload.result_events[0].updated_by_entrypoint, "cli");
  assert.equal(payload.result_events[0].reason, "used in implementation");
  assert.equal(readCallRecord(created.callDir).result_status, "accepted");

  const changed = await captureSideRuntimeCli(workspace, [
    "calls",
    "mark",
    created.record.id,
    "--status",
    "rejected",
  ]);
  assert.equal(changed.status, 0, changed.stderr);
});

test("call result supports an explicit rejected state", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const created = createCallRecord({
    workspace,
    cwd: workspace,
    agentId: "researcher",
    adapter: "command",
    promptSource: "inline",
    promptContent: "research",
  });

  const updated = markCallResult({
    callDir: created.callDir,
    status: "rejected",
    updatedByEntrypoint: "desktop",
    reason: "newer answer used",
    updatedAt: "2026-05-17T10:01:00.000Z",
  });

  assert.equal(updated.result_status, "rejected");
  assert.deepEqual(updated.related_run_ids, []);
  assert.deepEqual(updated.related_call_ids, []);
  assert.equal(listCallResultEvents(created.callDir)[0].replaced_by_call_id, null);
});

test("call result validates direct runtime metadata before appending events", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const created = createCallRecord({
    workspace,
    cwd: workspace,
    agentId: "reviewer",
    adapter: "command",
    promptSource: "inline",
    promptContent: "review metadata",
  });

  assert.throws(
    () =>
      markCallResult({
        callDir: created.callDir,
        status: "accepted",
        updatedByEntrypoint: "studio",
        reason: "bad\0reason",
      }),
    /text values cannot contain null bytes/,
  );
  assert.equal(existsSync(path.join(created.callDir, "result-events.jsonl")), false);
  assert.equal(readCallRecord(created.callDir).result_status, "unprocessed");
});

test("call result rejects newer schema records", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const created = createCallRecord({
    workspace,
    cwd: workspace,
    agentId: "reader",
    adapter: "command",
    promptSource: "inline",
    promptContent: "reader prompt",
  });

  const newerRecord = {
    ...created.record,
    schema_version: 99,
  };
  writeFileSync(
    path.join(created.callDir, "call.json"),
    `${JSON.stringify(newerRecord, null, 2)}\n`,
  );
  assert.throws(
    () =>
      markCallResult({
        callDir: created.callDir,
        status: "accepted",
        updatedByEntrypoint: "cli",
        reason: "newer schema should be read-only",
      }),
    /cannot mutate result status for newer call record schema/,
  );
  assert.equal(existsSync(path.join(created.callDir, "result-events.jsonl")), false);
});
