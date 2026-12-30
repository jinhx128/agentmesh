import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConversationClient, type ExecutionCommand } from "../packages/sdk/src/client.js";
import { discoverService } from "../packages/sdk/src/discovery.js";
import { ActivityError, createActivityJournal } from "../packages/runtime/src/service/activity.js";
import { ConversationStorage } from "../packages/runtime/src/conversations/storage.js";

const entry = path.join(process.cwd(), "dist-node/packages/cli/src/cli.js");
function cli(args: string[], cwd: string, directory: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const home = path.join(path.dirname(directory), "home"); mkdirSync(home, { recursive: true });
    const child = spawn(process.execPath, [entry, ...args], { cwd, env: { ...process.env, HOME: home, AGENTMESH_RUNTIME_DIRECTORY: directory }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", c => out += c); child.stderr.on("data", c => err += c);
    child.once("error", reject); child.once("close", code => resolve({ code, out, err }));
  });
}
test("CLI creates and sends without GUI, shares request receipts, removes rooms and rejects unknown flags", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-client-cli-"))), directory = path.join(root, "runtime"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  try {
    const opened = await cli(["workspaces", "open", workspace, "--json"], workspace, directory);
    assert.equal(opened.code, 0, opened.err); const ws = JSON.parse(opened.out);
    const file = path.join(root, "create.json");
    writeFileSync(file, JSON.stringify({ workspaceId: ws.id, title: "CLI", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "claude", name: "A", responsibility: "执行" }] }));
    const created = await cli(["conversations", "create", "--file", file, "--request-id", "cli-create", "--json"], workspace, directory);
    assert.equal(created.code, 0, created.err); const c = JSON.parse(created.out);
    const args = ["conversations", "send", c.conversationId, "--workspace-id", ws.id, "--text", "你好", "--request-id", "cli-send", "--json"];
    const a = await cli(args, workspace, directory), b = await cli(args, workspace, directory);
    assert.equal(a.code, 0, a.err); assert.equal(b.code, 0, b.err); assert.deepEqual(JSON.parse(a.out), JSON.parse(b.out));
    const removed = await cli(["rooms", "list", "--json"], workspace, directory);
    assert.equal(removed.code, 2); assert.match(removed.err + removed.out, /REMOVED_COMMAND/);
    const invalid = await cli(["call", "--agent", "probe", "--obsolete", "x"], workspace, directory);
    assert.equal(invalid.code, 2); assert.match(invalid.err, /unsupported|unknown|不支持/i);
  } finally { await cli(["service", "stop", "--json"], workspace, directory); rmSync(root, { recursive: true, force: true }); }
});

