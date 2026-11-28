import { checkManagedCodexRetry } from "./codex-managed-resume.js";
import { resolveNativeThread } from "./native-thread-continuity.js";
import { hasOrdinaryCodexHistory, verifyOriginalCodex } from "./codex-thread-continuity.js";
import { effectivePermissionMode, isPlanOnlyRequest } from "./permission-settings.js";
import { checkCodexResume, codexResumeConfirmation } from "./codex-resume-check.js";
import type { Conversation, ConversationProfile, ConversationTransport } from "@agentmesh/core";
import { roomDirectory } from "../rooms/transactions.js";
import { MemberSessionBindingError, RoomMemberSessionStore, type CodexBindingProof } from "../rooms/member-session.js";
import { assertDirectoryIdentity, sameDirectoryIdentity } from "../workspaces/identity.js";
import { ConversationControlError, replaceParticipantEpoch } from "./lifecycle.js";
import { prepareConversationProvider } from "./provider.js";
import { conversationProfileFailure } from "./profile-validation.js";
import type { ConversationStorage } from "./storage.js";

type ProfileChecks = {
  validateProfile?: (profile: ConversationProfile) => Promise<ConversationProfile>;
  validateHistoryIsolation?: (profile: ConversationProfile) => Promise<boolean>;
};
const reject = (code: string): never => { throw new ConversationControlError(409, code); };

