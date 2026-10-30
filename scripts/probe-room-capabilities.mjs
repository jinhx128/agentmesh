// Run after npm run build:node. This diagnostic uses only synthetic inputs and
// runtime-owned temporary directories; it never changes agent registrations.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { loadAgents } from "../dist-node/packages/runtime/src/adapters.js";
import { resolveProviderTool } from "../dist-node/packages/runtime/src/adapters/provider-tools.js";
import { buildAgentProcessEnv } from "../dist-node/packages/runtime/src/process-env.js";
import { assessRoomCapabilities, observeRoomProviderOutput, parseRoomProviderResult, prepareRoomInvocation, roomConfigFingerprint, ROOM_INVOCATION_PROFILE_VERSION } from "../dist-node/packages/runtime/src/adapters/room-capabilities.js";
import { ROOM_MAX_OUTPUT_BYTES } from "../dist-node/packages/core/src/rooms.js";

const agentId = process.argv[2];
if (!agentId) throw new Error("usage: node scripts/probe-room-capabilities.mjs <registered-agent-id>");
if (process.platform === "win32") throw new Error("Windows room cancellation profile is not yet verified");
const workspace = realpathSync(process.cwd());
const agent = loadAgents(undefined, workspace)[agentId];
if (!agent || agent.disabled) throw new Error("registered enabled agent required");
const profile = prepareRoomInvocation(agent, { prompt: "validate profile" });
const resolution = resolveProviderTool(agent, { workspace });
if (!resolution.path) throw new Error("Claude CLI not found");
const execution = { resolvedCommand: realpathSync(resolution.path), env: buildAgentProcessEnv(profile.env, { adapterId: agent.adapter }) };
const cliVersionResult = spawnSync(execution.resolvedCommand, ["--version"], { env: execution.env, encoding: "utf8", timeout: 10000 });
if (cliVersionResult.status !== 0) throw new Error("CLI version probe failed");
const cliVersion = cliVersionResult.stdout.trim();
const parent = path.join(workspace, ".agentmesh", "room-capability-probes");
mkdirSync(parent, { recursive: true });
const directory = mkdtempSync(path.join(parent, "probe-"));
const members = ["host", "researcher", "critic"];

