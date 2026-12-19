import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runWindowsCallAsync, runWindowsCallSync } from "../packages/runtime/src/invocations/windows-call.js";

import {
  prepareAdapterPluginSessionInvocation,
  prepareAdapterSessionInvocation,
  prepareAdapterInvocation,
  parseAdapterStructuredSessionResult,
  type AdapterInvocationAgent,
} from "../packages/runtime/src/adapters/invocation.js";
import { defineAdapterPlugin } from "../packages/runtime/src/adapters/plugin.js";
import { probeAgentReadiness } from "../packages/runtime/src/doctor/readiness.js";
import {
  AgentCallError,
  appendAgentRegistration,
  loadAgents,
  runAgentCallAsync,
  runAgentCallWithTiming,
} from "../packages/runtime/src/adapters.js";
import {
  lookupRuntimeAdapter,
  runtimeAdapterSupportsStructuredSessions,
} from "../packages/runtime/src/adapters/registry.js";

function makeWorkspace(): string {
  return mkdtempSync(path.join(tmpdir(), "agentmesh-adapter-invocation-"));
}

test("legacy Windows compatibility path retains output and capture-error evidence without claiming group protection", async t => {
  const workspace = realpathSync(makeWorkspace()); t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const outputFile = path.join(workspace, "out.txt");
  const request = { command: [process.execPath, "-e", "process.stdout.write('legacy')"], cwd: workspace, captureStdout: true, outputFile, timeoutMs: 3000, stdio: { stdin: "pipe" as const, stdout: "pipe" as const, stderr: "pipe" as const } };
  assert.equal(runWindowsCallSync(request, process.env), 0); assert.equal(readFileSync(outputFile, "utf8"), "legacy");
  const asyncResult = await runWindowsCallAsync(request, process.env); assert.equal(asyncResult.exitCode, 0); assert.equal(asyncResult.stdout, "legacy");
  await assert.rejects(runWindowsCallAsync({ ...request, outputFile: workspace }, process.env), (error: any) => error.stdout === "legacy" && typeof error.firstOutputMs === "number");
});

function builtInAgent(
  adapterId: string,
  overrides: Partial<AdapterInvocationAgent> = {},
): AdapterInvocationAgent {
  const adapter = lookupRuntimeAdapter(adapterId);
  return {
    id: adapter.id,
    adapter: adapter.id,
    command: "agent",
    args: adapter.args,
    model: "model-a",
    reasoning_effort: "high",
    ...overrides,
  };
}

