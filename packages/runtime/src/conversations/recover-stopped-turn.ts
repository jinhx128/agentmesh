import os from "node:os";
import path from "node:path";
import type { Conversation } from "@agentmesh/core";
import { invocationProcessGroupGone } from "../invocations/process.js";
import type { RoomMemberSessionStore } from "../rooms/member-session.js";
import { roomDirectory, readRoomFile } from "../rooms/transactions.js";
import { confirmedConversationCancellation } from "./cancel-session.js";
import { hasOrdinaryCodexHistory } from "./codex-thread-continuity.js";
import type { prepareConversationProvider } from "./provider.js";

type Provider = Awaited<ReturnType<typeof prepareConversationProvider>>;
export function recoverStoppedNativeTurn(sessions: RoomMemberSessionStore, activity: string, conversation: Conversation,
  turn: NonNullable<Conversation["turns"]>[number], memberKey: string, prior: Conversation["providerSessionBindings"][number],
  provider: Provider, executionCwd: string | undefined, acceptsPriorConfig?: (hash: string) => boolean) {
  return sessions.recoverVerifiedStopped(conversation.id, memberKey, turn.profile.toolId, provider.identityHash, executionCwd, (attemptId, binding, receiptConfigHash) => {
    const previous = conversation.turns?.find(item => item.id === attemptId);
    if (!previous || !["cancelled", "failed"].includes(previous.state) || previous.participantId !== turn.participantId || previous.channel !== turn.channel
      || previous.epoch !== turn.epoch || previous.executionEpoch !== turn.executionEpoch || previous.profileHash !== turn.profileHash
      || prior.cwdPath !== binding.cwd || prior.profileHash !== turn.profileHash) return false;
    try {
      const proof = JSON.parse(readRoomFile(path.join(roomDirectory(activity, ["conversation-invocations"]), `${attemptId}.json`)).toString("utf8"));
      if (proof.schemaVersion !== 1 || (proof.turnId !== undefined && proof.turnId !== attemptId) || proof.conversationId !== conversation.id || proof.participantId !== turn.participantId
        || proof.epoch !== turn.epoch || proof.mode !== "resume" || proof.identityHash !== receiptConfigHash || proof.cwd !== binding.cwd
        || !Number.isSafeInteger(proof.pid) || proof.pid <= 0 || !invocationProcessGroupGone(proof.pid)) return false;
      if (previous.state === "cancelled") return proof.sessionReusable !== false
        && (proof.host === undefined || proof.host === os.hostname()) && confirmedConversationCancellation(proof);
      if (proof.timedOut === true) {
        if (proof.host !== os.hostname() || proof.spawned !== true || proof.cancelled !== false || proof.closeConfirmed !== true
          || proof.processGroupGone !== true || proof.overflow !== false || proof.observerFailed !== false || proof.diagnostics?.error !== null || proof.stopReason !== "timeout") return false;
        if (turn.profile.toolId === "opencode-cli") return !!provider.sessionCheck(binding.cwd, { mode: "resume", sessionId: binding.sessionId });
        // The bounded Codex bridge re-reads the original native ID, cwd, rollout and route before delivering a prompt.
        return !!turn.permissionMode && !!previous.permissionMode && hasOrdinaryCodexHistory(conversation, turn) === true
          && conversation.transport?.messages.find(m => m.id === previous.messageId)?.attempts?.find(a => a.id === attemptId)?.code === "timeout";
      }
      // In older releases a response-only error blocked an otherwise verified
      // native session. Parse/validation precede all runtime effects. Never use
      // lifecycle failures or absent diagnostics as evidence of safe reuse.
      const diagnostic = JSON.parse(readRoomFile(path.join(roomDirectory(activity, ["conversation-failures"]), `${attemptId}.json`)).toString("utf8"));
      return diagnostic.schemaVersion === 1 && diagnostic.conversationId === conversation.id && diagnostic.turnId === attemptId
        && diagnostic.participantId === turn.participantId && ["PROVIDER_PROTOCOL_INVALID", "PROVIDER_RESPONSE_INVALID"].includes(diagnostic.code)
        && ["response.parse", "response.validate"].includes(diagnostic.stage) && proof.host === os.hostname()
        && proof.spawned === true && proof.exitCode === 0 && proof.cancelled === false && proof.timedOut === false
        && proof.overflow === false && proof.observerFailed === false && proof.closeConfirmed === true && proof.processGroupGone === true
        && proof.stopReason === null && proof.diagnostics?.error === null;
    } catch { return false; }
  }, provider.matchesLegacyIdentity, acceptsPriorConfig);
}
