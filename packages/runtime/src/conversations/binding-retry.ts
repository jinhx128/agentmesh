import { effectivePermissionMode, isPlanOnlyRequest } from "./permission-settings.js";
import type { Conversation, ConversationProfile, ConversationTransport } from "@agentmesh/core";
import { roomDirectory } from "../rooms/transactions.js";
import { RoomMemberSessionStore } from "../rooms/member-session.js";
import { assertDirectoryIdentity } from "../workspaces/identity.js";
import { ConversationControlError, replaceParticipantEpoch } from "./lifecycle.js";
import { prepareConversationProvider } from "./provider.js";
import { conversationProfileFailure } from "./profile-validation.js";
import type { ConversationStorage } from "./storage.js";

type ProfileChecks = {
  validateProfile?: (profile: ConversationProfile) => Promise<ConversationProfile>;
  validateHistoryIsolation?: (profile: ConversationProfile) => Promise<boolean>;
};
const reject = (code: string, details?: Record<string, unknown>): never => { throw new ConversationControlError(409, code, details); };

/**
 * Runs before a message that failed because its member's session is bound to another service
 * route is put back on the queue. A plain retry goes ahead only once the route matches again
 * (the user changed the configuration back). Otherwise it is refused with what changed, and the
 * user may retry with `replacement`: the member starts a new session under the current route.
 */
export async function prepareBindingRetry(store: ConversationStorage, conversation: Conversation,
  message: ConversationTransport["messages"][number], replacement: { participantId: string; expectedEpoch: number } | undefined,
  checks: ProfileChecks) {
  const attempt = message.attempts?.at(-1);
  if (attempt?.code !== "NATIVE_BINDING_CONFIG_CHANGED") {
    if (replacement) reject("RETRY_BINDING_STALE");
    return;
  }
  const turn = conversation.turns?.find(t => t.id === attempt.id && t.messageId === message.id);
  const member = conversation.participants.find(p => p.enabled && p.id === turn?.participantId);
  if (!turn || !member?.profile || !(message.effectiveParticipantIds ?? message.addressedParticipantIds).includes(member.id)) return reject("RETRY_BINDING_STALE");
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
    return;
  }
  if (member.sessionEpoch !== turn.epoch || member.configHash !== turn.profileHash) return reject("RETRY_BINDING_STALE");
  const workspace = store.listClientWorkspaces().find(w => w.enabled !== false && w.id === conversation.workspaceId);
  if (!workspace) return reject("WORKSPACE_UNAVAILABLE");
  assertDirectoryIdentity(workspace.path, workspace);
  const mode = effectivePermissionMode(conversation, member.id, isPlanOnlyRequest(conversation, message));
  const bounded = mode !== undefined;
  const provider = await prepareConversationProvider(turn.profile, { historyIsolation: !!member.historyIsolation || bounded, bounded }).catch(error => {
    const failure = conversationProfileFailure(error); throw new ConversationControlError(failure.status, failure.code);
  });
  const key = `${member.id}.${turn.channel}.${turn.epoch}${turn.channel === "execution" ? "." + turn.executionEpoch : ""}`;
  const activity = await store.activityRoot(workspace.id);
  const sessions = new RoomMemberSessionStore(workspace.path, { directory: roomDirectory(activity, ["conversation-sessions"]) });
  const check = sessions.inspectConfig(conversation.id, key, turn.profile.toolId, provider.route());
  if (!check.accepted) reject("RETRY_BINDING_CONFIG_CHANGED", check.changes?.length ? { changes: check.changes } : undefined);
}
