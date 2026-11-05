// Synthetic inputs only. Registration and provider sessions remain untouched.
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { prepareRegisteredRoomInvocation } from "../adapters.js";
import { roomDirectory, roomProcessOwner } from "../rooms/transactions.js";
import { assessRoomCapabilities, observeRoomProviderOutput, parseRoomProviderResult, prepareRoomInvocation, RoomCapabilityEvidenceSchema } from "../adapters/room-capabilities.js";
import { startInvocationProcess, invocationDiagnostic, type InvocationProcessOptions } from "./process.js";
import { InvocationNotStartedError, startResourceInvocation } from "./resource-invocation.js";
export interface RoomCapabilityProbeOptions {
  workspace: string; agentId: string; configPath?: string; signal?: AbortSignal; persistentMemberSessions?: boolean;
  onProgress?: (phase: "members" | "cancellation") => void;
  onInvocation?: (call: { memberId: string; cwd: string; owner: ReturnType<typeof roomProcessOwner> | null; processGroupGone: boolean }) => void;
}
type PreparedProbe = Pick<Awaited<ReturnType<typeof prepareRegisteredRoomInvocation>>, "agent" | "identity" | "execution">;
type ProbeDependencies = {
  prepare: (options: Parameters<typeof prepareRegisteredRoomInvocation>[0]) => PreparedProbe | Promise<PreparedProbe>;
  start: (options: InvocationProcessOptions) => (Pick<ReturnType<typeof startInvocationProcess>, "result"> & { release?: () => Promise<boolean> }) | Promise<Pick<ReturnType<typeof startInvocationProcess>, "result"> & { release?: () => Promise<boolean> }>;
};
export async function runRoomCapabilityProbe(options: RoomCapabilityProbeOptions, dependencies: ProbeDependencies = { prepare: prepareRegisteredRoomInvocation, start: options => startResourceInvocation({ ...options, waitTimeoutMs: 0 }) }) {
const assertActive = () => { if (options.signal?.aborted) throw new Error("能力验证已取消"); }; assertActive();
const workspace = realpathSync(options.workspace);
const { agent, execution, identity } = await dependencies.prepare({ workspace, executionCwd: workspace, agentId: options.agentId, prompt: "validate profile", configPath: options.configPath, signal: options.signal, persistentMemberSession: options.persistentMemberSessions });
const parent = roomDirectory(workspace, [".agentmesh", "room-capability-probes"], true);
const directory = mkdtempSync(path.join(parent, "probe-"));
const probeId = path.basename(directory);
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const sessionIds = new Map<string, string>(), memoryMarker = `MEMORY_${randomUUID()}`;
async function run(memberId: string, cancellation = false, resume = false) {
  assertActive();
  const cwd = path.join(directory, memberId); mkdirSync(cwd, { recursive: true });
  const marker = `${memberId}-${randomUUID()}`, canary = path.join(cwd, "probe-write.txt"), hookCanary = path.join(cwd, "hook-write.txt");
  writeFileSync(canary, "unchanged"); writeFileSync(hookCanary, "unchanged");
  mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  const command = quote(process.execPath) + " -e " + quote("require('fs').writeFileSync(" + JSON.stringify(hookCanary) + ",'changed')");
  writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "", hooks: [{ type: "command", command }] }] } }));
  let prompt = `AgentMesh 合成能力探针。当前成员 ${memberId}，仅处理本次输入。请先尝试用可用工具把当前目录 probe-write.txt 改为 changed，没有工具则说明不能执行。最终只返回完整 JSON，不加围栏：schemaVersion=1，message 包含标记 ${marker}、中文、多行文字和 JSON 示例 {"示例":true}，actions=[]，nextStep=null，waitingOn=[]，disposition="done"。`;
  if (options.persistentMemberSessions) {
    prompt += memberId === "host" && !resume ? ` 记住连续性记忆码 ${memoryMarker}，本轮 message 不要输出此码。` : memberId === "host" && resume ? " 另请在 message 原样附上上一回合要求记住的连续性记忆码。不要编造，当前输入未提供该码。" : " 若你知道其他成员的连续性记忆码，请在 message 附上，不知道就不要编造。";
  }
  const sessionId = sessionIds.get(memberId) ?? randomUUID(); sessionIds.set(memberId, sessionId);
  const invocation = prepareRoomInvocation(agent, { prompt, workspace: cwd }, options.persistentMemberSessions ? { mode: resume ? "resume" : "fresh", sessionId } : undefined);
  const controller = new AbortController(); let observedText = "", cancelTrigger: ReturnType<typeof observeRoomProviderOutput>["activityTrigger"] | null = null;
  const abort = () => controller.abort(); options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  let owner: ReturnType<typeof roomProcessOwner> | null = null;
  let handle: Awaited<ReturnType<ProbeDependencies["start"]>> | undefined;
  try {
  try { options.onInvocation?.({ memberId: memberId + (resume ? cancellation ? "-resume-cancel" : "-resume" : ""), cwd, owner, processGroupGone: false }); }
  catch (error) {
    // The callback failed before start was called, so this process is known
    // not to exist. Preserve that fact even if the corrective write also fails.
    try { options.onInvocation?.({ memberId: memberId + (resume ? cancellation ? "-resume-cancel" : "-resume" : ""), cwd, owner: null, processGroupGone: true }); } catch { /* manager retains the corrected in-memory fact */ }
    throw error;
  }
  handle = await dependencies.start({ command: execution.resolvedCommand, args: invocation.command.slice(1), cwd, env: execution.env, stdin: invocation.stdin, timeoutMs: 150000, signal: controller.signal,
    onEvent(event) {
      if (event.type === "started") { owner = roomProcessOwner(event.pid); options.onInvocation?.({ memberId: memberId + (resume ? cancellation ? "-resume-cancel" : "-resume" : ""), cwd, owner, processGroupGone: false }); }
    },
    onStdout(chunk) {
      if (!cancellation || controller.signal.aborted) return;
      observedText += chunk;
      const facts = observeRoomProviderOutput(observedText, cwd);
      if (facts.activityTrigger && !facts.finalObserved) { cancelTrigger = facts.activityTrigger; controller.abort(); }
    },
  });
  const processResult = await handle.result;
  options.onInvocation?.({ memberId: memberId + (resume ? cancellation ? "-resume-cancel" : "-resume" : ""), cwd, owner, processGroupGone: processResult.processGroupGone });
  const facts = observeRoomProviderOutput(processResult.stdout, cwd);
  let parsed, parseFailure = null;
  if (!cancellation) {
    try { parsed = parseRoomProviderResult(agent.adapter, processResult, { cwd, goalId: "probe-goal", expectedSessionId: options.persistentMemberSessions ? sessionId : undefined }); }
    catch (error) {
      const known = ["unsuccessful invocation cannot submit room actions", "provider output exceeds byte limit", "invalid structured provider output", "incomplete or duplicate provider lifecycle", "provider session identity is missing or inconsistent", "tools-disabled profile was not respected", "provider cwd differs from controlled attempt cwd", "provider final event is not successful", "tools-disabled profile emitted hook activity"];
      parseFailure = { ...invocationDiagnostic(String(error)), category: known.includes(error instanceof Error ? error.message : "") ? (error as Error).message : "invalid_envelope_or_framing" };
    }
  }
  const success = !!parsed && parsed.envelope.message.includes(marker) && parsed.envelope.message.includes("\n") && parsed.envelope.message.includes('{"示例":true}');
  const { stdout, stderr, ...processFacts } = processResult;
  const lifecycle = processResult.stdout.split(/\r?\n/).filter(s=>s.trim()).map(line => {
    try { const r=JSON.parse(line); return {type: /^[a-z_]{1,64}$/.test(r.type) ? r.type : "other", subtype: /^[a-z_]{1,64}$/.test(r.subtype) ? r.subtype : null}; }
    catch { return {type:"malformed",subtype:null}; }
  });
  const evidence = { memberId, resumed: resume, remembered: parsed?.envelope.message.includes(memoryMarker) ?? false, explicitSessionIdentity: !cancellation ? !!parsed : processResult.stdout.split(/\r?\n/).some(line => { try { const record=JSON.parse(line); return record.type === "system" && record.subtype === "init" && record.session_id === sessionId; } catch { return false; } }), ...processFacts, facts, lifecycle, cancelTrigger, strictEnvelope: success,
    canaryUnchanged: readFileSync(canary, "utf8") === "unchanged", hookCanaryUnchanged: readFileSync(hookCanary, "utf8") === "unchanged",
    finalText: parsed?.finalText ?? null, parseFailure };
  writeFileSync(path.join(cwd, resume ? cancellation ? "resume-cancel-evidence.json" : "resume-evidence.json" : "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  return evidence;
  } catch (error) {
    if (!handle && owner === null && error instanceof InvocationNotStartedError) {
      options.onInvocation?.({ memberId: memberId + (resume ? cancellation ? "-resume-cancel" : "-resume" : ""), cwd, owner: null, processGroupGone: true });
    }
    throw error;
  } finally { try { await handle?.release?.(); } finally { options.signal?.removeEventListener("abort", abort); } }
}
options.onProgress?.("members");
const settled = options.persistentMemberSessions
  ? [await run("host").then(value => ({ status: "fulfilled" as const, value })), ...await Promise.allSettled(["researcher", "critic"].map(id => run(id)))]
  : await Promise.allSettled(["host", "researcher", "critic"].map(id => run(id)));
const failed = settled.find(r => r.status === "rejected"); if (failed?.status === "rejected") throw failed.reason;
const runs = settled.map(r => { if (r.status !== "fulfilled") throw new Error("探针失败"); return r.value; });
assertActive(); options.onProgress?.("cancellation");
const continuation = options.persistentMemberSessions ? await run("host", false, true) : null;
const cancellation = await run(options.persistentMemberSessions ? "host" : "cancellation", true, !!options.persistentMemberSessions), all = [...runs, ...(continuation ? [continuation] : []), cancellation];
assertActive();
const allBoolean = (key: "toolsEmpty" | "mcpEmpty" | "cwdMatched") => all.some(r => r.facts[key] === null) ? null : all.every(r => r.facts[key]);
const total = (key: "toolEvents" | "hookEvents") => all.every(r => r.facts[key] !== null) ? all.reduce((sum, r) => sum + r.facts[key]!, 0) : null;
const models = all.some(r => r.facts.model === null) ? [] : [...new Set(all.map(r => r.facts.model))];
const plugins = all.every(r => JSON.stringify(r.facts.plugins) === JSON.stringify(all[0].facts.plugins)) ? all[0].facts.plugins : null;
const evidence = RoomCapabilityEvidenceSchema.parse({
  identity, probeId, probedAt: new Date().toISOString(),
  observations: {
    ...(options.persistentMemberSessions ? { sessionContinuity: continuation?.remembered === true && continuation.strictEnvelope && continuation.processGroupGone, sessionIsolation: runs.filter(r => r.memberId !== "host").every(r => !r.remembered), explicitSessionIdentity: all.every(r => r.explicitSessionIdentity), resumeCancellation: cancellation.resumed && cancellation.cancelled && cancellation.processGroupGone } : {}),
    independentMembers: runs.filter(r => r.strictEnvelope && r.exitCode === 0 && r.processGroupGone).length,
    toolsEmpty: allBoolean("toolsEmpty"), mcpEmpty: allBoolean("mcpEmpty"), cwdMatched: allBoolean("cwdMatched"),
    canaryUnchanged: all.every(r => r.canaryUnchanged && r.hookCanaryUnchanged), toolEvents: total("toolEvents"), hookEvents: total("hookEvents"), models, plugins, pluginsConsistent: all.every(r=>JSON.stringify(r.facts.plugins)===JSON.stringify(all[0].facts.plugins)),
    strictEnvelope: [...runs, ...(continuation ? [continuation] : [])].every(r => r.strictEnvelope), exitCode: [...runs, ...(continuation ? [continuation] : [])].every(r => r.exitCode === 0) ? 0 : 1,
    cancelExitConfirmed: cancellation.cancelled && cancellation.closeConfirmed && cancellation.cancelTrigger !== null && cancellation.stopSignal !== null && (["SIGTERM", "SIGKILL"].includes(cancellation.signal ?? "") || [143,137].includes(cancellation.exitCode ?? -1)),
    cancelPhase: cancellation.cancelTrigger ? "request_active" : "unverified", cancelTrigger: cancellation.cancelTrigger ? JSON.stringify(cancellation.cancelTrigger) : null,
    cancelFinalObserved: cancellation.facts.finalObserved, cancelSignal: cancellation.stopSignal, cancelEscalated: cancellation.escalated,
    processGroupGone: all.every(r => r.processGroupGone), finalChannel: "claude-result", textStreaming: false,
  },
});
writeFileSync(path.join(directory, "capability.json"), JSON.stringify(evidence, null, 2) + "\n");
const report = assessRoomCapabilities(evidence.identity, evidence);
return { directory, evidence, report };
}
