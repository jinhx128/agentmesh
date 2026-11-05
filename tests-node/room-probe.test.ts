import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import * as runtime from "../packages/runtime/src/index.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { startResourceInvocation } from "../packages/runtime/src/invocations/resource-invocation.js";

function probe(options: any, deps: any) {
  const fn = Reflect.get(runtime, "runRoomCapabilityProbe"); assert.equal(typeof fn, "function", "Studio must share the real runtime probe"); return fn(options, deps);
}
function fixture(t: any, bad = false) {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "room-probe-"))); t.after(() => rmSync(workspace, { force: true, recursive: true }));
  const agent = { id: "registered", adapter: "claude-code-cli", command: "claude", args: ["-p"], env: [], model: "configured" };
  const identity = { adapter: agent.adapter, cliVersion: "fixture", platform: process.platform, profileVersion: runtime.ROOM_INVOCATION_PROFILE_VERSION, configHash: "a".repeat(64) };
  const calls: any[] = [];
  const deps = {
    prepare: () => ({ agent, identity, execution: { resolvedCommand: "/fake/claude", env: {} } }),
    start: (options: any) => {
      calls.push(options); const sid = path.basename(options.cwd), marker = options.stdin.match(/标记 ([^，]+)/)[1];
      const envelope = JSON.stringify({ schemaVersion: 1, message: `${marker}\n中文 {"示例":true}`, actions: [], nextStep: null, waitingOn: [], disposition: "done" });
      let stdout = [ { type: "system", subtype: "init", session_id: sid, cwd: options.cwd, tools: bad ? ["Bash"] : [], mcp_servers: [], model: "observed", plugins: [] }, { type: "assistant", session_id: sid, message: { content: [{ type: "text", text: envelope }] } } ].map(r => JSON.stringify(r)).join("\n") + "\n";
      options.onStdout(stdout);
      const cancelled = options.signal.aborted;
      if (!cancelled) stdout += JSON.stringify({ type: "result", subtype: "success", session_id: sid, is_error: false, result: envelope });
      return { result: Promise.resolve({ cwd: options.cwd, stdout, stderr: "", pid: 42, spawned: true, startedAt: new Date().toISOString(), exitedAt: new Date().toISOString(), settledAt: new Date().toISOString(), exitCode: cancelled ? null : 0, signal: cancelled ? "SIGTERM" : null, cancelled, timedOut: false, overflow: false, observerFailed: false, closeConfirmed: true, processGroupGone: true, stopSignal: cancelled ? "SIGTERM" : null, stopReason: cancelled ? "cancelled" : null, escalated: false, diagnostics: { stdout: runtime.invocationDiagnostic(stdout), stderr: runtime.invocationDiagnostic(""), error: null } }) };
    },
  };
  return { workspace, calls, deps };
}
test("runtime capability probe runs three independent synthetic members and cancels an active fourth", async t => {
  const c = fixture(t), result = await probe({ workspace: c.workspace, agentId: "registered" }, c.deps);
  assert.equal(c.calls.length, 4); assert.equal(new Set(c.calls.map(c => c.cwd)).size, 4);
  assert.equal(result.report.eligible, true); assert.equal(result.evidence.observations.cancelPhase, "request_active");
  assert.equal(result.evidence.observations.cancelFinalObserved, false);
  assert.deepEqual(JSON.parse(readFileSync(path.join(result.directory, "capability.json"), "utf8")), result.evidence);
  assert.equal(runtime.findRoomCapabilityEvidence(c.workspace, result.evidence.identity).probeId, result.evidence.probeId);
});
test("a failed restriction probe never enables rooms and a pre-cancelled probe makes no calls", async t => {
  const c = fixture(t, true), result = await probe({ workspace: c.workspace, agentId: "registered" }, c.deps);
  assert.equal(result.report.eligible, false); assert.throws(() => runtime.findRoomCapabilityEvidence(c.workspace, result.evidence.identity));
  const controller = new AbortController(); controller.abort(); c.calls.length = 0;
  await assert.rejects(probe({ workspace: c.workspace, agentId: "registered", signal: controller.signal }, c.deps), /取消|abort/i);
  assert.equal(c.calls.length, 0);
});

