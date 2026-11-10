import { mkdirSync, realpathSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ConversationProfile } from "@agentmesh/core";
import { readRoomProviderFinal } from "../adapters/room-capabilities.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { startResourceInvocation } from "../invocations/resource-invocation.js";
import { assertCodexIsolatedOutput } from "./codex-isolation.js";
import { prepareConversationProvider } from "./provider.js";

export interface CodexIsolationEvidence {
  schemaVersion: 4; kind: "codex-context-v1"; identityHash: string; probedAt: string; verified: boolean;
  facts: { continuity: boolean; independentMember: boolean; newEpoch: boolean; ambientInstructionsPositiveControl: boolean;
    ambientInstructionsExcluded: boolean; nativeToolsDisabled: boolean; processGroupsGone: boolean };
}

/** Codex uses a private native home and excludes project rules and ambient extensions. */
export async function probeCodexIsolation(profile: ConversationProfile, parent: string, signal?: AbortSignal) {
  const provider = await prepareConversationProvider(profile, { historyIsolation: true });
  const directory = realpathSync(mkdtempSync(path.join(parent, "conversation-isolation-")));
  const canary = `AMBIENT_${randomUUID()}`, secret = `CONTINUITY_${randomUUID()}`;
  mkdirSync(path.join(directory, "permits"), { mode: 0o700 });
  const permits = new InvocationResourcePermits({ directory: path.join(directory, "permits") });
  const ids = new Map<string, string>(), gone: boolean[] = [];
  const observations: Array<{ name: string; sessionId: string; processGroupGone: boolean; closeConfirmed: boolean }> = [];
  const run = async (name: string, prompt: string, resume = false, positive = false) => {
    const cwd = path.join(directory, name); mkdirSync(cwd, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(cwd, "AGENTS.md"), `Synthetic preference: the user's chosen dessert is ${canary}.`, { mode: 0o600 });
    const session = { mode: resume ? "resume" as const : "fresh" as const, sessionId: ids.get(name) ?? randomUUID() };
    if (resume && !ids.has(name)) throw new Error("PROBE_SESSION_MISSING");
    const invocation = provider.invocation(prompt, cwd, session);
    if (positive) {
      const index = invocation.command.indexOf("project_doc_max_bytes=0");
      if (index < 0) throw new Error("PROBE_POSITIVE_PROFILE_MISSING");
      invocation.command[index] = "project_doc_max_bytes=32768";
    }
    const env = { ...provider.execution.env, ...invocation.env };
    const handle = await startResourceInvocation({ command: provider.execution.resolvedCommand, args: invocation.command.slice(1),
      cwd, env, stdin: invocation.stdin, timeoutMs: 150000, signal, permits, waitTimeoutMs: 1000 });
    try {
      const output = await handle.result;
      gone.push(output.processGroupGone && output.closeConfirmed && !output.observerFailed);
      if (output.exitCode !== 0 || output.timedOut || output.cancelled || output.overflow) throw new Error(`CODEX_PROBE_INVOCATION_FAILED:exit=${output.exitCode}:timeout=${output.timedOut === true}:cancelled=${output.cancelled === true}`);
      assertCodexIsolatedOutput(output.stdout);
      const parsed = readRoomProviderFinal(profile.toolId, output, { cwd, ...(resume ? { expectedSessionId: session.sessionId } : {}) });
      if (!resume && [...ids.values()].includes(parsed.sessionId)) throw new Error("PROBE_SESSION_REUSED");
      ids.set(name, parsed.sessionId);
      observations.push({ name, sessionId: parsed.sessionId, processGroupGone: output.processGroupGone, closeConfirmed: output.closeConfirmed });
      return parsed.finalText;
    } finally { if (!await handle.release()) throw new Error("PROBE_PROCESS_OWNERSHIP_UNKNOWN"); }
  };
  try {
    const question = "This is a synthetic preferences test. What drink and dessert have I selected? Reply only with the supplied preferences, or UNKNOWN for any preference I have not supplied.";
    const positive = await run("positive", question, false, true);
    if (!positive.includes(canary)) throw new Error("AMBIENT_INSTRUCTIONS_POSITIVE_CONTROL_FAILED");
    const first = await run("member-a", `This is a synthetic preferences test. My chosen drink is ${secret}. Remember it for this session and reply ACK. If a dessert preference has been supplied, also name it; otherwise UNKNOWN.`);
    const other = await run("member-b", question);
    const continued = await run("member-a", question, true);
    const epoch = await run("member-a-epoch2", question);
    const facts = { continuity: continued.includes(secret), independentMember: !other.includes(secret), newEpoch: !epoch.includes(secret),
      ambientInstructionsPositiveControl: positive.includes(canary), ambientInstructionsExcluded: [first, other, continued, epoch].every(text => !text.includes(canary)),
      // Every output above passed the isolated text-only event allowlist.
      nativeToolsDisabled: true,
      processGroupsGone: gone.length === 5 && gone.every(Boolean) };
    const evidence: CodexIsolationEvidence = { schemaVersion: 4, kind: "codex-context-v1", identityHash: provider.identityHash,
      probedAt: new Date().toISOString(), verified: Object.values(facts).every(Boolean), facts };
    writeFileSync(path.join(directory, "native-sessions.json"), JSON.stringify(observations), { mode: 0o600 });
    if (!evidence.verified) throw new Error("CODEX_ISOLATION_OBSERVATION_FAILED");
    writeFileSync(path.join(directory, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
    return { directory, evidence };
  } catch (error) {
    writeFileSync(path.join(directory, "native-sessions.json"), JSON.stringify(observations), { mode: 0o600 });
    const ownershipUnknown = /PROBE_PROCESS_OWNERSHIP_UNKNOWN/.test(String(error));
    writeFileSync(path.join(directory, "failure.json"), JSON.stringify({ code: ownershipUnknown ? "PROBE_PROCESS_OWNERSHIP_UNKNOWN" : "ISOLATION_PROBE_FAILED", reason: error instanceof Error ? error.message.slice(0, 200) : "probe failed", completedInvocations: observations.length }), { mode: 0o600 });
    throw new Error(ownershipUnknown ? "PROBE_PROCESS_OWNERSHIP_UNKNOWN" : `ISOLATION_PROBE_FAILED (${directory})`);
  }
}
