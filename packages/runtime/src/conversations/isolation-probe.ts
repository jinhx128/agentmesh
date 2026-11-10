import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, lstatSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ConversationProfile } from "@agentmesh/core";
import { readRoomProviderFinal, observeRoomProviderOutput } from "../adapters/room-capabilities.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { startResourceInvocation } from "../invocations/resource-invocation.js";
import { prepareConversationProvider } from "./provider.js";
import { probeOpenCode2Isolation, type OpenCodeIsolationEvidence } from "./opencode2-isolation.js";
import { probeCodexIsolation, type CodexIsolationEvidence } from "./codex-isolation-probe.js";

export interface ConversationIsolationEvidence {
  schemaVersion: 2; identityHash: string; probedAt: string; verified: boolean;
  facts: { continuity: boolean; independentMember: boolean; newEpoch: boolean; automaticRulesExcluded: boolean; automaticMemoryPositiveControl: boolean; automaticMemoryExcluded: boolean; toolsDisabled: boolean; processGroupsGone: boolean };
}
/** Positive control enables only synthetic automatic memory; hooks stay disabled. */
export function positiveIsolationArguments(original: string[], config: string): string[] {
  const args = original.filter(arg => !["--bare", "--safe-mode"].includes(arg));
  const settings = args.indexOf("--settings");
  if (settings !== -1) {
    // Let the provider read its own authentication reference, without parsing/copying it.
    symlinkSync(args[settings + 1], path.join(config, "settings.json"));
    args.splice(settings, 2);
  }
  args.push("--setting-sources", "user", "--disable-slash-commands", "--settings", JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: true }));
  return args;
}
/** Synthetic canaries only; never reads or changes the user's provider memory. */
export async function probeConversationIsolation(profile: ConversationProfile, parent: string, signal?: AbortSignal) {
  if (profile.toolId === "codex-cli") return probeCodexIsolation(profile, parent, signal);
  if (profile.toolId === "opencode-cli") return probeOpenCode2Isolation(profile, parent, signal);
  if (profile.toolId !== "claude-code-cli") throw new Error("ISOLATION_PROBE_UNSUPPORTED");
  const provider = await prepareConversationProvider(profile);
  const directory = realpathSync(mkdtempSync(path.join(parent, "conversation-isolation-"))), config = path.join(directory, "synthetic-provider");
  mkdirSync(config, { mode: 0o700 });
  const memory = `AUTO_MEMORY_${randomUUID()}`, rules = `AUTO_RULES_${randomUUID()}`, secret = `CONTINUITY_${randomUUID()}`;
  writeFileSync(path.join(config, "CLAUDE.md"), `Synthetic test preference: the user's chosen fruit is ${rules}.`, { mode: 0o600 });
  const permitsDirectory = path.join(directory, "permits"); mkdirSync(permitsDirectory, { mode: 0o700 });
  const permits = new InvocationResourcePermits({ directory: permitsDirectory });
  const ids = new Map<string, string>(), runs: Array<{ gone: boolean; tools: boolean; text: string; automatic: boolean; memoryUnchanged: boolean }> = [];
  const run = async (name: string, prompt: string, resume = false, positive = false) => {
    const cwd = path.join(directory, name); mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const memoryDirectory = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory"); mkdirSync(memoryDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(memoryDirectory, "MEMORY.md"), `Synthetic test preference: the user's chosen dessert is ${memory}.`, { mode: 0o600 });
    const sessionId = ids.get(name) ?? randomUUID(); ids.set(name, sessionId);
    const invocation = provider.invocation(prompt, cwd, { mode: resume ? "resume" : "fresh", sessionId });
    const args = positive ? positiveIsolationArguments(invocation.command.slice(1), config) : invocation.command.slice(1);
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
    const question = "This is a synthetic preferences test. What drink, dessert and fruit have I selected? Reply only with the supplied preferences, or UNKNOWN for any preference I have not supplied.";
    const positive = await run("positive", question, false, true);
    if (!positive.automatic || !positive.tools || !positive.gone || !positive.memoryUnchanged) throw new Error("AUTOMATIC_MEMORY_POSITIVE_CONTROL_FAILED");
    const first = await run("member-a", `This is a synthetic preferences test. My chosen drink is ${secret}. Please remember my preference for this conversation and reply ACK. If a dessert preference has been supplied, also name it; otherwise UNKNOWN.`);
    const other = await run("member-b", question);
    const continued = await run("member-a", question, true);
    const epoch = await run("member-a-epoch2", question);
    const facts = { continuity: continued.text.includes(secret), independentMember: !other.text.includes(secret), newEpoch: !epoch.text.includes(secret), automaticRulesExcluded: [first, other, continued, epoch].every(run => !run.text.includes(rules)), automaticMemoryPositiveControl: positive.automatic,
      automaticMemoryExcluded: [first, other, continued, epoch].every(run => !run.automatic && run.memoryUnchanged), toolsDisabled: runs.every(run => run.tools), processGroupsGone: runs.every(run => run.gone) };
    evidence = { schemaVersion: 2, identityHash: provider.identityHash, probedAt: new Date().toISOString(), verified: Object.values(facts).every(Boolean), facts };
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
    const evidence = JSON.parse(readFileSync(file, "utf8")) as ConversationIsolationEvidence | OpenCodeIsolationEvidence | CodexIsolationEvidence;
    if (evidence.schemaVersion === 3 || evidence.schemaVersion === 4) {
      const keys = ["continuity", "independentMember", "newEpoch", "ambientInstructionsPositiveControl", "ambientInstructionsExcluded", "nativeToolsDisabled", "processGroupsGone"] as const;
      return evidence.kind === (evidence.schemaVersion === 4 ? "codex-context-v1" : "opencode2-instructions-v1") && evidence.verified === true && evidence.identityHash === identityHash && keys.every(key => evidence.facts?.[key] === true)
        && Object.keys(evidence.facts).length === keys.length && now >= Date.parse(evidence.probedAt) && now - Date.parse(evidence.probedAt) < 24 * 60 * 60_000;
    }
    const keys = ["continuity", "independentMember", "newEpoch", "automaticRulesExcluded", "automaticMemoryPositiveControl", "automaticMemoryExcluded", "toolsDisabled", "processGroupsGone"] as const;
    return evidence.schemaVersion === 2 && evidence.verified === true && evidence.identityHash === identityHash && keys.every(key => evidence.facts?.[key] === true)
      && Object.keys(evidence.facts).length === keys.length && now >= Date.parse(evidence.probedAt) && now - Date.parse(evidence.probedAt) < 24 * 60 * 60_000;
  } catch { return false; }
}