test("run packet, prompt and attach stay in private authority and legacy commands refuse", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-external-packet-"))), directory = path.join(root, "runtime"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const config = path.join(root, "agentmesh.toml"); writeFileSync(config, "schema_version = 1\n");
  const contextFile = path.join(workspace, "context-input.md"); writeFileSync(contextFile, "authorized context\n");
  try {
    const run = await cli(["--config", config, "run", "create", "--workflow", "w-f43236a0", "--assign", "plan=current", "--assign", "execute=current", "--assign", "review=current", "--assign", "decide=current", "--task", "private marker", "--run-id", "external-test", "--context-file", contextFile], workspace, directory);
    assert.equal(run.code, 0, run.err);
    assert.equal(existsSync(path.join(workspace, ".agentmesh", "runs")), false);
    const prompt = await cli(["run", "prompt", "external-test", "--node", "plan"], workspace, directory);
    assert.equal(prompt.code, 0, prompt.err); assert.match(prompt.out, /private marker/);
    const artifact = path.join(root, "plan-result.md"); writeFileSync(artifact, "# Plan\n\nReviewable plan.\n");
    const attached = await cli(["run", "attach", "external-test", "--node", "plan", "--file", artifact], workspace, directory);
    assert.equal(attached.code, 0, attached.err);
    const status = await cli(["run", "status", "external-test", "--json"], workspace, directory);
    assert.equal(status.code, 0, status.err); assert.equal(JSON.parse(status.out).run_id, "external-test");
    for (const operation of ["events", "artifacts", "validate"]) {
      const packet = await cli(["run", operation, "external-test", "--json"], workspace, directory);
      assert.equal(packet.code, 0, packet.err);
    }
    const reader = await discoverService({ directory });
    const service = await discoverService({ directory, scope: "service" });
    const records = await reader.records("runs", (await reader.workspaces()).workspaces[0].id);
    const wsId = records.records[0].workspaceId;
    const context = await reader.artifact("runs", wsId, "external-test", "context.md");
    assert.equal(context.truncated, false);
    assert.match(context.text, /authorized context/);
    await assert.rejects(reader.artifact("runs", wsId, "external-test", "../../manifest.json"), /INVALID_ARTIFACT/);
    const supported: ExecutionCommand[] = ["call", "run.create", "run.dispatch", "run.retry", "run.resume", "run.attach", "run.prompt", "run.status", "run.events", "run.validate", "run.artifacts", "calls.mark", "calls.select", "release-check.summary"];
    assert.ok(supported.includes("run.create"));
    // @ts-expect-error removed command names are not part of the SDK contract.
    const removedCommand: ExecutionCommand = "flow.status";
    assert.equal(removedCommand, "flow.status");
    const createdBySdk = await service.execute("run.create", ["--workflow", "w-f43236a0", "--assign", "plan=current", "--assign", "execute=current", "--assign", "review=current", "--assign", "decide=current", "--task", "sdk linked", "--run-id", "sdk-run"], workspace, { requestId: "sdk-run-create" });
    assert.equal(createdBySdk.exitCode, 0, createdBySdk.stderr);
    const sdkPrompt = await service.execute("run.prompt", ["sdk-run", "--node", "plan"], workspace, { requestId: "sdk-run-prompt" });
    assert.equal(sdkPrompt.exitCode, 0, sdkPrompt.stderr); assert.match(sdkPrompt.stdout, /sdk linked/);
    const sdkStatus = await service.execute("run.status", ["sdk-run", "--json"], workspace);
    assert.equal(JSON.parse(sdkStatus.stdout).run_id, "sdk-run");
    assert.match((await reader.artifact("runs", wsId, "sdk-run", "request.md")).text, /sdk linked/);
    const text = await cli(["run", "read", "external-test", "--workspace-id", wsId, "--path", "request.md"], workspace, directory);
    assert.equal(text.code, 0, text.err); assert.match(text.out, /private marker/);
    const old = await cli(["packet", "status", path.join(workspace, ".agentmesh", "runs", "old"), "--json"], workspace, directory);
    assert.equal(old.code, 2); assert.match(old.err, /REMOVED_COMMAND/);
    assert.equal(readFileSync(artifact, "utf8"), "# Plan\n\nReviewable plan.\n");
  } finally { await cli(["service", "stop", "--json"], workspace, directory); rmSync(root, { recursive: true, force: true }); }
});

test("independent calls share durable request identity across CLI and SDK, with explicit conversation links", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-call-identity-"))), directory = path.join(root, "runtime"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const count = path.join(root, "count.txt"), config = path.join(root, "config.toml"), provider = path.join(root, "provider.mjs");
  writeFileSync(provider, 'import{appendFileSync}from"node:fs";appendFileSync(process.argv[2],"once\\n");process.stdout.write("result");');
  writeFileSync(config, `schema_version = 1\n[agents.probe]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([provider, count])}\ncapabilities = ["execute"]\n`);
  try {
    await cli(["service", "start", "--json"], workspace, directory);
    const sdk: ConversationClient = await discoverService({ directory, scope: "service" });
    const ws = await sdk.openWorkspace(workspace), c = await sdk.create({ workspaceId: ws.id, title: "linked", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "probe", name: "A", responsibility: "执行" }] });
    const args = ["--agent", "probe", "--prompt", "hello", "--json"];
    const first = await cli(["--config", config, "call", ...args, "--request-id", "same-call", "--conversation-id", c.conversationId], workspace, directory);
    assert.equal(first.code, 0, first.err);
    const replay = await sdk.execute("call", args, workspace, { requestId: "same-call", configPath: config, conversationId: c.conversationId });
    assert.equal(replay.stdout, first.out); assert.equal(readFileSync(count, "utf8"), "once\n");
    const records = await sdk.records("calls", ws.id);
    assert.equal(records.records.length, 1); assert.equal(records.records[0].conversationId, c.conversationId);
    assert.equal(existsSync(path.join(workspace, ".agentmesh", "calls")), false);
    await assert.rejects(sdk.execute("call", ["--agent", "probe", "--prompt", "changed", "--json"], workspace, { requestId: "same-call", configPath: config, conversationId: c.conversationId }), /REQUEST_ID_CONFLICT/);
    await assert.rejects(sdk.execute("call", args, workspace, { requestId: "cross", configPath: config, conversationId: "unrelated-conversation" }), /CONVERSATION_NOT_FOUND/);
    const ordinaryText = await cli(["--config", config, "call", "--agent", "probe", "--prompt", "constructor", "--json", "--request-id", "ordinary-text"], workspace, directory);
    assert.equal(ordinaryText.code, 0, ordinaryText.err);
    assert.equal(readFileSync(count, "utf8"), "once\nonce\n");
  } finally { await cli(["service", "stop", "--json"], workspace, directory); rmSync(root, { recursive: true, force: true }); }
});