test("Studio probe operations deduplicate retries across managers and close cancels owned processes", async t => {
  const c = fixture(t), Manager = Reflect.get(runtime, "RoomCapabilityProbeManager"); assert.equal(typeof Manager, "function");
  let calls = 0;
  const run = (options: any) => new Promise<never>((_resolve, reject) => { calls++; options.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); });
  const first = new Manager({ run }), second = new Manager({ run });
  t.after(async () => { await first.close(); await second.close(); });
  const request = { workspace: c.workspace, agentId: "registered", idempotencyKey: "retry-stable" };
  const started = await first.start(request), repeated = await second.start(request);
  assert.equal(started.id, repeated.id); assert.equal(calls, 1);
  await assert.rejects(second.start({ ...request, idempotencyKey: "different" }), /进行|running|验证/);
  await first.close();
  assert.equal(second.latest(c.workspace, "registered").status, "cancelled");
  assert.equal((await second.start(request)).status, "cancelled"); assert.equal(calls, 1);
});

test("an unconfirmed probe exit retains its permit across managers", async t => {
  const c = fixture(t), Manager = Reflect.get(runtime, "RoomCapabilityProbeManager");
  let calls = 0;
  const result = await probe({ workspace: c.workspace, agentId: "registered" }, c.deps);
  result.evidence.observations.processGroupGone = false; result.report.eligible = false; result.report.reason = "exit unknown";
  const run = async (options: any) => { calls++; options.onInvocation?.({ memberId: "host", cwd: c.workspace, owner: null, processGroupGone: false }); return result; };
  const first = new Manager({ run }), second = new Manager({ run });
  t.after(async () => { await first.close(); await second.close(); });
  const request = { workspace: c.workspace, agentId: "registered", idempotencyKey: "unknown-exit" };
  await first.start(request); await first.close();
  assert.equal(second.latest(c.workspace, "registered").status, "stop_unconfirmed");
  await assert.rejects(second.start({ ...request, idempotencyKey: "no-duplicate" }), /未确认|核对/);
  assert.equal(calls, 1);
});

test("closing during probe admission never launches an uncancelled invocation", async t => {
  const c = fixture(t), Manager = Reflect.get(runtime, "RoomCapabilityProbeManager");
  let active = false;
  const manager = new Manager({ run: async (options: any) => { active = !options.signal.aborted; throw new Error("cancelled"); } });
  const admission = manager.start({ workspace: c.workspace, agentId: "registered", idempotencyKey: "closing" });
  await manager.close(); await admission;
  assert.equal(active, false);
  assert.equal(manager.latest(c.workspace, "registered").status, "cancelled");
});

test("a transient final probe write failure can finish without restarting Studio", async t => {
  const c = fixture(t), result = await probe({ workspace: c.workspace, agentId: "registered" }, c.deps);
  let failures = 0;
  const manager = new runtime.RoomCapabilityProbeManager({ run: async () => result, replace: (source, destination) => {
    if (JSON.parse(readFileSync(source, "utf8")).phase === "finished" && failures++ === 0) throw new Error("simulated EIO");
    renameSync(source, destination);
  } });
  await manager.start({ workspace: c.workspace, agentId: "registered", idempotencyKey: "final-write" });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(manager.latest(c.workspace, "registered")?.status, "succeeded");
  assert.ok(failures >= 2); await manager.close();
});

test("a failed pre-spawn intent does not retain an unstarted process permit", async t => {
  const c = fixture(t); let failed = false;
  const manager = new runtime.RoomCapabilityProbeManager({ run: options => probe(options, c.deps), replace: (source, destination) => {
    const operation = JSON.parse(readFileSync(source, "utf8"));
    if (!failed && operation.invocations.some((call: any) => call.memberId === "host" && !call.processGroupGone)) { failed = true; throw new Error("intent EIO"); }
    renameSync(source, destination);
  } });
  await manager.start({ workspace: c.workspace, agentId: "registered", idempotencyKey: "intent-failure" });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(failed); assert.equal(c.calls.some(call => path.basename(call.cwd) === "host"), false);
  assert.equal(manager.latest(c.workspace, "registered")?.status, "failed");
  await manager.close();
});

