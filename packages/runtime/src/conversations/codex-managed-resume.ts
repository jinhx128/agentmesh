import path from "node:path";
import type { Conversation, ConversationPermissionMode } from "@agentmesh/core";
import { MemberSessionBindingError, type RoomMemberSessionStore } from "../rooms/member-session.js";
import { roomDirectory } from "../rooms/transactions.js";
import { sameDirectoryIdentity } from "../workspaces/identity.js";
import { codexIsolationArguments, codexDisabledMcp, codexIsolationSources } from "./codex-isolation.js";
import { checkCodexResume, codexResumeConfirmation } from "./codex-resume-check.js";
import { ownedCodexRollout } from "./codex-thread-continuity.js";
import { boundedProviderLaunch } from "./native-boundary.js";
import type { prepareConversationProvider } from "./provider.js";

type Turn = NonNullable<Conversation["turns"]>[number];
const mismatch = () => new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "原 Codex 线程与成员或目录不匹配");
const unavailable = () => new MemberSessionBindingError("NATIVE_RESUME_CHECK_UNAVAILABLE", "暂时无法读取成员目录中的原 Codex 线程");

/** Legacy managed sessions recorded a single opaque digest. Before offering a one-message
 * confirmation, ask the pinned CLI about the thread in the same private home as exec resume. */
export async function checkManagedCodexRetry(sessions: RoomMemberSessionStore, value: Conversation, turn: Turn, memberKey: string,
  authority: string, provider: Awaited<ReturnType<typeof prepareConversationProvider>>, mode: ConversationPermissionMode) {
  const candidate = sessions.codexResumeCandidate(value.id, memberKey, turn.messageId, provider.identityHash);
  const prior = value.providerSessionBindings.find(b => b.participantId === turn.participantId && b.channel === turn.channel && b.epoch === turn.epoch
    && (turn.channel !== "execution" || b.executionEpoch === turn.executionEpoch));
  if (!candidate || candidate.boundedHash || candidate.hasProof || !prior || prior.profileHash !== turn.profileHash || prior.cwdPath !== candidate.cwd
    || !sameDirectoryIdentity(candidate.identity, { dev: prior.cwdDev, ino: prior.cwdIno, volumeId: prior.cwdVolumeId, birthtimeMs: prior.cwdBirthtimeMs })) throw mismatch();
  const key = path.basename(path.dirname(candidate.cwd));
  try {
    const state = roomDirectory(path.dirname(authority), [path.basename(authority) + ".provider-sessions", "codex", key]);
    const home = roomDirectory(state, ["codex-home"]), env = provider.execution.env;
    // Validate the references and pinned profile exactly as the real launch will before inspecting the thread.
    provider.invocation("", candidate.cwd, { mode: "resume", sessionId: candidate.sessionId }, state);
    const args = [...codexIsolationArguments(home, codexDisabledMcp(codexIsolationSources(env))), "app-server", "--listen", "stdio://"];
    const launch = boundedProviderLaunch({ toolId: "codex-cli", contract: provider.isolationContract, command: provider.agent.command,
      args, cwd: candidate.cwd, state, env: { ...env, CODEX_HOME: home, CODEX_SQLITE_HOME: home }, sourceEnv: env, offline: true });
    const check = await checkCodexResume(launch.command, launch.env, candidate.cwd, candidate.sessionId, undefined, launch.args);
    if (check === "identity_mismatch") throw mismatch();
    if (!check?.rolloutPath) throw unavailable();
    ownedCodexRollout(home, check.rolloutPath, candidate.sessionId, candidate.cwd);
    if (check.missingConfiguredCredential) throw new MemberSessionBindingError("NATIVE_BINDING_CONFIG_CHANGED", "当前 Codex 服务缺少配置的凭证");
    return { provider: check.provider, host: check.host, token: candidate.token,
      confirmation: codexResumeConfirmation(candidate.token, JSON.stringify([check.approvalHash, mode])) };
  } catch (error) {
    if (error instanceof MemberSessionBindingError) throw error;
    throw unavailable();
  }
}