test("a call whose connection is lost, or whose wait is interrupted, says the outcome is unknown and names the request id", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-call-lost-"))), directory = path.join(root, "runtime"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const config = path.join(root, "config.toml"), provider = path.join(root, "provider.mjs"), started = path.join(root, "provider-started");
  writeFileSync(provider, `import fs from "node:fs";fs.writeFileSync(${JSON.stringify(started)},"started");await new Promise(resolve => setTimeout(resolve, 4000));process.stdout.write("slow");`);
  writeFileSync(config, `schema_version = 1\n[agents.probe]\nadapter = "command"\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([provider])}\ncapabilities = ["execute"]\n`);
  const waitStarted = async () => {
    rmSync(started, { force: true });
    const deadline = Date.now() + 5000;
    while (!existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(existsSync(started), true, "provider did not start");
  };
  const slow = (id: string, cwd = workspace) => { const child = spawn(process.execPath, [entry, "--config", config, "call", "--agent", "probe", "--prompt", "hi", "--json", "--request-id", id], { cwd, env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: directory }, stdio: ["ignore", "pipe", "pipe"] });
    let err = ""; child.stderr.on("data", c => err += c);
    return { child, result: new Promise<{ code: number | null; err: string }>(resolve => child.once("close", code => resolve({ code, err }))), err: () => err }; };
  try {
    await cli(["service", "start", "--json"], workspace, directory);
    // Ctrl-C ends the wait, not the task.
    const waiting = slow("wait-1"); await waitStarted(); waiting.child.kill("SIGINT");
    const interrupted = await waiting.result;
    assert.equal(interrupted.code, 130); assert.match(interrupted.err, /结果未知/); assert.match(interrupted.err, /请求 ID：wait-1/); assert.match(interrupted.err, /--request-id wait-1/);
    // The runtime goes away while the call is waiting: the request was sent and its answer cannot come.
    const owner = JSON.parse(readFileSync(path.join(directory, "OWNER.json"), "utf8")).owner.pid as number;
    const other = path.join(root, "other"); mkdirSync(other);
    const lost = slow("lost-1", other); await waitStarted(); process.kill(owner, "SIGKILL");
    const dropped = await lost.result;
    assert.equal(dropped.code, 1); assert.match(dropped.err, /结果未知/); assert.match(dropped.err, /请求 ID：lost-1/); assert.doesNotMatch(dropped.err, /fetch failed/);
  } finally { await cli(["service", "stop", "--json"], workspace, directory).catch(() => undefined); rmSync(root, { recursive: true, force: true }); }
});