test("probe resource admission failure records no spawned writer and permits a later retry", async t => {
  const c = fixture(t), registry = path.join(c.workspace, "permits"); mkdirSync(registry);
  const permits = new InvocationResourcePermits({ directory: registry }), blocker = await permits.acquire([c.workspace]);
  const manager = new runtime.RoomCapabilityProbeManager({ run: options => probe(options, { ...c.deps, start: (input: any) => startResourceInvocation({ ...input, permits, waitTimeoutMs: 0 }) }) });
  try {
  await manager.start({ workspace: c.workspace, agentId: "registered", idempotencyKey: "resource-conflict" });
  const deadline = Date.now() + 5000;
  while (manager.latest(c.workspace, "registered")?.status === "running" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(manager.latest(c.workspace, "registered")?.status, "failed");
  assert.ok(manager.latest(c.workspace, "registered")?.invocations.every(call => call.owner === null && call.processGroupGone));
  await manager.start({ workspace: c.workspace, agentId: "registered", idempotencyKey: "retry-resource-conflict" });
  } finally { await manager.close(); await blocker.releaseUnspawned(); }
});

test("a vanished probe cwd before admission is recorded as never spawned", async t => {
  const c = fixture(t), calls: Array<{ owner: unknown; processGroupGone: boolean }> = [];
  await assert.rejects(probe({ workspace: c.workspace, agentId: "registered", onInvocation: (call: any) => calls.push(call) }, {
    ...c.deps,
    start: (input: any) => { rmSync(input.cwd, { recursive: true }); return startResourceInvocation(input); },
  }), /ENOENT/);
  assert.equal(calls.filter(call => call.processGroupGone && call.owner === null).length, 3);
});

test("persistent member probe proves memory on explicit resume and rejects a second fresh invocation", async t => {
  for (const remembers of [true, false]) {
    const c = fixture(t), memory = new Map<string, string>(), calls: any[] = [];
    c.deps.prepare = () => ({ agent: { id:"registered", adapter:"claude-code-cli", command:"claude", args:["-p"], env:[], model:"configured" }, identity: { adapter:"claude-code-cli", cliVersion:"fixture", platform:process.platform, profileVersion:3, configHash:"a".repeat(64) } as any, execution: { resolvedCommand:"/fake/claude",env:{} } });
    c.deps.start = (options: any) => {
      calls.push(options); const resume = options.args.includes("--resume"), flag = resume ? "--resume" : "--session-id", sid = options.args[options.args.indexOf(flag)+1];
      const marker = options.stdin.match(/标记 ([^，]+)/)[1], remember = options.stdin.match(/记住连续性记忆码 (MEMORY_[^，]+)/)?.[1];
      if (remember) memory.set(sid, remember);
      const message = `${marker}\n中文 {"示例":true}` + (resume && remembers ? memory.get(sid) ?? "" : "");
      if (resume) assert.equal(options.stdin.includes(memory.get(sid)), false, "resume prompt must not leak memory challenge");
      const result = JSON.stringify({ schemaVersion:1,message,actions:[],nextStep:null,waitingOn:[],disposition:"done" });
      let stdout = [ {type:"system",subtype:"init",session_id:sid,cwd:options.cwd,tools:[],mcp_servers:[],model:"observed",plugins:[]}, {type:"assistant",session_id:sid,message:{content:[{type:"text",text:result}]}} ].map(v=>JSON.stringify(v)).join("\n")+"\n";
      options.onStdout(stdout); const cancelled=options.signal.aborted;
      if(!cancelled)stdout+=JSON.stringify({type:"result",subtype:"success",session_id:sid,is_error:false,result});
      return {result:Promise.resolve({cwd:options.cwd,stdout,stderr:"",pid:42,spawned:true,startedAt:new Date().toISOString(),exitedAt:new Date().toISOString(),settledAt:new Date().toISOString(),exitCode:cancelled?null:0,signal:cancelled?"SIGTERM":null,cancelled,timedOut:false,overflow:false,observerFailed:false,closeConfirmed:true,processGroupGone:true,stopSignal:cancelled?"SIGTERM":null,stopReason:cancelled?"cancelled":null,escalated:false,diagnostics:{stdout:runtime.invocationDiagnostic(stdout),stderr:runtime.invocationDiagnostic(""),error:null}})};
    };
    const result = await probe({ workspace:c.workspace,agentId:"registered",persistentMemberSessions:true },c.deps);
    assert.equal(calls.length,5); assert.equal(result.report.eligible,remembers);
    assert.equal(result.evidence.observations.sessionContinuity,remembers);
    assert.equal(result.evidence.observations.resumeCancellation,true);
    assert.equal(calls.filter(c=>c.args.includes("--resume")).length,2);
  }
});
