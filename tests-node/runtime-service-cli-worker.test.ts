import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const modulePath = "../packages/runtime/src/service/index.js";
const load = async (): Promise<any> => import(modulePath);
const workerPath = fileURLToPath(new URL("./fixtures/runtime-cli-worker-child.js", import.meta.url));
const servicePath = fileURLToPath(new URL("./fixtures/runtime-service-child.js", import.meta.url));
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runtime-cli-worker-")));
  const workspace = path.join(root, "workspace");
  const directory = path.join(root, "runtime");
  const configPath = path.join(root, "agentmesh.toml");
  mkdirSync(workspace);
  writeFileSync(configPath, "# worker test\n");
  return { root, workspace, directory, configPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
async function start(f: ReturnType<typeof fixture>, options: Record<string, unknown> = {}, serviceOptions: Record<string, unknown> = {}) {
  const api = await load();
  const worker = api.createRuntimeCliWorkerHandler({ entrypoint: workerPath, assertNoLegacyWriters: async () => {}, canReleaseWorkspace: async () => true, ...options });
  const handle = await api.runRuntimeService({ directory: f.directory, handler: worker.handle, onStop: worker.stop, canIdle: () => worker.activeCount() === 0, ...serviceOptions });
  return { api, worker, handle };
}

test("activity artifact route serves base64 attachment previews and rejects missing or escaping paths", async () => {
  const f = fixture(), authority = path.join(f.root, "authority");
  const { api, handle } = await start(f, { authorityRoot: authority });
  try {
    const { createActivityJournal } = await import("../packages/runtime/src/service/activity.js");
    const journal = createActivityJournal(authority);
    const bytes = Buffer.from("RIFF....WEBP-preview");
    await journal.execute({ command: "call", args: ["--agent", "probe"], cwd: f.workspace, requestId: "attachment-preview" }, async (_request: unknown, root: string, recordId?: string) => {
      const recordDir = path.join(root, "calls", recordId!);
      mkdirSync(path.join(recordDir, "attachments"), { recursive: true, mode: 0o700 });
      writeFileSync(path.join(recordDir, "call.json"), JSON.stringify({ id: recordId }), { mode: 0o600 });
      writeFileSync(path.join(recordDir, "attachments", "7.webp"), bytes, { mode: 0o600 });
      writeFileSync(path.join(recordDir, "attachments", "notes.txt"), "hello preview", { mode: 0o600 });
      return { stdout: "", stderr: "", exitCode: 0, truncated: false, status: "completed" as const };
    });
    const [record] = await journal.records("call");
    const headers = api.runtimeServiceHeaders(handle.endpoint);
    const route = `/api/v1/calls/${record.id}/artifacts?workspaceId=${encodeURIComponent(record.workspaceId)}`;
    const ok = await fetch(`${handle.endpoint.url}${route}&path=${encodeURIComponent("attachments/7.webp")}&encoding=base64`, { headers });
    assert.equal(ok.status, 200);
    const body = await ok.json() as { data: string; mimeType: string; truncated: boolean };
    assert.equal(body.data, bytes.toString("base64"));
    assert.equal(body.mimeType, "image/webp");
    assert.equal(body.truncated, false);
    const locate = await fetch(`${handle.endpoint.url}${route}&path=${encodeURIComponent("attachments/notes.txt")}&locate=1`, { headers });
    assert.equal(locate.status, 200);
    const locateBody = await locate.json() as { path: string };
    assert.ok(locateBody.path.includes("agentmesh-attachment-reveal") && !locateBody.path.startsWith(authority), "locate reveals a safe copy outside private activity storage");
    assert.equal(locateBody.path.endsWith(path.join("calls", record.id, "notes.txt")), true);
    assert.equal(readFileSync(locateBody.path, "utf8"), "hello preview");
    assert.equal(existsSync(path.join(authority, "activity", record.workspaceId, "calls", record.id, "attachments", ".DS_Store")), false);
    assert.equal((await fetch(`${handle.endpoint.url}${route}&path=${encodeURIComponent("../other/attachments/notes.txt")}&locate=1`, { headers })).status, 400);
    const preview = await fetch(`${handle.endpoint.url}${route}&path=${encodeURIComponent("attachments/notes.txt")}&preview=1&name=notes.txt&mimeType=text/plain`, { headers });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json() as { text: string; mimeType: string; truncated: boolean; binary: boolean };
    assert.equal(previewBody.text, "hello preview");
    assert.equal(previewBody.mimeType, "text/plain");
    assert.equal(previewBody.truncated, false);
    assert.equal(previewBody.binary, false);
    assert.equal((await fetch(`${handle.endpoint.url}/api/v1/calls/call-missing/artifacts?workspaceId=${encodeURIComponent(record.workspaceId)}&path=${encodeURIComponent("attachments/7.webp")}&encoding=base64`, { headers })).status, 404);
    assert.equal((await fetch(`${handle.endpoint.url}${route}&path=${encodeURIComponent("../other/attachments/7.webp")}&encoding=base64`, { headers })).status, 400);
  } finally { await handle.close(); f.cleanup(); }
});

test("CLI worker allowlist prepends fixed commands and marks its child to prevent recursive dispatch", async () => {
  const f = fixture(), { api, handle } = await start(f);
  try {
    for (const [command, words] of Object.entries({ call: ["call"], "run.create": ["run", "create"], "run.dispatch": ["run", "dispatch"], "run.retry": ["run", "retry"], "run.resume": ["run", "resume"], "run.attach": ["run", "attach"], "run.prompt": ["run", "prompt"], "calls.mark": ["calls", "mark"], "calls.select": ["calls", "select"] })) {
      const result = await api.dispatchRuntimeCliCommand(handle.endpoint, command, ["--task", "test-task"], f.workspace, f.configPath);
      assert.equal(result.exitCode, 0);
      const parsed = JSON.parse(result.stdout);
      assert.deepEqual(parsed.args, ["--config", f.configPath, ...words, "--task", "test-task"]);
      assert.equal(parsed.worker, "1");
      assert.equal(result.stderr, "");
    }
  } finally { await handle.close(); f.cleanup(); }
});

test("exited CLI worker retains workspace ownership while detached provider evidence is active or unknown", async () => {
  const f = fixture();
  let providerGone = false, inspections = 0;
  const { api, handle, worker } = await start(f, { canReleaseWorkspace: async (workspace: string) => {
    assert.equal(workspace, f.workspace); inspections++; return providerGone;
  } }, { idleTimeoutMs: 100 });
  try {
    const result = await api.dispatchRuntimeCliCommand(handle.endpoint, "call", [], f.workspace);
    assert.equal(result.exitCode, 0);
    assert.equal(worker.activeCount(), 1, "a detached provider may outlive the worker group");
    await delay(180);
    assert.equal(existsSync(path.join(f.directory, "WRITER.json")), true);
    assert.equal((await api.statusRuntimeService({ directory: f.directory })).state, "running");
    await assert.rejects(worker.stop(), /unconfirmed|retained/i);
    assert.ok(inspections >= 2, "shutdown must inspect workspace evidence again");
    assert.equal(worker.activeCount(), 1);
    providerGone = true;
    await worker.stop();
    assert.equal(worker.activeCount(), 0);
  } finally { providerGone = true; await handle.close(); f.cleanup(); }
});

test("post-exit inspection failure retains ownership until a later trusted check succeeds", async () => {
  const f = fixture(); let inspectFails = true;
  const { api, handle, worker } = await start(f, { canReleaseWorkspace: async () => {
    if (inspectFails) throw new Error("permit metadata unreadable");
    return true;
  } });
  try {
    const result = await api.dispatchRuntimeCliCommand(handle.endpoint, "run.create", [], f.workspace);
    assert.equal(result.exitCode, 0);
    assert.equal(worker.activeCount(), 1);
    await assert.rejects(worker.stop(), /unconfirmed|retained/i);
    inspectFails = false;
    await worker.stop();
    assert.equal(worker.activeCount(), 0);
  } finally { inspectFails = false; await handle.close(); f.cleanup(); }
});

test("worker rejects unknown command, malformed args, noncanonical cwd and config path traversal", async () => {
  const f = fixture(), { api, handle } = await start(f);
  const endpoint = handle.endpoint;
  const send = (body: unknown) => api.requestRuntimeService(endpoint, { path: "/api/v1/service/cli/dispatch", method: "POST", body });
  try {
    await assert.rejects(send({ command: "service.stop", args: [], cwd: f.workspace }), /400/);
    await assert.rejects(send({ command: "call", args: ["x\0y"], cwd: f.workspace }), /400/);
    await assert.rejects(send({ command: "call", args: [3], cwd: f.workspace }), /400/);
    await assert.rejects(send({ command: "call", args: [], cwd: `${f.workspace}/../workspace` }), /400/);
    const configAlias = path.join(f.root, "config-alias.toml"); symlinkSync(f.configPath, configAlias);
    await assert.rejects(send({ command: "call", args: [], cwd: f.workspace, configPath: configAlias }), /400/);
    await assert.rejects(send({ command: "call", args: [], cwd: path.join(f.root, "missing") }), /400/);
    await assert.rejects(send({ command: "call", args: [], cwd: f.workspace, env: { AGENTMESH_RUNTIME_WORKER: "0" } }), /400/);
    const unknownRoute = await api.requestRuntimeService(endpoint, { path: "/api/v1/service/cli/unknown", method: "POST", body: {} }).catch((error: Error) => error);
    assert.match(unknownRoute.message, /404/);
  } finally { await handle.close(); f.cleanup(); }
});

test("legacy writer conflict blocks service spawn before a CLI child starts", async () => {
  const f = fixture(); let checks = 0;
  const { api, handle } = await start(f, { assertNoLegacyWriters: async (workspace: string) => { checks++; assert.equal(workspace, f.workspace); throw new Error("active permit"); } });
  try {
    await assert.rejects(api.dispatchRuntimeCliCommand(handle.endpoint, "run.dispatch", ["run-1"], f.workspace), /409/);
    assert.equal(checks, 1);
  } finally { await handle.close(); f.cleanup(); }
});

test("worker output stays bounded and child failures return their exit status", async () => {
  const f = fixture(), { api, handle } = await start(f, { maxOutputBytes: 4096 });
  try {
    const large = await api.dispatchRuntimeCliCommand(handle.endpoint, "call", ["--large"], f.workspace);
    assert.equal(large.truncated, true);
    assert.ok(Buffer.byteLength(large.stdout) <= 4096);
    const failed = await api.dispatchRuntimeCliCommand(handle.endpoint, "run.create", ["--stderr", "--fail"], f.workspace);
    assert.equal(failed.exitCode, 7);
    assert.equal(failed.stderr, "worker-error\n");
  } finally { await handle.close(); f.cleanup(); }
});

test("bounded service stop terminates an in-flight worker and waits for its result", async () => {
  const f = fixture(), { api, handle, worker } = await start(f, { killGraceMs: 50 });
  try {
    const resultPromise = api.dispatchRuntimeCliCommand(handle.endpoint, "run.create", ["--sleep", "--ignore-term"], f.workspace);
    const end = Date.now() + 3000;
    while (worker.activeCount() === 0 && Date.now() < end) await delay(10);
    assert.equal(worker.activeCount(), 1);
    assert.equal(await api.stopRuntimeService({ directory: f.directory, timeoutMs: 5000 }), true);
    const result = await resultPromise;
    assert.equal(result.exitCode, 130);
    assert.equal(result.status, "cancelled");
    assert.equal(result.code, "SERVICE_STOPPED");
    assert.equal(worker.activeCount(), 0);
    await handle.closed;
  } finally { await handle.close().catch(() => {}); f.cleanup(); }
});