/** Runs before a failed message or its execution is put back on the queue. */
export async function prepareBindingRetry(store: ConversationStorage, conversation: Conversation,
  message: ConversationTransport["messages"][number], replacement: { participantId: string; expectedEpoch: number } | undefined,
  checks: ProfileChecks, confirmOriginal?: string) {
  if (confirmOriginal && replacement) return reject("RETRY_BINDING_STALE");
  const attempt = message.attempts?.at(-1);
  const probeUnavailable = attempt?.code === "NATIVE_RESUME_CHECK_UNAVAILABLE";
  if (!attempt || (!probeUnavailable && attempt.code !== "NATIVE_BINDING_CONFIG_CHANGED")) {
    if (replacement || confirmOriginal) reject("RETRY_BINDING_STALE");
    return;
  }
  const turn = conversation.turns?.find(t => t.id === attempt.id && t.messageId === message.id);
  const member = conversation.participants.find(p => p.enabled && p.id === turn?.participantId);
  if (!turn || !member?.profile || !(message.effectiveParticipantIds ?? message.addressedParticipantIds).includes(member.id)) return reject("RETRY_BINDING_STALE");
  if (replacement && probeUnavailable) return reject("RETRY_BINDING_STALE");
  if (replacement) {
    if (replacement.participantId !== member.id || replacement.expectedEpoch !== member.sessionEpoch || turn.epoch !== member.sessionEpoch
      || member.pendingConfig || member.configHash !== turn.profileHash) return reject("RETRY_BINDING_STALE");
    if (!checks.validateProfile) throw new ConversationControlError(503, "PROFILE_UNAVAILABLE");
    let profile: ConversationProfile;
    try { profile = await checks.validateProfile(member.profile); }
    catch (error) { const failure = conversationProfileFailure(error); throw new ConversationControlError(failure.status, failure.code); }
    if (profile.toolId !== member.profile.toolId || profile.model !== member.profile.model || profile.reasoningEffort !== member.profile.reasoningEffort) return reject("RETRY_BINDING_STALE");
    if (member.historyIsolation && !await checks.validateHistoryIsolation?.(profile)) return reject("HISTORY_ISOLATION_UNVERIFIED");
    // Epoch, grants and retry are committed together under the command's revision check.
    replaceParticipantEpoch(conversation, member.id, replacement.expectedEpoch);
    return;
  }
  // A separately confirmed replacement already applies to the next turn.
  if (member.sessionEpoch > turn.epoch || member.pendingConfig?.replaceSession) {
    if (confirmOriginal) reject("RETRY_BINDING_STALE");
    return;
  }
  if (member.sessionEpoch !== turn.epoch || member.configHash !== turn.profileHash) return reject("RETRY_BINDING_STALE");
  const workspace = store.listClientWorkspaces().find(w => w.enabled !== false && w.id === conversation.workspaceId);
  if (!workspace) return reject("WORKSPACE_UNAVAILABLE");
  assertDirectoryIdentity(workspace.path, workspace);
  const mode = effectivePermissionMode(conversation, member.id, isPlanOnlyRequest(conversation, message));
  const bounded = mode !== undefined;
  const currentProvider = await prepareConversationProvider(turn.profile, { historyIsolation: !!member.historyIsolation || bounded, bounded }).catch(error => {
    const failure = conversationProfileFailure(error); throw new ConversationControlError(failure.status, failure.code);
  });
  const key = `${member.id}.${turn.channel}.${turn.epoch}${turn.channel === "execution" ? "." + turn.executionEpoch : ""}`;
  const activity = await store.activityRoot(workspace.id);
  let verified: { confirmation: string; provider: string; host?: string } | undefined;
  let unavailable = false;
  try {
    const sessions = new RoomMemberSessionStore(workspace.path, { directory: roomDirectory(activity, ["conversation-sessions"]) });
    const { provider, original } = member.pendingConfig ? { provider: currentProvider, original: undefined }
      : await resolveNativeThread(conversation, turn, key, bounded, sessions, currentProvider);
    if (original && !confirmOriginal && sessions.matchesResumeConfig(conversation.id, key, turn.profile.toolId, provider.identityHash,
      provider.matchesLegacyIdentity, original.matchesOriginal)) return;
    if (bounded && hasOrdinaryCodexHistory(conversation, turn) && !member.pendingConfig) {
      const bridge = await verifyOriginalCodex(sessions, conversation, turn, key, turn.profile, provider.identityHash, mode, provider.matchesLegacyIdentity);
      if (bridge.confirmation !== confirmOriginal) {
        const details = bridge.confirmation && { confirmation: bridge.confirmation, provider: bridge.native.provider, host: bridge.native.host };
        throw new ConversationControlError(409, confirmOriginal ? "RETRY_BINDING_STALE" : "RETRY_CODEX_CONFIRM_ORIGINAL", details || undefined);
      }
      if (confirmOriginal) message.confirmedCodexResume = confirmOriginal;
      return;
    }
    const codexControl = turn.channel === "control" && turn.profile.toolId === "codex-cli" && !bounded && !member.historyIsolation && !member.pendingConfig;
    const prior = codexControl && conversation.providerSessionBindings.find(b => b.participantId === member.id && b.channel === "control" && b.epoch === turn.epoch);
    const candidate = prior ? sessions.codexResumeCandidate(conversation.id, key, message.id, provider.identityHash) : null;
    const matches = (proof?: CodexBindingProof) => sessions.matchesResumeConfig(
      conversation.id, key, turn.profile.toolId, provider.identityHash, provider.matchesLegacyIdentity, provider.matchesSettingsRefresh, proof);
    if ((!probeUnavailable || (turn.profile.toolId !== "codex-cli" && !member.pendingConfig)) && !candidate?.hasProof && matches()) {
      if (confirmOriginal) return reject("RETRY_BINDING_STALE");
      return;
    }
    if (bounded && turn.profile.toolId === "codex-cli" && !member.pendingConfig) {
      const managed = await checkManagedCodexRetry(sessions, conversation, turn, key, store.root, provider, mode);
      if (managed.confirmation !== confirmOriginal) throw new ConversationControlError(409, confirmOriginal ? "RETRY_BINDING_STALE" : "RETRY_CODEX_CONFIRM_ORIGINAL",
        { confirmation: managed.confirmation, provider: managed.provider, host: managed.host });
      message.confirmedCodexResume = confirmOriginal;
      return;
    }
    const ownsThread = prior && candidate && prior.cwdPath === candidate.cwd && prior.profileHash === turn.profileHash && sameDirectoryIdentity(candidate.identity,
      { dev: prior.cwdDev, ino: prior.cwdIno, volumeId: prior.cwdVolumeId, birthtimeMs: prior.cwdBirthtimeMs });
    const probe = ownsThread && candidate ? await checkCodexResume(provider.agent.command, provider.execution.env, candidate.cwd, candidate.sessionId, provider.codexBindingPolicy) : null;
    unavailable = !!ownsThread && probe === null;
    const native = probe === "identity_mismatch" ? null : probe;
    if (native && matches(native.proof)) {
      if (!confirmOriginal) return;
    } else if (candidate && !candidate.hasProof && native) {
      verified = { provider: native.provider, host: native.host, confirmation: codexResumeConfirmation(candidate.token, native.approvalHash) };
    }
  } catch (error) {
    if (error instanceof ConversationControlError) throw error;
    if (error instanceof MemberSessionBindingError && error.code === "NATIVE_RESUME_CHECK_UNAVAILABLE") unavailable = true;
  }
  if (unavailable) return reject("RETRY_NATIVE_CHECK_UNAVAILABLE");
  if (confirmOriginal) {
    if (!verified || verified.confirmation !== confirmOriginal) return reject("RETRY_BINDING_STALE");
    message.confirmedCodexResume = verified.confirmation;
    return;
  }
  if (verified) throw new ConversationControlError(409, "RETRY_CODEX_CONFIRM_ORIGINAL", { confirmation: verified.confirmation, provider: verified.provider, host: verified.host });
  return reject("RETRY_BINDING_CONFIG_CHANGED");
}
