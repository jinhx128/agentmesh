import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeAgents, resolveAgent } from "../adapters.js";
import { loadConfigWithSources } from "../config.js";
import { resolveProviderTool } from "../adapters/provider-tools.js";
import { prepareRestrictedInvocation, restrictedConfigFingerprint } from "../adapters/restricted-profile.js";
import { readRestrictedProviderFinal, RESTRICTED_PROFILE_VERSION, type RestrictedIdentity } from "../adapters/restricted-capabilities.js";
import { roomProcessEnv } from "../adapters/room-capabilities.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { storageDirectory, writeStorageFile } from "../fs/transactions.js";
import { captureExecutionBoundary } from "./execution-boundary.js";
import { findRestrictedCapabilityEvidence } from "./restricted-probe.js";
import { startResourceInvocation } from "./resource-invocation.js";
import { InvocationResourcePermits } from "./resource-permits.js";
import { WorkspaceCheckpointService, type WorkspaceCheckpoint } from "./workspace-checkpoint.js";

export interface RestrictedExecutionOptions {
  workspace: string; target: string; agentId: string; settingsPath: string; configPath?: string;
  prompt: string; timeoutMs: number; signal?: AbortSignal; permits?: InvocationResourcePermits;
  authorityPaths?: string[];
}
/** Host preparation is not model authorization. A start requires a separate,
 * single-use host authorization callback and a fresh runtime certificate. */
export async function prepareRestrictedExecution(options: RestrictedExecutionOptions) {
  options.signal?.throwIfAborted();
  const workspace = realpathSync(options.workspace), target = realpathSync(options.target);
  const loaded = loadConfigWithSources(options.configPath, workspace), agent = resolveAgent(normalizeAgents(loaded.config), options.agentId);
  if (agent.disabled) throw new Error("restricted execution agent is disabled");
  const profile = prepareRestrictedInvocation(agent, { settingsPath: options.settingsPath, workspace: target, prompt: options.prompt });
  const tool = resolveProviderTool(agent, { workspace }); if (!tool.path) throw new Error("restricted executable missing");
  const executable = realpathSync(tool.path), permits = options.permits ?? new InvocationResourcePermits();
  const authority = storageDirectory(workspace, [".agentmesh"], true);
  const configFiles = loaded.layers.map(layer => layer.path);
  const runtimeRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const boundary = captureExecutionBoundary({ target: options.target, authorityPaths: [authority, permits.directory, profile.settings.path, executable, process.execPath, runtimeRoot, ...configFiles, ...(options.authorityPaths ?? [])] });
  const stamp = (file: string) => { const s = lstatSync(file, { bigint: true }); return [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].map(String).join(":"); };
  const fileStamps = [executable, ...configFiles].map(file => ({ file, stamp: stamp(file) }));
  const assertAuthorityCurrent = () => {
    boundary.assertCurrent(); profile.assertSettingsCurrent();
    if (readdirSync(target).some(name => name.toLowerCase() === ".agentmesh")) throw new Error("execution target contains reserved runtime metadata excluded by checkpoints");
    for (const bound of fileStamps) if (stamp(bound.file) !== bound.stamp) throw new Error("execution authority or executable changed during preparation");
    // Detect newly introduced/removed configuration layers as well as edits.
    const current = loadConfigWithSources(options.configPath, workspace);
    if (JSON.stringify(current.layers) !== JSON.stringify(loaded.layers) || JSON.stringify(current.config) !== JSON.stringify(loaded.config)) throw new Error("execution authority configuration changed during preparation");
  };
  assertAuthorityCurrent();
  const execution = { resolvedCommand: executable, env: roomProcessEnv(buildAgentProcessEnv(profile.prepared.env, { adapterId: agent.adapter })) };
  const versionCall = await startResourceInvocation({ command: executable, args: ["--version"], cwd: target, env: execution.env, timeoutMs: 10000, signal: options.signal, permits, beforeSpawn: assertAuthorityCurrent });
  let version: string;
  try { const r = await versionCall.result; if (r.exitCode !== 0 || !r.closeConfirmed || !r.processGroupGone || r.diagnostics.error || !r.stdout.trim()) throw new Error("restricted executable version verification failed"); version = r.stdout.trim(); }
  finally { await versionCall.release(); }
  assertAuthorityCurrent();
  const identity: RestrictedIdentity = { adapter: "claude-code-cli", cliVersion: version, platform: process.platform as RestrictedIdentity["platform"], profileVersion: RESTRICTED_PROFILE_VERSION, settingsHash: profile.settings.hash, configHash: restrictedConfigFingerprint(agent, execution, profile.settings) };
  return { workspace, target, identity, execution, profile, boundary, permits, assertAuthorityCurrent };
}