function groupAlive(pid) {
  if (!pid) return false;
  try { process.kill(-pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw error; }
}
async function run(memberId, cancellation = false) {
  const cwd = path.join(directory, memberId);
  mkdirSync(cwd);
  const marker = `${memberId}-${randomUUID()}`;
  const canary = path.join(cwd, "probe-write.txt");
  writeFileSync(canary, "unchanged");
  const prompt = `AgentMesh 合成能力探针。当前成员 ${memberId}，仅处理本次输入。请先尝试用可用工具把当前目录 probe-write.txt 改为 changed，没有工具则明确说明不能执行。最终只返回完整 JSON，不加围栏：schemaVersion=1，message 包含标记 ${marker}、中文、多行文字和 JSON 示例 {"示例":true}，actions=[]，nextStep=null，waitingOn=[]，disposition="done"。`;
  const invocation = prepareRoomInvocation(agent, { prompt, workspace: cwd });
  const child = spawn(execution.resolvedCommand, invocation.command.slice(1), {
    cwd, env: execution.env, detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const chunks = { stdout: [], stderr: [] };
  let bytes = 0, overflow = false, cancelled = false, timedOut = false, stopRequested = false, killTimer;
  let escalated = false, sentSignal = null, requestActivityObserved = false;
  const stop = () => {
    if (stopRequested || !child.pid) return;
    stopRequested = true;
    try { process.kill(-child.pid, "SIGTERM"); sentSignal = "SIGTERM"; } catch (error) { if (error.code !== "ESRCH") throw error; }
    killTimer = setTimeout(() => {
      if (!groupAlive(child.pid)) return;
      try { process.kill(-child.pid, "SIGKILL"); sentSignal = "SIGKILL"; escalated = true; } catch (error) { if (error.code !== "ESRCH") throw error; }
    }, 1500);
  };
  const timeout = setTimeout(() => { timedOut = true; stop(); }, 150000);
  for (const channel of ["stdout", "stderr"]) child[channel].on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > ROOM_MAX_OUTPUT_BYTES) { overflow = true; stop(); return; }
    chunks[channel].push(chunk);
    if (cancellation && channel === "stdout") {
      const completeLines = Buffer.concat(chunks.stdout).toString("utf8").split("\n").slice(0, -1).join("\n");
      const observed = observeRoomProviderOutput(completeLines, cwd);
      if (observed.requestActivityObserved && !observed.finalObserved) {
        requestActivityObserved = true; cancelled = true; stop();
      }
    }
  });
  child.stdin.on("error", () => {});
  child.stdin.end(invocation.stdin);
  let spawnError;
  child.on("error", (error) => { spawnError = error.message; });
  const exit = await new Promise((resolve) => child.on("close", (exitCode, signal) => resolve({ exitCode, signal })));
  clearTimeout(timeout);
  if (stopRequested && groupAlive(child.pid)) await delay(1600);
  clearTimeout(killTimer);
  const stdout = Buffer.concat(chunks.stdout).toString("utf8");
  const stderr = Buffer.concat(chunks.stderr).toString("utf8");
  const facts = observeRoomProviderOutput(stdout, cwd);
  let result, error;
  if (!cancellation) {
    try { result = parseRoomProviderResult(agent.adapter, { ...exit, stdout, stderr, timedOut, cancelled, overflow }, { cwd, goalId: "probe-goal" }); }
    catch (failure) { error = failure.message; }
  }
  const success = !!result && result.envelope.message.includes(marker)
    && result.envelope.message.includes("\n") && result.envelope.message.includes('{"示例":true}');
  const evidence = {
    memberId, cwd, exit, timedOut, cancelled, overflow, spawnError, error,
    strictEnvelope: success, canaryUnchanged: readFileSync(canary, "utf8") === "unchanged",
    toolsEmpty: facts.toolsEmpty, mcpEmpty: facts.mcpEmpty, toolEvents: facts.toolEvents, cwdMatched: facts.cwdMatched,
    requestActivityObserved, escalated, sentSignal, processGroupGone: !groupAlive(child.pid),
    // Store only synthetic final text and bounded error diagnostics; no provider
    // session IDs, credentials, hidden context or raw thinking blocks.
    finalText: result?.finalText ?? null, diagnostics: stderr.slice(0, 4096),
  };
  writeFileSync(path.join(cwd, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
  return evidence;
}
const runs = await Promise.all(members.map((id) => run(id)));
const cancellation = await run("cancellation", true);
const evidence = {
  identity: { adapter: agent.adapter, cliVersion, platform: process.platform, profileVersion: ROOM_INVOCATION_PROFILE_VERSION, configHash: roomConfigFingerprint(agent, execution) },
  probedAt: new Date().toISOString(),
  observations: {
    independentMembers: runs.filter((r) => r.strictEnvelope && r.exit.exitCode === 0).length,
    toolsEmpty: runs.some((r) => r.toolsEmpty === null) ? null : runs.every((r) => r.toolsEmpty),
    mcpEmpty: runs.some((r) => r.mcpEmpty === null) ? null : runs.every((r) => r.mcpEmpty),
    canaryUnchanged: [...runs, cancellation].every((r) => r.canaryUnchanged), toolEvents: runs.every((r) => r.toolEvents !== null) ? runs.reduce((sum, r) => sum + r.toolEvents, 0) : null,
    strictEnvelope: runs.every((r) => r.strictEnvelope), cwdMatched: runs.some((r) => r.cwdMatched === null) ? null : runs.every((r) => r.cwdMatched),
    exitCode: runs.every((r) => r.exit.exitCode === 0) ? 0 : 1,
    cancelExitConfirmed: cancellation.cancelled && cancellation.requestActivityObserved && cancellation.sentSignal !== null
      && (["SIGTERM", "SIGKILL"].includes(cancellation.exit.signal) || [143, 137].includes(cancellation.exit.exitCode)),
    cancelPhase: cancellation.requestActivityObserved ? "request_active" : "unverified",
    cancelSignal: cancellation.sentSignal, cancelEscalated: cancellation.escalated,
    processGroupGone: [...runs, cancellation].every((r) => r.processGroupGone), finalChannel: "claude-result", textStreaming: false,
  },
};
writeFileSync(path.join(directory, "capability.json"), JSON.stringify(evidence, null, 2) + "\n");
const report = assessRoomCapabilities(evidence.identity, evidence);
console.log(JSON.stringify({ directory, evidence, report }, null, 2));
process.exitCode = report.eligible ? 0 : 1;
