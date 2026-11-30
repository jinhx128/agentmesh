import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ConversationProfile } from "@agentmesh/core";
import { roomDirectory, writeRoomFile } from "../rooms/transactions.js";
import { prepareConversationProvider } from "./provider.js";
import { CODEX_ISOLATION_CONTRACTS } from "./codex-isolation.js";
import { selfCheckContract } from "./native-boundary.js";
import { acceptsIsolationEvidence, probeConversationIsolation } from "./isolation-probe.js";

export interface ControlCapabilityStatus { state: "unverified" | "running" | "verified" | "failed"; code?: string }
const integratedContracts = new Set(["claude-safe-mode-2.1.319-v1", ...Object.values(CODEX_ISOLATION_CONTRACTS), "opencode-instructions-2.2.6-v1", "antigravity-acp-1.5.5-v1"]);
/** Integrated profiles or runtime-generated configuration-bound evidence enable partial history. */
export class ConversationCapabilities {
  private readonly running = new Map<string, Promise<void>>();
  private readonly results = new Map<string, ControlCapabilityStatus>();
  private readonly controller = new AbortController();
  private unresolved = 0;
  constructor(private readonly authorityRoot: string) {}
  private key(profile: ConversationProfile) { return createHash("sha256").update(JSON.stringify(profile)).digest("hex"); }
  private file(identityHash: string) { return path.join(roomDirectory(this.authorityRoot, ["activity", "control-capabilities"], true), `v2-${identityHash}.json`); }
  async status(profile: ConversationProfile): Promise<ControlCapabilityStatus> {
    if (!["claude-code-cli", "codex-cli", "opencode-cli", "antigravity-cli"].includes(profile.toolId)) return { state: "unverified", code: "ISOLATION_PROBE_UNSUPPORTED" };
    const key = this.key(profile);
    if (this.running.has(key)) return { state: "running" };
    try {
      const provider = await prepareConversationProvider(profile, { historyIsolation: true });
      // Preparation checks the installed CLI and current settings on every read.
      // Do not require paid, expiring per-model probes for integrated profiles.
      if (provider.isolationContract && (integratedContracts.has(provider.isolationContract) || provider.isolationContract === selfCheckContract(profile.toolId))) return { state: "verified" };
      if (acceptsIsolationEvidence(this.file(provider.identityHash), provider.identityHash)) return { state: "verified" };
    } catch (error) { return { state: "unverified", code: /ISOLATION_PROBE_UNSUPPORTED/.test(String(error)) ? "ISOLATION_PROBE_UNSUPPORTED" : "CONTROL_PROVIDER_UNVERIFIED" }; }
    const previous = this.results.get(key);
    return previous?.state === "failed" ? previous : { state: "unverified" };
  }
  async verified(profile: ConversationProfile): Promise<boolean> { return (await this.status(profile)).state === "verified"; }
  async request(profile: ConversationProfile): Promise<ControlCapabilityStatus> {
    const current = await this.status(profile);
    if (current.state === "verified" || current.code === "ISOLATION_PROBE_UNSUPPORTED" || current.code === "CONTROL_PROVIDER_UNVERIFIED") return current;
    const key = this.key(profile);
    if (this.running.size > 0 && !this.running.has(key)) return { state: "unverified", code: "PROBE_BUSY" };
    if (!this.running.has(key)) {
      const run = probeConversationIsolation(profile, os.tmpdir(), this.controller.signal).then(result => {
        if (result.evidence.verified) writeRoomFile(this.file(result.evidence.identityHash), JSON.stringify(result.evidence));
        this.results.set(key, { state: result.evidence.verified ? "verified" : "failed", ...(result.evidence.verified ? {} : { code: "ISOLATION_PROBE_FAILED" }) });
      }).catch(error => {
        const unknown = /PROBE_PROCESS_OWNERSHIP_UNKNOWN/.test(String(error));
        if (unknown) this.unresolved++;
        this.results.set(key, { state: "failed", code: unknown ? "WAITING_RECONCILE" : /safeguards flagged/.test(String(error)) ? "PROVIDER_POLICY_REJECTED_PROBE" : "ISOLATION_PROBE_FAILED" });
      }).finally(() => { this.running.delete(key); });
      this.running.set(key, run);
    }
    return { state: "running" };
  }
  activeCount() { return this.running.size + this.unresolved; }
  async stop() { this.controller.abort(); await Promise.allSettled(this.running.values()); if (this.unresolved) throw new Error("WAITING_RECONCILE"); }
}