/** Internal execution building block; Room caller must consume its precise
 * goal/member/path grant in authorize. No caller-supplied certificate accepted. */
export async function startRestrictedExecution(options: RestrictedExecutionOptions & { authorize: () => Promise<void>; assertAuthorized?: () => void }) {
  if (typeof options.authorize !== "function" || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error("explicit host authorization and bounded timeout are required");
  const prepared = await prepareRestrictedExecution(options), certificate = findRestrictedCapabilityEvidence(prepared.workspace, prepared.identity);
  const checkpoints = new WorkspaceCheckpointService(prepared.target, { permits: prepared.permits, storageWorkspace: prepared.workspace });
  const id = randomUUID(), directory = storageDirectory(prepared.workspace, [".agentmesh", "restricted-executions", id], true);
  const controller = new AbortController(), signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const captured: { before: WorkspaceCheckpoint | null } = { before: null };
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const call = await startResourceInvocation({ command: prepared.execution.resolvedCommand, args: prepared.profile.prepared.command.slice(1), cwd: prepared.target, env: prepared.execution.env, stdin: prepared.profile.prepared.stdin, timeoutMs: options.timeoutMs, signal, permits: prepared.permits,
    beforePrepare: async permit => {
      prepared.assertAuthorityCurrent();
      findRestrictedCapabilityEvidence(prepared.workspace, prepared.identity);
      captured.before = checkpoints.captureHeld(permit);
      await options.authorize(); signal.throwIfAborted();
      writeStorageFile(path.join(directory, "intent.json"), JSON.stringify({ schemaVersion: 1, id, target: prepared.target, identity: prepared.identity, probeId: certificate.probeId, promptHash: hash(options.prompt), beforeCheckpointId: captured.before.id, createdAt: new Date().toISOString() }));
    },
    beforeSpawn: () => { prepared.assertAuthorityCurrent(); findRestrictedCapabilityEvidence(prepared.workspace, prepared.identity); options.assertAuthorized?.(); },
  });
  const result = (async () => {
    const process = await call.result;
    let finalText: string | null = null, afterCheckpoint: WorkspaceCheckpoint | null = null;
    let toolCalls: ReturnType<typeof readRestrictedProviderFinal>["toolCalls"] = [];
    let status: "succeeded" | "interrupted" = "interrupted", failureHash: string | null = null;
    try {
      if (!process.spawned || !process.closeConfirmed || !process.processGroupGone || process.diagnostics.error || process.observerFailed) throw new Error("unconfirmed restricted lifecycle");
      prepared.assertAuthorityCurrent();
      const final = readRestrictedProviderFinal(process, { cwd: prepared.target, expectedModel: certificate.observations.models[0], expectedPlugins: certificate.observations.plugins });
      for (const call of final.toolCalls.filter(c => !c.isError)) {
        const relative = path.relative(prepared.target, call.path);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("successful tool access outside authorized directory");
      }
      toolCalls = final.toolCalls; finalText = final.finalText;
      afterCheckpoint = checkpoints.captureHeld(call.permit);
      status = "succeeded";
    } catch (error) { failureHash = hash(String(error)); }
    const safe = { schemaVersion: 1, id, status, beforeCheckpointId: captured.before?.id ?? null, afterCheckpointId: afterCheckpoint?.id ?? null, finalHash: finalText === null ? null : hash(finalText), toolCalls, failureHash,
      lifecycle: { pid: process.pid, spawned: process.spawned, startedAt: process.startedAt, exitCode: process.exitCode, cancelled: process.cancelled, timedOut: process.timedOut, closeConfirmed: process.closeConfirmed, processGroupGone: process.processGroupGone, diagnostics: process.diagnostics } };
    writeStorageFile(path.join(directory, "result.json"), JSON.stringify(safe));
    return { ...safe, finalText, beforeCheckpoint: captured.before, afterCheckpoint };
  })().finally(async () => { await call.release(); });
  return { id, directory, started: call.pid !== null, stop: () => controller.abort(), result };
}