test("lost execution outcome remains unknown after restart; completed authority survives backup without business copies", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-call-outcome-"))), authority = path.join(root, "client-v1"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  try {
    const request = { command: "call" as const, args: ["--agent", "probe"], cwd: workspace, requestId: "unknown-call" };
    let spawns = 0;
    await assert.rejects(createActivityJournal(authority).execute(request, async () => { spawns++; throw new Error("outcome lost"); }), /outcome lost/);
    await assert.rejects(createActivityJournal(authority).execute(request, async () => { spawns++; throw new Error("must not spawn"); }), /UNKNOWN_OUTCOME/);
    assert.equal(spawns, 1);
    const store = new ConversationStorage({ root: authority });
    await assert.rejects(store.backup(path.join(root, "unsafe-backup")), /reconcil|unknown|prepared/i);
    const completedRoot = path.join(root, "completed-v1"), completed = createActivityJournal(completedRoot);
    const result = { stdout: "immutable output", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    await completed.execute({ ...request, requestId: "completed-call" }, async () => result);
    const completedStore = new ConversationStorage({ root: completedRoot }), backup = path.join(root, "backup"), restoredRoot = path.join(root, "restored-v1");
    await completedStore.backup(backup); await new ConversationStorage({ root: restoredRoot }).restore(backup);
    const replay = await createActivityJournal(restoredRoot).execute({ ...request, requestId: "completed-call" }, async () => { throw new Error("duplicate spawn"); });
    assert.deepEqual(replay, result);
    const completedWorkspace = completedStore.listClientWorkspaces()[0];
    const requestDirectory = path.join(await completedStore.activityRoot(completedWorkspace.id), "requests");
    writeFileSync(path.join(requestDirectory, "a".repeat(64) + ".json"), '{"schemaVersion":', { mode: 0o600 });
    await assert.rejects(completedStore.backup(path.join(root, "corrupt-backup")), /INVALID_REQUEST_JOURNAL/);
    assert.equal(existsSync(path.join(workspace, ".agentmesh")), false);
    const unknownRoot = path.join(root, "unknown-v1");
    await createActivityJournal(unknownRoot).execute({ ...request, requestId: "unknown-result" }, async () => ({ stdout: "", stderr: "", exitCode: 1, truncated: false, status: "unknown", code: "WAITING_RECONCILE" }));
    await assert.rejects(new ConversationStorage({ root: unknownRoot }).backup(path.join(root, "unknown-backup")), /reconcil|unknown/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity preflight distinguishes no spawn from unknown and rejects a missing run id before any execution", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-preflight-"))), authority = path.join(root, "client-v1"), workspace = path.join(root, "workspace");
  mkdirSync(workspace); let spawns = 0;
  try {
    const request = { command: "run.create" as const, args: ["--run-id"], cwd: workspace, requestId: "missing-run-id" };
    const journal = createActivityJournal(authority);
    await assert.rejects(journal.execute(request, async () => { spawns++; return { stdout: "", stderr: "", exitCode: 0, truncated: false }; }), /INVALID_ACTIVITY_ID/);
    assert.equal(spawns, 0);
    const call = { command: "call" as const, args: ["--agent", "probe"], cwd: workspace, requestId: "preflight-call" };
    await assert.rejects(journal.execute(call, async () => { throw new ActivityError("NOT_SPAWNED"); }), /NOT_SPAWNED/);
    assert.equal((await journal.records("call"))[0].status, "not_spawned");
    const result = { stdout: "executed once", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    assert.deepEqual(await createActivityJournal(authority).execute(call, async () => { spawns++; return result; }), result);
    assert.equal(spawns, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("failed call validation without a call artifact does not leave an empty activity record", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-empty-call-"))), authority = path.join(root, "client-v1"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  try {
    const journal = createActivityJournal(authority), store = new ConversationStorage({ root: authority });
    let spawns = 0;
    const request = { command: "call" as const, args: ["--agent", "probe", "--file", "missing.webp"], cwd: workspace, requestId: "bad-attachment" };
    const result = { stdout: "", stderr: "attachment not found: missing.webp\n", exitCode: 2, truncated: false, status: "completed" as const };
    assert.deepEqual(await journal.execute(request, async () => { spawns++; return result; }), result);
    assert.equal(spawns, 1);
    assert.deepEqual(await journal.records("call"), []);
    assert.deepEqual(store.listActivity(), []);
    assert.deepEqual(await createActivityJournal(authority).execute(request, async () => { spawns++; return result; }), result);
    assert.equal(spawns, 1, "the cached validation failure is replayed without another spawn");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("failed run creation removes its partial directory so the run id can be reused", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-partial-run-"))), authority = path.join(root, "client-v1"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  try {
    const journal = createActivityJournal(authority), store = new ConversationStorage({ root: authority });
    const registered = await store.openWorkspace(workspace), activityRoot = await store.activityRoot(registered.id);
    const request = { command: "run.create" as const, args: ["--run-id", "partial-run"], cwd: workspace, requestId: "failed-run" };
    const failed = { stdout: "", stderr: "validation failed\n", exitCode: 2, truncated: false, status: "completed" as const };
    assert.deepEqual(await journal.execute(request, async (_request, rootDir) => {
      const partial = path.join(rootDir, "runs", "partial-run");
      mkdirSync(partial, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(partial, "request.md"), "partial\n", { mode: 0o600 });
      return failed;
    }), failed);
    assert.equal(existsSync(path.join(activityRoot, "runs", "partial-run")), false, "the partial record directory is removed");
    assert.deepEqual(await journal.records("run", registered.id), []);
    assert.deepEqual(store.listActivity(), []);
    const success = { stdout: "created", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    assert.deepEqual(await journal.execute({ ...request, requestId: "retry-run" }, async (_request, rootDir) => {
      const target = path.join(rootDir, "runs", "partial-run");
      mkdirSync(target, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(target, "status.json"), JSON.stringify({ run_status: "pending" }), { mode: 0o600 });
      return success;
    }), success);
    assert.equal((await journal.records("run", registered.id)).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a removal tombstone left by an interrupted delete is resumed and cleaned up", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-remove-resume-"))), authority = path.join(root, "client-v1"), workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  try {
    const journal = createActivityJournal(authority), store = new ConversationStorage({ root: authority });
    const registered = await store.openWorkspace(workspace), activityRoot = await store.activityRoot(registered.id);
    const request = { command: "call" as const, args: ["--agent", "probe"], cwd: workspace, requestId: "remove-resume" };
    const result = { stdout: "ok", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    await journal.execute(request, async () => result);
    const record = (await journal.records("call", registered.id))[0];
    const artifactDir = path.join(activityRoot, "calls", record.id);
    mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(artifactDir, "call.json"), JSON.stringify({ status: "success" }), { mode: 0o600 });
    const requestsDir = path.join(activityRoot, "requests");
    const journalFile = path.join(requestsDir, readdirSync(requestsDir).find(name => name.endsWith(".json"))!);
    const parsed = JSON.parse(readFileSync(journalFile, "utf8"));
    writeFileSync(journalFile, JSON.stringify({ schemaVersion: 1, requestId: parsed.requestId, digest: parsed.digest, record: parsed.record, state: "completed", attempts: parsed.attempts, removed: true }), { mode: 0o600 });
    assert.deepEqual(await journal.records("call", registered.id), [], "a tombstoned record is hidden before cleanup finishes");
    await journal.remove("call", registered.id, record.id);
    assert.equal(existsSync(artifactDir), false);
    assert.equal(existsSync(journalFile), false);
    assert.deepEqual(store.listActivity(), []);
    await assert.rejects(journal.remove("call", registered.id, record.id), /ACTIVITY_NOT_FOUND/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deleting an activity record removes its journal and artifacts, and refuses a running one", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-activity-remove-")));
  try {
    const authority = path.join(root, "runtime"), workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const journal = createActivityJournal(authority), store = new ConversationStorage({ root: authority });
    const registered = await store.openWorkspace(workspace);
    const result = { stdout: "ok", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    const request = { command: "call" as const, args: ["--agent", "probe"], cwd: workspace, requestId: "remove-call" };
    await journal.execute(request, async () => result);
    const completed = (await journal.records("call", registered.id))[0];
    assert.ok(completed.createdAt && !Number.isNaN(Date.parse(completed.createdAt)), "records expose a start time for day grouping");
    assert.equal(completed.workspaceLabel, registered.label, "records name the workspace instead of only its id");
    assert.equal(completed.workspacePath, workspace, "records expose the workspace path for the detail header");
    const artifactDir = path.join(await store.activityRoot(registered.id), "calls", completed.id);
    mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(artifactDir, "stdout.txt"), "artifact", { mode: 0o600 });
    writeFileSync(path.join(artifactDir, "call.json"), JSON.stringify({ created_at: "2026-01-02T03:04:05.000Z" }), { mode: 0o600 });
    assert.equal((await journal.records("call", registered.id))[0].createdAt, "2026-01-02T03:04:05.000Z", "the artifact clock wins over the journal file time");
    await journal.remove("call", registered.id, completed.id);
    assert.equal((await journal.records("call", registered.id)).length, 0);
    assert.equal(existsSync(artifactDir), false);
    await assert.rejects(journal.remove("call", registered.id, completed.id), /ACTIVITY_NOT_FOUND/);

    let release: (() => void) | undefined;
    const running = journal.execute({ ...request, requestId: "remove-running" }, () => new Promise(resolve => { release = () => resolve(result); }));
    let live: Awaited<ReturnType<typeof journal.records>> = [];
    for (let attempt = 0; attempt < 40 && !live.length; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 25));
      live = (await journal.records("call", registered.id)).filter(record => record.status === "running");
    }
    assert.equal(live.length, 1);
    await assert.rejects(journal.remove("call", registered.id, live[0].id), /ACTIVITY_RUNNING/);
    release?.();
    await running;
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity list derives the title from the artifact independently of its start time", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-activity-title-")));
  try {
    const authority = path.join(root, "runtime"), workspace = path.join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const journal = createActivityJournal(authority), store = new ConversationStorage({ root: authority });
    const registered = await store.openWorkspace(workspace), activityRoot = await store.activityRoot(registered.id);
    const result = { stdout: "ok", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    const request = { command: "call" as const, args: ["--agent", "probe"], cwd: workspace, requestId: "title-call" };
    await journal.execute(request, async () => result);
    writeFileSync(path.join(activityRoot, "requests", "a".repeat(64) + ".json"), "{ malformed journal", { mode: 0o600 });
    const call = (await journal.records("call", registered.id))[0];
    assert.equal(call.title, undefined, "no artifact yet means no title, and the list row still exists");
    assert.equal(call.outcome, undefined, "worker completion is not a recorded business outcome");
    assert.ok(call.createdAt && !Number.isNaN(Date.parse(call.createdAt)));

    const callDir = path.join(activityRoot, "calls", call.id);
    mkdirSync(callDir, { recursive: true, mode: 0o700 });
    const callFile = path.join(callDir, "call.json");
    writeFileSync(callFile, JSON.stringify({ created_at: "2026-01-02T03:04:05.000Z", title: "复核接口", status: "failed", exit_code: null }), { mode: 0o600 });
    let reread = (await journal.records("call", registered.id))[0];
    assert.equal(reread.title, "复核接口");
    assert.equal(reread.createdAt, "2026-01-02T03:04:05.000Z", "the artifact clock still wins");
    assert.deepEqual(reread.outcome, { status: "failed", exitCode: null });
    assert.equal(reread.status, "completed");
    assert.equal(reread.result?.exitCode, 0);

    writeFileSync(callFile, JSON.stringify({ title: "仅标题" }), { mode: 0o600 });
    reread = (await journal.records("call", registered.id))[0];
    assert.equal(reread.title, "仅标题", "a title is kept when the artifact has no usable time");
    assert.ok(reread.createdAt && !Number.isNaN(Date.parse(reread.createdAt)), "the time falls back to the journal file");

    writeFileSync(callFile, JSON.stringify({ created_at: "2026-01-02T03:04:05.000Z", title: "   " }), { mode: 0o600 });
    assert.equal((await journal.records("call", registered.id))[0].title, undefined, "blank titles fall back to the caller's label");

    // A journal that already carries createdAt must still read the artifact for its title.
    const syntheticId = "call-synthetic-created", created = "2026-02-03T04:05:06.000Z";
    writeFileSync(path.join(activityRoot, "requests", "b".repeat(64) + ".json"), JSON.stringify({
      schemaVersion: 1, requestId: "synthetic", digest: "digest", state: "completed",
      record: { id: syntheticId, kind: "call", workspaceId: registered.id, conversationId: null, workItemId: null, status: "completed", artifactRef: "ref", createdAt: created },
    }), { mode: 0o600 });
    const syntheticDir = path.join(activityRoot, "calls", syntheticId);
    mkdirSync(syntheticDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(syntheticDir, "call.json"), JSON.stringify({ title: "请求已带时间" }), { mode: 0o600 });
    const synthetic = (await journal.records("call", registered.id)).find(record => record.id === syntheticId);
    assert.equal(synthetic?.title, "请求已带时间", "the artifact is still read when createdAt is already present");
    assert.equal(synthetic?.createdAt, created, "the journal clock is kept");

    const runRequest = { command: "run.create" as const, args: [] as string[], cwd: workspace, requestId: "title-run" };
    await journal.execute(runRequest, async () => result);
    const run = (await journal.records("run", registered.id))[0];
    const runDir = path.join(activityRoot, "runs", run.id);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(runDir, "status.json"), JSON.stringify({ title: "发版校验", created_at: "2026-03-04T05:06:07.000Z", run_status: "running" }), { mode: 0o600 });
    const rereadRun = (await journal.records("run", registered.id))[0];
    assert.equal(rereadRun.title, "发版校验", "runs read their title from status.json");
    assert.equal(rereadRun.createdAt, "2026-03-04T05:06:07.000Z");
    assert.equal(rereadRun.outcome?.status, "running");
    assert.equal(rereadRun.status, "completed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
