import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { ConversationWorkOutputSchema, type ConversationProfile } from "@agentmesh/core";
import type { createConversationApi } from "./api.js";
import type { ConversationTurnRunner, ConversationTurnResult } from "./executor.js";
import { prepareConversationProvider } from "./provider.js";
import { readRoomProviderFinal } from "../adapters/room-capabilities.js";
import { RoomMemberSessionStore, type RoomMemberSessionClaim } from "../rooms/member-session.js";
import { roomDirectory, writeRoomFile } from "../rooms/transactions.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { startResourceInvocation, InvocationNotStartedError } from "../invocations/resource-invocation.js";
import { conversationPrompt } from "./prompt.js";

export class NativeConversationRunner implements ConversationTurnRunner {
  constructor(private readonly api: ReturnType<typeof createConversationApi>, private readonly verified: (profile: ConversationProfile) => Promise<boolean>) {}
  async run(input: Parameters<ConversationTurnRunner["run"]>[0]): Promise<ConversationTurnResult> {
    const { conversation, turn, context, signal } = input;
    let claim: RoomMemberSessionClaim | undefined, sessions: RoomMemberSessionStore | undefined;
    let handle: Awaited<ReturnType<typeof startResourceInvocation>> | undefined;
    const failure = (code: string, unspawned = true): ConversationTurnResult => ({ state: "failed", code, text: "", unspawned, startedAt: null, endedAt: new Date().toISOString() });
    try {
      const prompt = conversationPrompt(conversation, turn, context);
      const provider = await prepareConversationProvider(turn.profile);
      if (!await this.verified(turn.profile)) return failure("CONTROL_PROVIDER_UNVERIFIED");
      signal.throwIfAborted();
      const workspace = this.api.store.listClientWorkspaces().find(w => w.id === conversation.workspaceId && w.enabled !== false);
      if (!workspace) return failure("WORKSPACE_UNAVAILABLE");
      const assertWorkspace = () => {
        const stat = lstatSync(workspace.path);
        if (realpathSync(workspace.path) !== workspace.path || !stat.isDirectory() || stat.dev !== workspace.dev || stat.ino !== workspace.ino) throw new Error("WORKSPACE_IDENTITY_CHANGED");
      };
      assertWorkspace();
      const activity = await this.api.store.activityRoot(conversation.workspaceId), root = roomDirectory(activity, ["conversation-sessions"], true);
      sessions = new RoomMemberSessionStore(workspace.path, { directory: root });
      const prior = conversation.providerSessionBindings.find(binding => binding.participantId === turn.participantId && binding.channel === turn.channel && binding.epoch === turn.epoch);
      const binding = await sessions.open(conversation.id, `${turn.participantId}.${turn.channel}.${turn.epoch}`, turn.profile.toolId, !!prior);
      const identity = lstatSync(binding.cwd);
      if (prior && (prior.cwdPath !== binding.cwd || prior.cwdDev !== identity.dev || prior.cwdIno !== identity.ino || prior.profileHash !== turn.profileHash)) return failure("NATIVE_BINDING_IDENTITY_CHANGED");
      claim = await sessions.claim(binding, turn.id, provider.identityHash);
      await this.api.update(conversation.workspaceId, conversation.id, value => {
        const current = value.turns?.find(current => current.id === turn.id);
        if (!current || current.state !== "starting") throw new Error("TURN_OWNERSHIP_CONFLICT");
        if (!value.providerSessionBindings.some(binding => binding.participantId === turn.participantId && binding.channel === turn.channel && binding.epoch === turn.epoch)) value.providerSessionBindings.push({
          workspaceId: conversation.workspaceId, conversationId: conversation.id, participantId: turn.participantId, channel: turn.channel,
          epoch: turn.epoch, profileHash: turn.profileHash, cwdPath: binding.cwd, cwdDev: identity.dev, cwdIno: identity.ino, executionRootId: null,
        });
      }, "binding.ready", { participantId: turn.participantId, epoch: turn.epoch });
      const prepared = provider.invocation(prompt, binding.cwd, { mode: claim.mode, sessionId: claim.sessionId });
      const permits = new InvocationResourcePermits({ directory: roomDirectory(this.api.store.root, ["activity", "control-permits"], true) });
      handle = await startResourceInvocation({ command: provider.execution.resolvedCommand, args: prepared.command.slice(1), stdin: prepared.stdin, cwd: binding.cwd,
        env: provider.execution.env, timeoutMs: 150000, signal, permits, waitTimeoutMs: 20000,
        beforeSpawn: () => { sessions!.assertOwned(claim!); assertWorkspace(); } });
      const output = await handle.result;
      const { stdout, stderr, ...facts } = output;
      const evidenceRoot = roomDirectory(activity, ["conversation-invocations"], true);
      writeRoomFile(path.join(evidenceRoot, `${turn.id}.json`), JSON.stringify({ schemaVersion: 1, conversationId: conversation.id, participantId: turn.participantId, epoch: turn.epoch, mode: claim.mode, identityHash: provider.identityHash, ...facts }));
      let text = "", code: string | null = null, workOutput: ConversationTurnResult["workOutput"];
      let state: ConversationTurnResult["state"] = !output.processGroupGone || !output.closeConfirmed ? "unknown" : output.cancelled ? "cancelled" : output.exitCode === 0 && !output.timedOut && !output.overflow && !output.observerFailed ? "succeeded" : "failed";
      if (state === "succeeded") {
        try {
          text = readRoomProviderFinal(turn.profile.toolId, output, { cwd: binding.cwd, expectedSessionId: claim.sessionId }).finalText;
          if (turn.workItemId) {
            const body = text.trim(), wrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(body);
            workOutput = ConversationWorkOutputSchema.parse(JSON.parse(wrapped ? wrapped[1] : body)); text = workOutput.text;
            if (turn.reviewTask && !workOutput.review) throw new Error("TASK_REVIEW_EVIDENCE_REQUIRED");
          }
        }
        catch { state = "failed"; code = "PROVIDER_PROTOCOL_INVALID"; }
      }
      if (!code && state !== "succeeded") code = state === "unknown" ? "WAITING_RECONCILE" : output.timedOut ? "timeout" : output.cancelled ? "cancelled" : /safeguards flagged/.test(stdout) ? "PROVIDER_POLICY_REJECTED" : "PROVIDER_FAILED";
      await sessions.settle(claim, state === "succeeded" ? "ready" : output.spawned ? "blocked" : "unspawned"); claim = undefined;
      return { state, code, text, unspawned: !output.spawned, startedAt: output.startedAt, endedAt: output.closeConfirmed ? output.settledAt : null, ...(workOutput ? { workOutput } : {}) };
    } catch (error) {
      if (claim && sessions) { try { await sessions.settle(claim, handle ? "blocked" : "unspawned"); } catch { return { ...failure("WAITING_RECONCILE", false), state: "unknown", endedAt: null }; } }
      if (handle) return { ...failure("WAITING_RECONCILE", false), state: "unknown", endedAt: null };
      if (signal.aborted) return { ...failure("cancelled"), state: "cancelled" };
      const message = error instanceof Error ? error.message : "";
      return failure(error instanceof InvocationNotStartedError ? "resource" : /HISTORY_SCOPE/.test(message) ? "HISTORY_SCOPE_DENIED" : /WORKSPACE/.test(message) ? "WORKSPACE_UNAVAILABLE" : /CONTROL_PROVIDER/.test(message) ? "CONTROL_PROVIDER_UNVERIFIED" : /会话|绑定/.test(message) ? "NATIVE_BINDING_BLOCKED" : "PROVIDER_PREPARE_FAILED");
    } finally {
      if (handle && !await handle.release()) throw new Error("WAITING_RECONCILE");
    }
  }
}
