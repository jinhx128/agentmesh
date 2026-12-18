import type { Conversation, ConversationProfile, ConversationTransport } from "@agentmesh/core";
import { storageDirectory } from "../fs/transactions.js";
import { RoomMemberSessionStore } from "../member-sessions/member-session.js";
import { assertDirectoryIdentity } from "../workspaces/identity.js";
import { ConversationControlError, replaceParticipantEpoch } from "./lifecycle.js";
import { prepareConversationProvider } from "./provider.js";
import { openCodeSwitchUnsupported } from "./session-decisions.js";
import { RouteConfigUnreadableError } from "./route-identity.js";
import { conversationProfileFailure } from "./profile-validation.js";
import type { ConversationStorage } from "./storage.js";
import { generalSettingsPathForRoot, readGeneralSettings } from "../general-settings.js";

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
      || member.pendingConfig || turn.profileHash !== member.configHash || turn.configRevision !== (member.configRevision ?? 0)) return reject("RETRY_BINDING_STALE");
    if (!checks.validateProfile) throw new ConversationControlError(503, "PROFILE_UNAVAILABLE");
    let profile: ConversationProfile;
    try { profile = await checks.validateProfile(member.profile); }
    catch (error) { const failure = conversationProfileFailure(error); throw new ConversationControlError(failure.status, failure.code); }
    if (profile.toolId !== member.profile.toolId || profile.model !== member.profile.model || profile.reasoningEffort !== member.profile.reasoningEffort) return reject("RETRY_BINDING_STALE");
    // Epoch, grants and retry are committed together under the command's revision check.
    replaceParticipantEpoch(conversation, member.id, replacement.expectedEpoch);
    return;
  }
  // A separately confirmed replacement already applies to the next turn.
  if (member.sessionEpoch > turn.epoch || member.pendingConfig?.replaceSession) {
    return;
  }
  if (member.sessionEpoch !== turn.epoch) return reject("RETRY_BINDING_STALE");
  const effective = member.pendingConfig?.profile ?? member.profile;
  if (!effective) return reject("RETRY_BINDING_STALE");
  if (openCodeSwitchUnsupported(conversation, { participantId: member.id, channel: turn.channel, epoch: turn.epoch,
    ...(turn.channel === "execution" ? { executionEpoch: turn.executionEpoch } : {}), excludeTurnId: turn.id, profile: effective }, true))
    return reject("NATIVE_PROFILE_SWITCH_UNSUPPORTED");
  const workspace = store.listClientWorkspaces().find(w => w.enabled !== false && w.id === conversation.workspaceId);
  if (!workspace) return reject("WORKSPACE_UNAVAILABLE");
  assertDirectoryIdentity(workspace.path, workspace);
  const provider = await prepareConversationProvider(effective).catch(error => {
    const failure = conversationProfileFailure(error); throw new ConversationControlError(failure.status, failure.code);
  });
  const key = `${member.id}.${turn.channel}.${turn.epoch}${turn.channel === "execution" ? "." + turn.executionEpoch : ""}`;
  const activity = await store.activityRoot(workspace.id);
  const sessions = new RoomMemberSessionStore(workspace.path, { directory: storageDirectory(activity, ["conversation-sessions"]) });
  // The settings files are read before the retry is queued, so an unreadable file is reported as
  // such instead of being mistaken for a different route.
  let route: ReturnType<typeof provider.route>;
  try { route = provider.route(); }
  catch (error) {
    if (error instanceof RouteConfigUnreadableError) reject("PROVIDER_ROUTE_CONFIG_UNREADABLE", { file: error.file.split(/[\\/]/).pop() });
    throw error;
  }
  const root = (store as { root?: unknown } | undefined)?.root;
  const rebind = typeof root === "string" ? readGeneralSettings(generalSettingsPathForRoot(root)).rebindOnRouteChange : false;
  const check = sessions.inspectConfig(conversation.id, key, effective.toolId, route, rebind === true ? "all" : "safe");
  if (!check.accepted) reject("RETRY_BINDING_CONFIG_CHANGED", check.changes?.length ? { changes: check.changes } : undefined);
}
