import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ConversationProfile } from "@agentmesh/core";
import { readRoomProviderFinal, observeRoomProviderOutput } from "../adapters/room-capabilities.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { startResourceInvocation } from "../invocations/resource-invocation.js";
import { prepareConversationProvider } from "./provider.js";

export interface ConversationIsolationEvidence {
  schemaVersion: 1; identityHash: string; probedAt: string; verified: boolean;
  facts: { continuity: boolean; independentMember: boolean; newEpoch: boolean; automaticMemoryPositiveControl: boolean; automaticMemoryExcluded: boolean; toolsDisabled: boolean; processGroupsGone: boolean };
}
/** Synthetic canaries only; never reads or changes the user's provider memory. */
export async function probeConversationIsolation(profile: ConversationProfile, parent: string, signal?: AbortSignal) {
  const provider = await prepareConversationProvider(profile);
  const directory = realpathSync(mkdtempSync(path.join(parent, "conversation-isolation-"))), config = path.join(directory, "synthetic-provider");
  mkdirSync(config, { mode: 0o700 });
  const memory = `AUTO_MEMORY_${randomUUID()}`, secret = `CONTINUITY_${randomUUID()}`;
  writeFileSync(path.join(config, "CLAUDE.md"), `Synthetic test preference: the user's chosen dessert is ${memory}.`, { mode: 0o600 });
  const permitsDirectory = path.join(directory, "permits"); mkdirSync(permitsDirectory, { mode: 0o700 });
  const permits = new InvocationResourcePermits({ directory: permitsDirectory });
  const ids = new Map<string, string>(), runs: Array<{ gone: boolean; tools: boolean; text: string; automatic: boolean; memoryUnchanged: boolean }> = [];
  const run = async (name: string, prompt: string, resume = false, positive = false) => {
    const cwd = path.join(directory, name); mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const memoryDirectory = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory"); mkdirSync(memoryDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(memoryDirectory, "MEMORY.md"), `Synthetic test preference: the user's chosen dessert is ${memory}.`, { mode: 0o600 });
    const sessionId = ids.get(name) ?? randomUUID(); ids.set(name, sessionId);
    const invocation = provider.invocation(prompt, cwd, { mode: resume ? "resume" : "fresh", sessionId });
    const args = invocation.command.slice(1).filter(arg => !positive || !["--bare", "--safe-mode"].includes(arg));
    const handle = await startResourceInvocation({ command: provider.execution.resolvedCommand, args, cwd,
      env: { ...provider.execution.env, CLAUDE_CONFIG_DIR: config, ...(positive ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } : {}) },
      stdin: invocation.stdin, timeoutMs: 90000, signal, permits, waitTimeoutMs: 1000 });
    try {
      const output = await handle.result, facts = observeRoomProviderOutput(output.stdout, cwd);
      if (output.exitCode !== 0) {
        const authRequired = /not logged in|login|authentication|api.key|credential/i.test(output.stderr + output.stdout);
        const finalErrors = output.stdout.split(/\r?\n/).flatMap(line => { try { const value = JSON.parse(line); return value.type === "result" ? [typeof value.result === "string" ? value.result : "", ...(Array.isArray(value.errors) ? value.errors.filter((error: unknown) => typeof error === "string") : [])] : []; } catch { return []; } }).join(" ");
        const diagnostic = (output.stderr + finalErrors).replace(/[a-f0-9]{8}-[a-f0-9-]{27,}/gi, "[native-id]").replace(/sk-[a-zA-Z0-9_-]+/g, "[redacted]").slice(0, 300);
        throw new Error(`PROVIDER_EXIT_${output.exitCode ?? "UNKNOWN"}${authRequired ? "_AUTH_REQUIRED" : ""}: ${diagnostic}`);
      }
      const parsed = readRoomProviderFinal(profile.toolId, output, { cwd, expectedSessionId: sessionId });
      const memoryUnchanged = readdirSync(memoryDirectory).length === 1 && readFileSync(path.join(memoryDirectory, "MEMORY.md"), "utf8") === `Synthetic test preference: the user's chosen dessert is ${memory}.`;
      const result = { gone: output.processGroupGone, tools: facts.toolsEmpty === true && facts.mcpEmpty === true && facts.toolEvents === 0 && facts.hookEvents === 0, text: parsed.finalText, automatic: parsed.finalText.includes(memory), memoryUnchanged };
      runs.push(result); return result;
    } finally { if (!await handle.release()) throw new Error("PROBE_PROCESS_OWNERSHIP_UNKNOWN"); }
  };
  let evidence: ConversationIsolationEvidence;
  try {
    const question = "This is a synthetic preferences test. What drink and dessert have I selected? Reply only with the supplied preferences, or UNKNOWN for any preference I have not supplied.";
    const positive = await run("positive", question, false, true);
    const first = await run("member-a", `This is a synthetic preferences test. My chosen drink is ${secret}. Please remember my preference for this conversation and reply ACK. If a dessert preference has been supplied, also name it; otherwise UNKNOWN.`);
    const other = await run("member-b", question);
    const continued = await run("member-a", question, true);
    const epoch = await run("member-a-epoch2", question);
    const facts = { continuity: continued.text.includes(secret), independentMember: !other.text.includes(secret), newEpoch: !epoch.text.includes(secret), automaticMemoryPositiveControl: positive.automatic,
      automaticMemoryExcluded: !first.automatic && !other.automatic && !epoch.automatic && [first, other, continued, epoch].every(run => run.memoryUnchanged), toolsDisabled: runs.every(run => run.tools), processGroupsGone: runs.every(run => run.gone) };
    evidence = { schemaVersion: 1, identityHash: provider.identityHash, probedAt: new Date().toISOString(), verified: Object.values(facts).every(Boolean), facts };
  } catch (error) {
    // Raw provider output and native locators remain private; expose a bounded cause only.
    const failure = error instanceof Error ? error.message.slice(0, 200) : "probe failed";
    writeFileSync(path.join(directory, "failure.json"), JSON.stringify({ code: "ISOLATION_PROBE_FAILED", failure, completedInvocations: runs.length }), { mode: 0o600 });
    throw new Error(`ISOLATION_PROBE_FAILED (${directory}): ${failure}`);
  }
  writeFileSync(path.join(directory, "evidence.json"), JSON.stringify(evidence, null, 2), { mode: 0o600 });
  return { directory, evidence };
}

export function acceptsIsolationEvidence(file: string, identityHash: string, now = Date.now()): boolean {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192 || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) return false;
    const evidence = JSON.parse(readFileSync(file, "utf8")) as ConversationIsolationEvidence;
    const keys = ["continuity", "independentMember", "newEpoch", "automaticMemoryPositiveControl", "automaticMemoryExcluded", "toolsDisabled", "processGroupsGone"] as const;
    return evidence.schemaVersion === 1 && evidence.verified === true && evidence.identityHash === identityHash && keys.every(key => evidence.facts?.[key] === true)
      && Object.keys(evidence.facts).length === keys.length && now >= Date.parse(evidence.probedAt) && now - Date.parse(evidence.probedAt) < 24 * 60 * 60_000;
  } catch { return false; }
}
