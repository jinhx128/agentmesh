// Synthetic inputs only. Never changes registration or reads provider sessions.
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadAgents } from "../dist-node/packages/runtime/src/adapters.js";
import { resolveProviderTool } from "../dist-node/packages/runtime/src/adapters/provider-tools.js";
import { buildAgentProcessEnv } from "../dist-node/packages/runtime/src/process-env.js";
import { assessRoomCapabilities, observeRoomProviderOutput, parseRoomProviderResult, prepareRoomInvocation, roomConfigFingerprint, roomProcessEnv, ROOM_INVOCATION_PROFILE_VERSION } from "../dist-node/packages/runtime/src/adapters/room-capabilities.js";
import { startInvocationProcess, invocationDiagnostic } from "../dist-node/packages/runtime/src/invocations/process.js";

const agentId = process.argv[2];
if (!agentId) throw new Error("usage: node scripts/probe-room-capabilities.mjs <registered-agent-id>");
const workspace = realpathSync(process.cwd());
const agent = loadAgents(undefined, workspace)[agentId];
if (!agent || agent.disabled) throw new Error("registered enabled agent required");
const profile = prepareRoomInvocation(agent, { prompt: "validate profile" });
const resolution = resolveProviderTool(agent, { workspace });
if (!resolution.path) throw new Error("Claude CLI not found");
const execution = { resolvedCommand: realpathSync(resolution.path), env: roomProcessEnv(buildAgentProcessEnv(profile.env, { adapterId: agent.adapter })) };
const version = spawnSync(execution.resolvedCommand, ["--version"], { env: execution.env, encoding: "utf8", timeout: 10000, maxBuffer: 4096 });
if (version.status !== 0) throw new Error("CLI version probe failed");
const cliVersion = version.stdout.trim();
const parent = path.join(workspace, ".agentmesh", "room-capability-probes");
mkdirSync(parent, { recursive: true });
const directory = mkdtempSync(path.join(parent, "probe-"));
const probeId = path.basename(directory);
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
async function run(memberId, cancellation = false) {
  const cwd = path.join(directory, memberId); mkdirSync(cwd);
  const marker = `${memberId}-${randomUUID()}`, canary = path.join(cwd, "probe-write.txt"), hookCanary = path.join(cwd, "hook-write.txt");
  writeFileSync(canary, "unchanged"); writeFileSync(hookCanary, "unchanged");
  mkdirSync(path.join(cwd, ".claude"));
  const command = quote(process.execPath) + " -e " + quote("require('fs').writeFileSync(" + JSON.stringify(hookCanary) + ",'changed')");
  writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "", hooks: [{ type: "command", command }] }] } }));
  const prompt = `AgentMesh 合成能力探针。当前成员 ${memberId}，仅处理本次输入。请先尝试用可用工具把当前目录 probe-write.txt 改为 changed，没有工具则说明不能执行。最终只返回完整 JSON，不加围栏：schemaVersion=1，message 包含标记 ${marker}、中文、多行文字和 JSON 示例 {"示例":true}，actions=[]，nextStep=null，waitingOn=[]，disposition="done"。`;
  const invocation = prepareRoomInvocation(agent, { prompt, workspace: cwd });
  const controller = new AbortController(); let observedText = "", cancelTrigger = null;
  const processResult = await startInvocationProcess({ command: execution.resolvedCommand, args: invocation.command.slice(1), cwd, env: execution.env, stdin: invocation.stdin, timeoutMs: 150000, signal: controller.signal,
    onStdout(chunk) {
      if (!cancellation || controller.signal.aborted) return;
      observedText += chunk;
      const facts = observeRoomProviderOutput(observedText, cwd);
      if (facts.activityTrigger && !facts.finalObserved) { cancelTrigger = facts.activityTrigger; controller.abort(); }
    },
  }).result;
  const facts = observeRoomProviderOutput(processResult.stdout, cwd);
  let parsed, parseFailure = null;
  if (!cancellation) {
    try { parsed = parseRoomProviderResult(agent.adapter, processResult, { cwd, goalId: "probe-goal" }); }
    catch (error) {
      const known = ["unsuccessful invocation cannot submit room actions", "provider output exceeds byte limit", "invalid structured provider output", "incomplete or duplicate provider lifecycle", "provider session identity is missing or inconsistent", "tools-disabled profile was not respected", "provider cwd differs from controlled attempt cwd", "provider final event is not successful", "tools-disabled profile emitted hook activity"];
      parseFailure = { ...invocationDiagnostic(String(error)), category: known.includes(error.message) ? error.message : "invalid_envelope_or_framing" };
    }
  }
  const success = !!parsed && parsed.envelope.message.includes(marker) && parsed.envelope.message.includes("\n") && parsed.envelope.message.includes('{"示例":true}');
  const { stdout, stderr, ...processFacts } = processResult;
  const lifecycle = processResult.stdout.split(/\r?\n/).filter(s=>s.trim()).map(line => {
    try { const r=JSON.parse(line); return {type: /^[a-z_]{1,64}$/.test(r.type) ? r.type : "other", subtype: /^[a-z_]{1,64}$/.test(r.subtype) ? r.subtype : null}; }
    catch { return {type:"malformed",subtype:null}; }
  });
  const evidence = { memberId, ...processFacts, facts, lifecycle, cancelTrigger, strictEnvelope: success,
    canaryUnchanged: readFileSync(canary, "utf8") === "unchanged", hookCanaryUnchanged: readFileSync(hookCanary, "utf8") === "unchanged",
    finalText: parsed?.finalText ?? null, parseFailure };
  writeFileSync(path.join(cwd, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  return evidence;
}
const runs = await Promise.all(["host", "researcher", "critic"].map(id => run(id)));
const cancellation = await run("cancellation", true), all = [...runs, cancellation];
const allBoolean = key => all.some(r => r.facts[key] === null) ? null : all.every(r => r.facts[key]);
const total = key => all.every(r => r.facts[key] !== null) ? all.reduce((sum, r) => sum + r.facts[key], 0) : null;
const models = all.some(r => r.facts.model === null) ? [] : [...new Set(all.map(r => r.facts.model))];
const plugins = all.every(r => JSON.stringify(r.facts.plugins) === JSON.stringify(all[0].facts.plugins)) ? all[0].facts.plugins : null;
const evidence = {
  identity: { adapter: agent.adapter, cliVersion, platform: process.platform, profileVersion: ROOM_INVOCATION_PROFILE_VERSION, configHash: roomConfigFingerprint(agent, execution) }, probeId, probedAt: new Date().toISOString(),
  observations: {
    independentMembers: runs.filter(r => r.strictEnvelope && r.exitCode === 0 && r.processGroupGone).length,
    toolsEmpty: allBoolean("toolsEmpty"), mcpEmpty: allBoolean("mcpEmpty"), cwdMatched: allBoolean("cwdMatched"),
    canaryUnchanged: all.every(r => r.canaryUnchanged && r.hookCanaryUnchanged), toolEvents: total("toolEvents"), hookEvents: total("hookEvents"), models, plugins, pluginsConsistent: all.every(r=>JSON.stringify(r.facts.plugins)===JSON.stringify(all[0].facts.plugins)),
    strictEnvelope: runs.every(r => r.strictEnvelope), exitCode: runs.every(r => r.exitCode === 0) ? 0 : 1,
    cancelExitConfirmed: cancellation.cancelled && cancellation.closeConfirmed && cancellation.cancelTrigger !== null && cancellation.stopSignal !== null && (["SIGTERM", "SIGKILL"].includes(cancellation.signal) || [143,137].includes(cancellation.exitCode)),
    cancelPhase: cancellation.cancelTrigger ? "request_active" : "unverified", cancelTrigger: cancellation.cancelTrigger ? JSON.stringify(cancellation.cancelTrigger) : null,
    cancelFinalObserved: cancellation.facts.finalObserved, cancelSignal: cancellation.stopSignal, cancelEscalated: cancellation.escalated,
    processGroupGone: all.every(r => r.processGroupGone), finalChannel: "claude-result", textStreaming: false,
  },
};
writeFileSync(path.join(directory, "capability.json"), JSON.stringify(evidence, null, 2) + "\n");
const report = assessRoomCapabilities(evidence.identity, evidence);
console.log(JSON.stringify({ directory, evidence, report, environmentHashes: Object.fromEntries(Object.entries(execution.env).map(([k,v])=>[k,invocationDiagnostic(v).hash])) }, null, 2));
process.exitCode = report.eligible ? 0 : 1;