for (const mode of ["sync", "async"] as const) {
  test(`${mode} invocation executes in the configured workspace, not the host cwd`, async t => {
    const workspace = realpathSync(makeWorkspace());
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    const marker = path.join(workspace, "actual-cwd.txt"), script = path.join(workspace, "cwd-probe.mjs");
    writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, process.cwd());\n`);
    const configPath = path.join(workspace, "agentmesh.toml");
    writeFileSync(configPath, `schema_version = 1\n[agents.cwd_probe]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\ncapabilities = ["plan"]\n`);
    const options = { configPath, cwd: workspace, agentName: "cwd_probe" };
    const result = mode === "sync" ? runAgentCallWithTiming(options) : await runAgentCallAsync(options);
    assert.equal(result.exitCode, 0);
    assert.notEqual(workspace, process.cwd());
    assert.equal(readFileSync(marker, "utf8"), workspace, "permit scope must be the actual child cwd");
  });
}

for (const mode of ["sync", "async"] as const) for (const output of ["file", "stdout"] as const) {
  test(`${mode} ${output} invocation keeps caller-relative prompt and output paths with a separate cwd`, async t => {
    const workspace = realpathSync(makeWorkspace());
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    const input = path.join(workspace, "prompt.txt"), resultFile = path.join(workspace, "result.txt"), script = path.join(workspace, "agent.mjs");
    writeFileSync(input, "中文 fixture");
    writeFileSync(script, `import fs from 'node:fs';
const value = fs.readFileSync(process.argv[process.argv.indexOf('--input')+1], 'utf8');
const output = process.argv.indexOf('--output');
if (output >= 0) fs.writeFileSync(process.argv[output+1], value); else process.stdout.write(value);\n`);
    const configPath = path.join(workspace, "agentmesh.toml");
    writeFileSync(configPath, `schema_version = 1\n[agents.files]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\ncapabilities = ["plan"]\nprompt_file_arg = "--input"\n${output === "file" ? 'output_file_arg = "--output"\n' : ''}`);
    const options = { configPath, cwd: workspace, agentName: "files", promptFile: path.relative(process.cwd(), input), outputFile: path.relative(process.cwd(), resultFile) };
    const result = mode === "sync" ? runAgentCallWithTiming(options) : await runAgentCallAsync(options);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(readFileSync(resultFile, "utf8"), "中文 fixture");
  });
}

test("structured OpenCode runs the child in the resolved caller cwd", async t => {
  const workspace = realpathSync(makeWorkspace());
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const marker = path.join(workspace, "invocation.json"), script = path.join(workspace, "opencode.mjs");
  writeFileSync(script, `#!${process.execPath}\nimport fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({cwd:process.cwd(),argv:process.argv}));
for(const record of [{type:'step_start',sessionID:'fixture-session',part:{}},{type:'text',sessionID:'fixture-session',part:{type:'text',text:'review'}},{type:'step_finish',sessionID:'fixture-session',part:{}}])console.log(JSON.stringify(record));\n`, { mode: 0o755 });
  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(configPath, `schema_version = 1\n[agents.review]\nadapter = "opencode-cli"\ncommand = ${JSON.stringify(script)}\nargs = []\nmodel = "fixture/model"\ncapabilities = ["review"]\n`);
  const result = await runAgentCallAsync({ configPath, cwd: path.relative(process.cwd(), workspace), agentName: "review", prompt: "review", session: { mode: "fresh" } });
  assert.equal(result.exitCode, 0, result.stderr);
  const actual = JSON.parse(readFileSync(marker, "utf8"));
  assert.equal(actual.cwd, workspace);
});

test("prepares AI CLI invocations with prompt, model, reasoning, and stdout capture", () => {
  const cases: Array<{
    adapter: string;
    effort: string;
    command: string[];
    stdin?: string;
  }> = [
    {
      adapter: "codex-cli",
      effort: "high",
      command: ["agent", "exec", "--skip-git-repo-check", "-m", "model-a", "-c", 'model_reasoning_effort="high"', "--json", "-"],
      stdin: "hello",
    },
    {
      adapter: "claude-code-cli",
      effort: "high",
      command: ["agent", "-p", "--model", "model-a", "--effort", "high", "--tools", "Read,Bash,WebSearch,WebFetch", "--output-format", "stream-json", "--verbose"],
      stdin: "hello",
    },
    {
      adapter: "antigravity-cli",
      effort: "high",
      command: ["agent", "--model", "model-a", "--effort", "high", "-p", "hello"],
    },
    {
      adapter: "opencode-cli",
      effort: "xhigh",
      command: ["agent", "run", "--model", "model-a#max", "--format", "json", "hello"],
    },
  ];

  for (const item of cases) {
    const prepared = prepareAdapterInvocation(
      builtInAgent(item.adapter, { reasoning_effort: item.effort }),
      {
        prompt: "hello",
        outputFile: "out.txt",
      },
    );

    assert.deepEqual(prepared.command, item.command);
    assert.equal(prepared.stdin, item.stdin);
    assert.equal(prepared.captureStdout, true);
    assert.equal(prepared.outputFile, "out.txt");
    assert.equal(prepared.nonInteractive, true);
    assert.equal(prepared.adapterId, item.adapter);
  }
});

test("prepares configured environment variables for adapter invocations", () => {
  const prepared = prepareAdapterInvocation(
    builtInAgent("antigravity-cli", {
      env: [
        "HTTPS_PROXY=http://127.0.0.1:7897",
        "NO_BROWSER=true",
      ],
    }),
    {
      prompt: "hello",
    },
  );

  assert.deepEqual(prepared.env, {
    HTTPS_PROXY: "http://127.0.0.1:7897",
    NO_BROWSER: "true",
  });
});


test("rejects malformed configured environment variables", () => {
  for (const entry of ["MISSING_EQUALS", "", "=value"]) {
    assert.throws(
      () =>
        prepareAdapterInvocation(
          builtInAgent("antigravity-cli", {
            env: [entry],
          }),
          {
            prompt: "hello",
          },
        ),
      /agent antigravity-cli: env entries must be KEY=value strings/,
    );
  }
});

test("prepares command adapter prompt and output-file modes", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const promptFile = path.join(workspace, "prompt.md");
  writeFileSync(promptFile, "file prompt\n");

  const promptFilePrepared = prepareAdapterInvocation(
    builtInAgent("command", {
      prompt_file_arg: "--prompt-file",
      output_file_arg: "--output-file",
    }),
    {
      promptFile,
      outputFile: "out.txt",
    },
  );
  assert.deepEqual(promptFilePrepared.command, [
    "agent",
    "--prompt-file",
    promptFile,
    "--output-file",
    "out.txt",
  ]);
  assert.equal(promptFilePrepared.captureStdout, false);
  assert.equal(promptFilePrepared.stdin, undefined);
  assert.equal(promptFilePrepared.nonInteractive, false);

  const promptArgPrepared = prepareAdapterInvocation(
    builtInAgent("command", { prompt_arg: "--prompt" }),
    { prompt: "inline prompt" },
  );
  assert.deepEqual(promptArgPrepared.command, ["agent", "--prompt", "inline prompt"]);

  const stdinPrepared = prepareAdapterInvocation(
    builtInAgent("command", { stdin: true }),
    { promptFile, outputFile: "stdout.txt" },
  );
  assert.deepEqual(stdinPrepared.command, ["agent"]);
  assert.equal(stdinPrepared.stdin, "file prompt\n");
  assert.equal(stdinPrepared.captureStdout, true);
  assert.equal(stdinPrepared.outputFile, "stdout.txt");

  const defaultPrepared = prepareAdapterInvocation(builtInAgent("command"), {
    promptFile,
  });
  assert.deepEqual(defaultPrepared.command, ["agent"]);
  assert.equal(defaultPrepared.stdin, "file prompt\n");
});

test("prepares AI CLI prompt-file invocations with file content rather than the path", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const promptFile = path.join(workspace, "prompt.md");
  writeFileSync(promptFile, "file prompt for ai\n");

  const cases: Array<{
    adapter: string;
    effort: string;
    command: string[];
    stdin?: string;
  }> = [
    {
      adapter: "codex-cli",
      effort: "high",
      command: ["agent", "exec", "--skip-git-repo-check", "-m", "model-a", "-c", 'model_reasoning_effort="high"', "--json", "-"],
      stdin: "file prompt for ai\n",
    },
    {
      adapter: "claude-code-cli",
      effort: "high",
      command: ["agent", "-p", "--model", "model-a", "--effort", "high", "--tools", "Read,Bash,WebSearch,WebFetch", "--output-format", "stream-json", "--verbose"],
      stdin: "file prompt for ai\n",
    },
    {
      adapter: "antigravity-cli",
      effort: "high",
      command: ["agent", "--model", "model-a", "--effort", "high", "-p", "file prompt for ai\n"],
    },
    {
      adapter: "opencode-cli",
      effort: "xhigh",
      command: ["agent", "run", "--model", "model-a#max", "--format", "json", "file prompt for ai\n"],
    },
  ];

  for (const item of cases) {
    const prepared = prepareAdapterInvocation(
      builtInAgent(item.adapter, { reasoning_effort: item.effort }),
      {
        promptFile,
        outputFile: "out.txt",
      },
    );

    assert.deepEqual(prepared.command, item.command);
    assert.equal(prepared.stdin, item.stdin);
    assert.equal(
      prepared.command.includes(promptFile),
      false,
      `${item.adapter} should receive prompt file content, not the path`,
    );
  }
});

test("prepares file-output args for AI adapters when explicitly configured", () => {
  const prepared = prepareAdapterInvocation(
    builtInAgent("antigravity-cli", { output_file_arg: "--output-file" }),
    {
      prompt: "hello",
      outputFile: "antigravity.out",
    },
  );

  assert.deepEqual(prepared.command, [
    "agent",
    "--model",
    "model-a",
    "--effort",
    "high",
    "-p",
    "hello",
    "--output-file",
    "antigravity.out",
  ]);
  assert.equal(prepared.captureStdout, false);
});

test("rejects AI CLI invocation preparation without a model", () => {
  assert.throws(
    () =>
      prepareAdapterInvocation(builtInAgent("codex-cli", { model: undefined }), {
        prompt: "hello",
      }),
    /agent codex-cli: model is required for codex-cli/,
  );
});

test("keeps legacy antigravity current invocations on the CLI-selected model", () => {
  const prepared = prepareAdapterInvocation(
    builtInAgent("antigravity-cli", { model: "current" }),
    { prompt: "hello" },
  );

  assert.deepEqual(prepared.command, ["agent", "--effort", "high", "-p", "hello"]);
  assert.equal(prepared.stdin, undefined);
});

test("verified provider session builders preserve the observed fresh and resume argv", () => {
  const claude = builtInAgent("claude-code-cli", { command: "claude", args: ["-p"] });
  const codex = builtInAgent("codex-cli", { command: "codex", args: ["exec"] });
  const opencode = builtInAgent("opencode-cli", { command: "opencode", args: ["run"] });

  const claudeFresh = prepareAdapterSessionInvocation(
    claude,
    { prompt: "review this change" },
    { mode: "fresh" },
  );
  const claudeResume = prepareAdapterSessionInvocation(
    claude,
    { prompt: "review the follow-up" },
    { mode: "resume", providerSessionId: "session-test-123" },
  );
  assert.deepEqual(claudeFresh.command, [
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "plan",
    "--safe-mode",
    "--no-chrome",
    "--tools",
    "Read,Bash,WebSearch,WebFetch",
    "--model",
    "model-a",
    "--effort",
    "high",
    "review this change",
  ]);
  assert.deepEqual(claudeResume.command, [
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--permission-mode",
    "plan",
    "--safe-mode",
    "--no-chrome",
    "--tools",
    "Read,Bash,WebSearch,WebFetch",
    "--model",
    "model-a",
    "--effort",
    "high",
    "--resume",
    "session-test-123",
    "review the follow-up",
  ]);

  // A one-shot call keeps only read-side tools; a caller's own --tools wins.
  const claudeOwnTools = prepareAdapterInvocation(
    builtInAgent("claude-code-cli", { command: "claude", args: ["-p", "--tools", "Read"] }),
    { prompt: "keep my own tools" },
  );
  assert.equal(claudeOwnTools.command.filter(arg => arg === "--tools").length, 1);
  assert.equal(claudeOwnTools.command[claudeOwnTools.command.indexOf("--tools") + 1], "Read");
  const claudeDirect = prepareAdapterInvocation(claude, { prompt: "review this change" });
  assert.equal(claudeDirect.command[claudeDirect.command.indexOf("--tools") + 1], "Read,Bash,WebSearch,WebFetch");

  const codexFresh = prepareAdapterSessionInvocation(
    codex,
    { prompt: "review this change", workspace: "/workspace" },
    { mode: "fresh" },
  );
  const codexResume = prepareAdapterSessionInvocation(
    codex,
    { prompt: "review the follow-up", workspace: "/workspace" },
    { mode: "resume", providerSessionId: "session-test-123" },
  );
  assert.deepEqual(codexFresh.command, [
    "codex",
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ignore-rules",
    "--sandbox",
    "read-only",
    "-C",
    "/workspace",
    "-m",
    "model-a",
    "-c",
    'model_reasoning_effort="high"',
    "-",
  ]);
  assert.deepEqual(codexResume.command, [
    "codex",
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "--ignore-rules",
    "-m",
    "model-a",
    "-c",
    'model_reasoning_effort="high"',
    "session-test-123",
    "-",
  ]);

  const opencodeFresh = prepareAdapterSessionInvocation(
    opencode,
    { prompt: "review this change" },
    { mode: "fresh" },
  );
  const opencodeResume = prepareAdapterSessionInvocation(
    opencode,
    { prompt: "review the follow-up" },
    { mode: "resume", providerSessionId: "session-test-123" },
  );
  assert.deepEqual(opencodeFresh.command, [
    "opencode",
    "run",
    "--format",
    "json",
    "--agent",
    "plan",
    "--model",
    "model-a#high",
    "review this change",
  ]);
  assert.deepEqual(opencodeResume.command, [
    "opencode",
    "run",
    "--format",
    "json",
    "--agent",
    "plan",
    "--model",
    "model-a#high",
    "--session",
    "session-test-123",
    "review the follow-up",
  ]);

  assert.equal(codexFresh.stdin, "review this change");
  assert.equal(codexResume.stdin, "review the follow-up");
  for (const prepared of [claudeFresh, claudeResume, opencodeFresh, opencodeResume]) {
    assert.equal(prepared.captureStdout, true);
    assert.equal(prepared.stdin, undefined);
    assert.equal(prepared.outputFile, undefined);
    assert.equal(prepared.nonInteractive, true);
  }
  for (const prepared of [codexFresh, codexResume]) {
    assert.equal(prepared.captureStdout, true);
    assert.equal(prepared.outputFile, undefined);
    assert.equal(prepared.nonInteractive, true);
  }
});

test("verified provider parsers accept only their documented structured session fields", () => {
  const fixtureRoot = path.join(process.cwd(), "tests-node", "fixtures", "adapters", "session");
  const claude = parseAdapterStructuredSessionResult("claude-code-cli", {
    exitCode: 0,
    stdout: readFileSync(path.join(fixtureRoot, "claude-code-cli", "start.jsonl"), "utf-8"),
  });
  const opencode = parseAdapterStructuredSessionResult("opencode-cli", {
    exitCode: 0,
    stdout: readFileSync(path.join(fixtureRoot, "opencode-cli", "start.jsonl"), "utf-8"),
  });
  const codex = parseAdapterStructuredSessionResult("codex-cli", {
    exitCode: 0,
    stdout: readFileSync(path.join(fixtureRoot, "codex-cli", "start.jsonl"), "utf-8"),
  });

  assert.deepEqual(claude, {
    providerSessionId: "session-test-123",
    outputText: "Structured Claude response",
  });
  assert.deepEqual(opencode, {
    providerSessionId: "session-test-123",
    outputText: "Structured OpenCode response",
  });
  assert.deepEqual(codex, {
    providerSessionId: "thread-test-123",
    outputText: "Structured Codex response",
  });

  const invalidOutputs = [
    "previous session session-test-123",
    "{not-json}",
    '{"type":"result","subtype":"success","result":"missing id"}',
    [
      '{"type":"system","subtype":"init"}',
      '{"type":"result","subtype":"success","session_id":"session-test-123","result":"missing init id"}',
    ].join("\n"),
    [
      '{"type":"system","subtype":"init","session_id":"session-test-123"}',
      '{"type":"result","subtype":"success","result":"missing event id"}',
    ].join("\n"),
    '{"type":"result","subtype":"success","session_id":"","result":"empty id"}',
    '{"type":"result","subtype":"success","session_id":123,"result":"wrong type"}',
    [
      '{"type":"system","subtype":"init","session_id":"session-test-123"}',
      '{"type":"result","subtype":"success","session_id":"session-test-456","result":"conflict"}',
    ].join("\n"),
    '{"type":"unrecognized","session_id":"session-test-123"}',
  ];
  for (const output of invalidOutputs) {
    assert.equal(
      parseAdapterStructuredSessionResult("claude-code-cli", { exitCode: 0, stdout: output })
        .failure?.classification,
      "invalid_output",
    );
  }
  assert.equal(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 0,
      stdout: [
        '{"type":"step_start","part":{}}',
        '{"type":"text","sessionID":"session-test-123","part":{"type":"text","text":"missing event id"}}',
      ].join("\n"),
    }).failure?.classification,
    "invalid_output",
  );
  assert.equal(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 0,
      stdout: '{"type":"text","session_id":"session-test-123","part":{"type":"text","text":"wrong casing"}}',
    }).failure?.classification,
    "invalid_output",
  );
});

test("Claude structured parser requires the fixture lifecycle, order, cardinality, and success marker", () => {
  const session = "session-test-123";
  const init = JSON.stringify({ type: "system", subtype: "init", session_id: session });
  const assistant = JSON.stringify({
    type: "assistant",
    session_id: session,
    message: { content: [{ type: "text", text: "Structured Claude response" }] },
  });
  const success = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: session,
    result: "Structured Claude response",
  });
  const standaloneResult = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: session,
    result: "standalone result",
  });
  const resultWithoutSuccessMarker = JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: session,
    result: "missing success marker",
  });

  for (const output of [
    standaloneResult,
    [init, success].join("\n"),
    [init, assistant].join("\n"),
    [assistant, init, success].join("\n"),
    [init, assistant, assistant, success].join("\n"),
    [init, assistant, resultWithoutSuccessMarker].join("\n"),
    [init, assistant, JSON.stringify({ ...JSON.parse(success), is_error: true })].join("\n"),
    [init, assistant, success, success].join("\n"),
  ]) {
    assert.equal(
      parseAdapterStructuredSessionResult("claude-code-cli", { exitCode: 0, stdout: output })
        .failure?.classification,
      "invalid_output",
    );
  }
});

test("OpenCode structured parser requires the fixture lifecycle, order, and cardinality", () => {
  const session = "session-test-123";
  const start = JSON.stringify({ type: "step_start", sessionID: session, part: {} });
  const text = JSON.stringify({
    type: "text",
    sessionID: session,
    part: { type: "text", text: "Structured OpenCode response" },
  });
  const finish = JSON.stringify({ type: "step_finish", sessionID: session, part: { reason: "stop" } });

  assert.deepEqual(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 0,
      stdout: [start, text, text, finish].join("\n"),
    }),
    {
      providerSessionId: session,
      outputText: "Structured OpenCode response\nStructured OpenCode response",
    },
  );
  assert.deepEqual(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 0,
      stdout: [
        start,
        text,
        JSON.stringify({ type: "step_finish", sessionID: session, part: { reason: "tool-calls" } }),
        start,
        JSON.stringify({ type: "text", sessionID: session, part: { type: "text", text: "final text" } }),
        finish,
      ].join("\n"),
    }),
    {
      providerSessionId: session,
      outputText: "Structured OpenCode response\nfinal text",
    },
  );

  for (const output of [
    text,
    [start, finish].join("\n"),
    [start, text].join("\n"),
    [text, start, finish].join("\n"),
    [start, text, finish, finish].join("\n"),
    [start, text, JSON.stringify({ type: "step_finish", sessionID: session, part: { reason: "error" } })].join("\n"),
    [start, text, finish, JSON.stringify({ type: "text", sessionID: session, part: { type: "text", text: "late" } })].join("\n"),
    [start, JSON.stringify({ type: "text", sessionID: "other-session", part: { type: "text", text: "wrong" } }), finish].join("\n"),
  ]) {
    assert.equal(
      parseAdapterStructuredSessionResult("opencode-cli", { exitCode: 0, stdout: output })
        .failure?.classification,
      "invalid_output",
    );
  }
});

test("Codex structured parser ignores diagnostics but requires one thread, final message, and completion", () => {
  const session = "thread-test-123";
  const start = JSON.stringify({ type: "thread.started", thread_id: session });
  const diagnostic = JSON.stringify({ type: "item.completed", item: { type: "error", message: "configuration warning" } });
  const message = JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "final text" } });
  const complete = JSON.stringify({ type: "turn.completed", usage: {} });

  assert.deepEqual(
    parseAdapterStructuredSessionResult("codex-cli", {
      exitCode: 0,
      stdout: [start, diagnostic, JSON.stringify({ type: "turn.started" }), message, complete].join("\n"),
    }),
    { providerSessionId: session, outputText: "final text" },
  );
  const turn = JSON.stringify({ type: "turn.started" });
  const progress = JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Checking…" } });
  assert.deepEqual(parseAdapterStructuredSessionResult("codex-cli", {
    exitCode: 0, stdout: [start, turn, progress, message, complete].join("\n"),
  }), { providerSessionId: session, outputText: "final text" });
  for (const output of [
    [start, turn, message, message, complete].join("\n"),
    [start, turn, progress, turn, message, complete].join("\n"),
    [start, turn, progress, message, diagnostic, complete].join("\n"),
    [diagnostic, JSON.stringify({ type: "turn.started" }), message, complete].join("\n"),
    [start, start, message, complete].join("\n"),
    [start, message, message, complete].join("\n"),
    [start, message].join("\n"),
    [start, message, JSON.stringify({ type: "turn.failed", error: { message: "failed" } }), complete].join("\n"),
    [start, message, complete, JSON.stringify({ type: "error", message: "late" })].join("\n"),
  ]) {
    assert.equal(
      parseAdapterStructuredSessionResult("codex-cli", { exitCode: 0, stdout: output }).failure?.classification,
      "invalid_output",
    );
  }
});

test("verified provider parsers map public failures without returning provider diagnostics", () => {
  const notFoundCases = [
    ["claude-code-cli", "No conversation found with session ID: session-test-123"],
    ["codex-cli", "thread not found: session-test-123"],
    ["opencode-cli", "Error: Session not found"],
  ] as const;
  for (const [adapter, stderr] of notFoundCases) {
    const parsed = parseAdapterStructuredSessionResult(adapter, { exitCode: 1, stderr });
    assert.deepEqual(parsed.failure, {
      classification: "session_not_found",
      message: "provider session was not found",
      retryable: false,
    });
    assert.doesNotMatch(JSON.stringify(parsed), /session-test-123/);
  }

  assert.equal(
    parseAdapterStructuredSessionResult("claude-code-cli", {
      exitCode: 1,
      stderr: "authentication required",
    }).failure?.classification,
    "auth_required",
  );
  assert.equal(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 1,
      stderr: "rate limit exceeded",
    }).failure?.classification,
    "rate_limited",
  );
  const network = parseAdapterStructuredSessionResult("opencode-cli", {
    exitCode: 1,
    stderr: "network connection failed",
  });
  assert.equal(network.failure?.classification, "unknown");
  assert.equal(network.failure?.retryable, true);
  assert.equal(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 1,
      stdout: '{"type":"assistant","text":"authentication required; rate limit; network unavailable"}',
    }).failure?.classification,
    "invalid_output",
  );
  assert.equal(
    parseAdapterStructuredSessionResult("opencode-cli", {
      exitCode: 1,
      stderr: "provider busy; retry later",
    }).failure?.classification,
    "provider_busy",
  );
  assert.equal(
    parseAdapterStructuredSessionResult("opencode-cli", { exitCode: 0, stdout: "" })
      .failure?.classification,
    "invalid_output",
  );
});

test("Antigravity supports explicit structured resume and rejects incomplete output", () => {
  for (const adapter of ["antigravity-cli"]) {
    const agent = builtInAgent(adapter, { reasoning_effort: "none" });
    const invocation = prepareAdapterSessionInvocation(agent, { prompt: "fresh prompt" }, {
        mode: "resume",
        providerSessionId: "session-test-123",
      });
    assert.ok(invocation.command.includes("--conversation"));
    assert.ok(invocation.command.includes("session-test-123"));
    assert.ok(invocation.command.includes("stream-json"));
    assert.equal(
      parseAdapterStructuredSessionResult(adapter, { exitCode: 0, stdout: "{}" }).failure?.classification,
      "invalid_output",
    );
  }
});

test("reviewer session dispatch remains disabled without its explicit evidence gate", () => {
  for (const adapter of [
    "codex-cli",
    "claude-code-cli",
    "antigravity-cli",
    "opencode-cli",
  ]) {
    assert.equal(runtimeAdapterSupportsStructuredSessions(adapter), false, `${adapter} must stay fresh-only`);
  }
});

test("plugins without session hooks preserve their fresh-only invocation behavior", () => {
  const plugin = defineAdapterPlugin({
    id: "legacy-session-plugin",
    aliases: [],
    label: "Legacy Session Plugin",
    description: "A plugin without session support.",
    capabilities: { roles: [], stages: [] },
    detect: () => ({ status: "available" }),
    resolveModel: (input) => ({ status: "resolved", canonicalModel: input }),
    probe: () => ({ ok: true, status: "ready" }),
    buildInvocation: ({ agent, prompt }) => ({
      adapterId: agent.adapter,
      command: [agent.command, ...(agent.args ?? []), prompt ?? ""],
      captureStdout: true,
      nonInteractive: false,
    }),
    parseResult: () => ({ ok: true, status: "ok" }),
  });
  const agent = {
    id: "legacy",
    label: "Legacy",
    adapter: "command",
    command: "legacy-cli",
    args: ["--print"],
    env: [],
    aliases: [],
    capabilities: [],
    model: "legacy-model",
  };

  const prepared = prepareAdapterPluginSessionInvocation(
    plugin,
    agent,
    { prompt: "fresh prompt" },
    { mode: "resume", providerSessionId: "session-test-123" },
  );

  assert.deepEqual(prepared.command, ["legacy-cli", "--print", "fresh prompt"]);
});

test("agent calls report config load and synchronous spawn timing", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const outputFile = path.join(workspace, "agent-output.md");
  const agent = path.join(workspace, "agent.sh");
  writeFileSync(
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
      "printf '# Output\\n' > \"$output_file\"",
      "",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );
  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(
    configPath,
    [
      "schema_version = 1",
      "",
      "[agents.timer]",
      'label = "Timer"',
      'adapter = "command"',
      `command = ${JSON.stringify(agent)}`,
      "args = []",
      'capabilities = ["plan"]',
      'output_file_arg = "--output-file"',
      "",
    ].join("\n"),
  );

  const result = runAgentCallWithTiming({
    configPath,
    agentName: "timer",
    outputFile,
  });

  assert.equal(result.exitCode, 0);
  assert.match(readFileSync(outputFile, "utf-8"), /# Output/);
  assert.equal(typeof result.timing.config_load_ms, "number");
  assert.equal(typeof result.timing.adapter_spawn_ms, "number");
  assert.equal(typeof result.timing.agent_total_ms, "number");
  assert.equal(typeof result.timing.total_ms, "number");
  assert.equal(result.timing.first_output_ms, undefined);
});

test("async agent invocation carries opaque idempotency metadata only through the adapter-local environment", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const agent = path.join(workspace, "agent.sh");
  const outputFile = path.join(workspace, "metadata.txt");
  writeFileSync(agent, "#!/usr/bin/env bash\nprintf '%s' \"${AGENTMESH_INTERNAL_IDEMPOTENCY_KEY:-missing}\" > \"$2\"\n", { mode: 0o755 });
  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(configPath, [
    "schema_version = 1",
    "",
    "[agents.metadata]",
    'adapter = "command"',
    `command = ${JSON.stringify(agent)}`,
    "args = []",
    'capabilities = ["plan"]',
    'output_file_arg = "--output-file"',
    "",
  ].join("\n"));
  const result = await runAgentCallAsync({
    configPath,
    agentName: "metadata",
    outputFile,
    idempotencyKey: "run-42:review:backup:2",
  });
  assert.equal(result.exitCode, 0);
  assert.equal(readFileSync(outputFile, "utf-8"), "run-42:review:backup:2");
});

test("all built-in CLI calls and readiness probes isolate host auth and preserve explicit env", async () => {
  const workspace = makeWorkspace();
  const inherited = {
    CLAUDECODE: "1",
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
    CLAUDE_CODE_HOST_AUTH_ENV_VAR: "DESKTOP_GATEWAY_TOKEN",
    ANTHROPIC_BASE_URL: "https://desktop-gateway.invalid",
    ANTHROPIC_AUTH_TOKEN: "user-token",
    ANTHROPIC_API_KEY: "",
    CURSOR_API_KEY: "user-cursor-key",
  };
  const previous = Object.fromEntries(Object.keys(inherited).map((key) => [key, process.env[key]]));
  Object.assign(process.env, inherited);
  try {
    const command = path.join(workspace, "provider.cjs");
    const writeProbe = (route: string | undefined, token: string | undefined, adapter: string) => writeFileSync(command, [
      `#!${process.execPath}`,
      "const assert = require('node:assert/strict');",
      "assert.equal(process.env.CLAUDECODE, undefined);",
      "assert.equal(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, undefined);",
      "assert.equal(process.env.CLAUDE_CODE_HOST_AUTH_ENV_VAR, undefined);",
      `assert.equal(process.env.ANTHROPIC_BASE_URL, ${JSON.stringify(route)});`,
      `assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, ${JSON.stringify(token)});`,
      "assert.equal(process.env.CURSOR_API_KEY, 'user-cursor-key');",
      `if (${JSON.stringify(adapter)} === 'codex-cli' && process.argv.includes('--json')) {`,
      "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'OK'}}));",
      "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:1}}));",
      `} else if (${JSON.stringify(adapter)} === 'claude-code-cli' && process.argv.includes('stream-json')) {`,
      "console.log(JSON.stringify({type:'assistant',message:{id:'m1',usage:{input_tokens:2,output_tokens:1}}}));",
      "console.log(JSON.stringify({type:'result',is_error:false,result:'OK'}));",
      `} else if (${JSON.stringify(adapter)} === 'opencode-cli' && process.argv.includes('--format') && process.argv.includes('json')) {`,
      "console.log(JSON.stringify({type:'step_start',part:{}}));",
      "console.log(JSON.stringify({type:'text',part:{type:'text',text:'OK'}}));",
      "console.log(JSON.stringify({type:'step_finish',part:{reason:'stop',cost:0,tokens:{input:2,output:1,reasoning:0,cache:{read:0,write:0}}}}));",
      "} else console.log('OK');",
    ].join("\n"), { mode: 0o755 });

    for (const adapter of ["command", "claude-code-cli", "codex-cli", "opencode-cli", "antigravity-cli"]) {
      for (const mode of ["explicit", "inherited-key", "inherited-no-key"]) {
        if (mode === "inherited-no-key") delete process.env.ANTHROPIC_AUTH_TOKEN;
        else process.env.ANTHROPIC_AUTH_TOKEN = inherited.ANTHROPIC_AUTH_TOKEN;
        const env = mode === "explicit"
          ? ["ANTHROPIC_BASE_URL=https://agent-provider.invalid", "ANTHROPIC_AUTH_TOKEN=agent-token"]
          : [];
        writeProbe(
          mode === "explicit" ? "https://agent-provider.invalid"
            : adapter === "claude-code-cli" && mode === "inherited-no-key" ? undefined : inherited.ANTHROPIC_BASE_URL,
          mode === "explicit" ? "agent-token" : process.env.ANTHROPIC_AUTH_TOKEN,
          adapter,
        );
        const agent = {
          id: "isolated", label: "Isolated", adapter, command,
          args: lookupRuntimeAdapter(adapter).args, env, capabilities: [], model: "model-a",
        };
        const configPath = path.join(workspace, "agentmesh.toml");
        writeFileSync(configPath, [
          "schema_version = 1", "[agents.isolated]",
          `adapter = ${JSON.stringify(adapter)}`, `command = ${JSON.stringify(command)}`,
          `args = ${JSON.stringify(agent.args)}`, `env = ${JSON.stringify(env)}`,
          'model = "model-a"',
        ].join("\n"));
        const outputFile = path.join(workspace, "output.txt");
        const options = { configPath, agentName: "isolated", prompt: "OK", outputFile, timeoutSecs: 5 };
        assert.equal(runAgentCallWithTiming(options).exitCode, 0, `${adapter} ${mode} sync`);
        assert.equal(readFileSync(outputFile, "utf8").trim(), "OK");
        assert.equal((await runAgentCallAsync(options)).exitCode, 0, `${adapter} ${mode} async`);
        const readiness = probeAgentReadiness(agent, { probeAuth: true, probeTimeoutSecs: 5 });
        assert.equal(readiness.ok, true, `${adapter} ${mode}: ${JSON.stringify(readiness)}`);
      }
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("async OpenCode session invocation runs in the caller workspace", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const linkedWorktree = path.join(workspace, "linked-worktree");
  mkdirSync(linkedWorktree, { recursive: true });
  const agent = path.join(workspace, "fake-opencode.sh");
  const argvFile = path.join(workspace, "opencode-argv.txt"), cwdFile = path.join(workspace, "opencode-cwd.txt");
  writeFileSync(agent, [
    "#!/usr/bin/env bash",
    `printf '%s\\n' \"$@\" > ${JSON.stringify(argvFile)}`,
    `printf '%s\\n' \"$PWD\" > ${JSON.stringify(cwdFile)}`,
    "session='session-test-123'",
    "printf '%s\\n' \\",
    "  \"{\\\"type\\\":\\\"step_start\\\",\\\"sessionID\\\":\\\"$session\\\",\\\"part\\\":{}}\" \\",
    "  \"{\\\"type\\\":\\\"text\\\",\\\"sessionID\\\":\\\"$session\\\",\\\"part\\\":{\\\"type\\\":\\\"text\\\",\\\"text\\\":\\\"review\\\"}}\" \\",
    "  \"{\\\"type\\\":\\\"step_finish\\\",\\\"sessionID\\\":\\\"$session\\\",\\\"part\\\":{}}\"",
    "",
  ].join("\n"), { mode: 0o755 });
  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(configPath, [
    "schema_version = 1", "", "[agents.review]", 'adapter = "opencode-cli"',
    `command = ${JSON.stringify(agent)}`, "args = []", 'model = "openai/gpt-5.5"',
    'reasoning_effort = "high"', 'capabilities = ["review"]', "",
  ].join("\n"));
  const result = await runAgentCallAsync({
    configPath,
    cwd: linkedWorktree,
    agentName: "review",
    prompt: "review from linked worktree",
    session: { mode: "fresh" },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(readFileSync(cwdFile, "utf-8").trim(), realpathSync(linkedWorktree));
  assert.notEqual(linkedWorktree, process.cwd());
});

test("agent calls discover provider CLIs installed outside PATH", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const home = path.join(workspace, "home");
  const providerBin = path.join(home, ".opencode", "bin");
  mkdirSync(providerBin, { recursive: true });
  const providerPath = path.join(providerBin, "opencode");
  writeFileSync(providerPath, "#!/bin/sh\necho discovered-opencode \"$@\"\n");
  chmodSync(providerPath, 0o755);

  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(
    configPath,
    [
      "schema_version = 1",
      "",
      "[agents.review]",
      'label = "OpenCode Review"',
      'adapter = "opencode-cli"',
      'command = "opencode"',
      'args = [ "run" ]',
      'model = "openai/gpt-5.5"',
      'reasoning_effort = "none"',
      'capabilities = [ "review" ]',
      "",
    ].join("\n"),
  );
  const outputFile = path.join(workspace, "review.out");
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  process.env.HOME = home;
  process.env.PATH = "";
  try {
    const result = runAgentCallWithTiming({
      configPath,
      cwd: workspace,
      agentName: "review",
      prompt: "hello",
      outputFile,
    });

    assert.equal(result.exitCode, 0);
    assert.match(readFileSync(outputFile, "utf-8"), /discovered-opencode run --model openai\/gpt-5\.5 hello/);
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
});

test("async agent calls capture stdout and first output timing", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const outputFile = path.join(workspace, "async-output.md");
  const agent = path.join(workspace, "async-agent.sh");
  writeFileSync(
    agent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "printf '# Async Output\\n\\nCaptured stdout.\\n'",
      "",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );
  const configPath = writeCommandAgentConfig(workspace, "async_stdout", agent);

  const result = await runAgentCallAsync({
    configPath,
    agentName: "async_stdout",
    outputFile,
  });

  assert.equal(result.exitCode, 0);
  assert.match(readFileSync(outputFile, "utf-8"), /Captured stdout/);
  assert.equal(typeof result.timing.adapter_spawn_ms, "number");
  assert.equal(typeof result.timing.first_output_ms, "number");
  assert.equal(typeof result.timing.agent_total_ms, "number");
});

test("async agent calls support output-file args, stdin, nonzero exit, timeout, and spawn failure", async () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const outputFile = path.join(workspace, "async-file-output.md");
  const fileAgent = path.join(workspace, "file-agent.sh");
  writeFileSync(
    fileAgent,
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
      "printf '# File Output\\n' > \"$output_file\"",
      "",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );
  const stdinAgent = path.join(workspace, "stdin-agent.sh");
  writeFileSync(
    stdinAgent,
    [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "payload=$(cat)",
      "printf '# Stdin\\n\\n%s\\n' \"$payload\"",
      "",
    ].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );
  const failingAgent = path.join(workspace, "failing-agent.sh");
  writeFileSync(
    failingAgent,
    ["#!/usr/bin/env bash", "exit 7", ""].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );
  const slowAgent = path.join(workspace, "slow-agent.sh");
  writeFileSync(
    slowAgent,
    ["#!/usr/bin/env bash", "sleep 2", ""].join("\n"),
    { encoding: "utf-8", mode: 0o755 },
  );
  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(
    configPath,
    [
      "schema_version = 1",
      "",
      commandAgentToml("file_agent", fileAgent, ['output_file_arg = "--output-file"']),
      commandAgentToml("stdin_agent", stdinAgent, ["stdin = true"]),
      commandAgentToml("failing_agent", failingAgent),
      commandAgentToml("slow_agent", slowAgent),
      commandAgentToml("missing_agent", path.join(workspace, "missing-agent")),
      "",
    ].join("\n"),
  );

  const fileResult = await runAgentCallAsync({
    configPath,
    agentName: "file_agent",
    outputFile,
  });
  assert.equal(fileResult.exitCode, 0);
  assert.match(readFileSync(outputFile, "utf-8"), /# File Output/);
  assert.equal(fileResult.timing.first_output_ms, undefined);

  const stdinOutput = path.join(workspace, "stdin-output.md");
  const stdinResult = await runAgentCallAsync({
    configPath,
    agentName: "stdin_agent",
    prompt: "hello from stdin",
    outputFile: stdinOutput,
  });
  assert.equal(stdinResult.exitCode, 0);
  assert.match(readFileSync(stdinOutput, "utf-8"), /hello from stdin/);

  const failingResult = await runAgentCallAsync({
    configPath,
    agentName: "failing_agent",
  });
  assert.equal(failingResult.exitCode, 7);
  assert.equal(typeof failingResult.timing.agent_total_ms, "number");

  await assert.rejects(
    () => runAgentCallAsync({ configPath, agentName: "slow_agent", timeoutSecs: 0.05 }),
    (error) =>
      error instanceof AgentCallError
      && /timed out after 0.05s/.test(error.message)
      && typeof error.timing.adapter_spawn_ms === "number",
  );

  await assert.rejects(
    () => runAgentCallAsync({ configPath, agentName: "missing_agent" }),
    (error) =>
      error instanceof AgentCallError
      && /spawn/.test(error.message)
      && typeof error.timing.agent_total_ms === "number",
  );
});

function writeCommandAgentConfig(workspace: string, agentId: string, command: string): string {
  const configPath = path.join(workspace, "agentmesh.toml");
  writeFileSync(
    configPath,
    [
      "schema_version = 1",
      "",
      commandAgentToml(agentId, command),
      "",
    ].join("\n"),
  );
  return configPath;
}

function commandAgentToml(agentId: string, command: string, extraLines: string[] = []): string {
  return [
    `[agents.${agentId}]`,
    `label = ${JSON.stringify(agentId)}`,
    'adapter = "command"',
    `command = ${JSON.stringify(command)}`,
    "args = []",
    'capabilities = ["plan"]',
    ...extraLines,
    "",
  ].join("\n");
}

test("lean_context keeps each built-in CLI's extensions off and leaves other agents untouched", t => {
  const home = realpathSync(makeWorkspace()); t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path.join(home, "config.toml"), "[mcp_servers.node_repl]\ncommand = \"node\"\n[mcp_servers.docs]\nurl = \"x\"\n");
  const codex = prepareAdapterInvocation(builtInAgent("codex-cli", { lean_context: true, env: [`CODEX_HOME=${home}`] }), { prompt: "hi" });
  const overrides = codex.command.flatMap((value, index) => codex.command[index - 1] === "-c" ? [value] : []);
  for (const expected of ["features.plugins=false", "features.hooks=false", "skills.include_instructions=false", "mcp_servers.node_repl.enabled=false", "mcp_servers.docs.enabled=false"]) {
    assert.ok(overrides.includes(expected), expected);
  }
  assert.equal(codex.command.at(-1), "-");
  assert.equal(codex.stdin, "hi");

  const claude = prepareAdapterInvocation(builtInAgent("claude-code-cli", { lean_context: true }), { prompt: "hi" });
  for (const value of ["--strict-mcp-config", "--disable-slash-commands", "--settings", JSON.stringify({ disableAllHooks: true }), "--tools", "Read,Bash,WebSearch,WebFetch", "--output-format", "stream-json", "--verbose"]) {
    assert.ok(claude.command.includes(value), value);
  }
  const ownSettings = prepareAdapterInvocation(builtInAgent("claude-code-cli", { lean_context: true, args: ["-p", "--settings", "mine.json"] }), { prompt: "hi" });
  assert.equal(ownSettings.command.filter(value => value === "--settings").length, 1);

  const opencode = prepareAdapterInvocation(builtInAgent("opencode-cli", { lean_context: true }), { prompt: "hi" });
  assert.equal(opencode.command.at(-1), "hi");
  const config = JSON.parse(opencode.env?.OPENCODE_CONFIG_CONTENT ?? "{}");
  assert.deepEqual(config.policies.map((policy: { action: string }) => policy.action), ["mcp.use", "plugin.use", "skill.use"]);
  const ownConfig = prepareAdapterInvocation(builtInAgent("opencode-cli", { lean_context: true, env: ["OPENCODE_CONFIG_CONTENT={}"] }), { prompt: "hi" });
  assert.equal(ownConfig.env?.OPENCODE_CONFIG_CONTENT, "{}");

  const antigravity = prepareAdapterInvocation(builtInAgent("antigravity-cli", { lean_context: true }), { prompt: "hi" });
  assert.ok(antigravity.command.includes("--disable-slash-commands"));
  assert.deepEqual(antigravity.command.slice(-2), ["-p", "hi"]);

  for (const adapterId of ["codex-cli", "claude-code-cli", "opencode-cli", "antigravity-cli"]) {
    const full = prepareAdapterInvocation(builtInAgent(adapterId), { prompt: "hi" });
    assert.ok(!full.command.includes("--strict-mcp-config") && !full.command.includes("features.plugins=false") && !full.command.includes("--disable-slash-commands"), adapterId);
    assert.equal(full.env, undefined, adapterId);
  }
});

test("lean_context round-trips through agent registration and rejects non-boolean values", t => {
  const workspace = realpathSync(makeWorkspace()); t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const configPath = path.join(workspace, "agentmesh.toml");
  appendAgentRegistration(configPath, { agentId: "lean", adapter: "codex-cli", model: "m", leanContext: true });
  appendAgentRegistration(configPath, { agentId: "full", adapter: "codex-cli", model: "m" });
  const written = readFileSync(configPath, "utf8"), flag = written.indexOf("lean_context = true");
  assert.ok(flag > written.indexOf("[agents.lean]") && flag < written.indexOf("[agents.full]") && written.lastIndexOf("lean_context") === flag);
  const agents = loadAgents(configPath, workspace);
  assert.equal(agents.lean.lean_context, true);
  assert.equal(agents.full.lean_context, undefined);
  writeFileSync(configPath, readFileSync(configPath, "utf8").replace("lean_context = true", 'lean_context = "yes"'));
  assert.throws(() => loadAgents(configPath, workspace), /lean_context must be a boolean/);
});
