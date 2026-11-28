import { closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Conversation, ConversationPermissionMode, ConversationProfile } from "@agentmesh/core";
import { MemberSessionBindingError, sameCodexRoute, type RoomMemberSessionStore } from "../rooms/member-session.js";
import { roomDirectory, syncRoomDirectory } from "../rooms/transactions.js";
import { sameDirectoryIdentity } from "../workspaces/identity.js";
import { checkCodexResume, codexResumeConfirmation } from "./codex-resume-check.js";
import { prepareConversationProvider } from "./provider.js";

const mismatch = () => new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "原 Codex 线程记录或工作目录不匹配");
const unavailable = () => new MemberSessionBindingError("NATIVE_RESUME_CHECK_UNAVAILABLE", "暂时不能核实原 Codex 线程");
const rolloutName = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;

type Turn = NonNullable<Conversation["turns"]>[number];

/** Only import a rollout named by Codex itself for this binding. The JSONL header is
 * independent evidence of the native ID and cwd; the filename alone is insufficient. */
export function ownedCodexRollout(home: string, file: string, sessionId: string, cwd: string) {
  const parts = path.relative(path.join(realpathSync(home), "sessions"), file).split(path.sep);
  if (realpathSync(file) !== file || parts.length !== 4 || !/^\d{4}$/.test(parts[0])
    || !/^\d\d$/.test(parts[1]) || !/^\d\d$/.test(parts[2]) || rolloutName.exec(parts[3])?.[1] !== sessionId) throw mismatch();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identity = fstatSync(fd);
    if (!identity.isFile() || identity.uid !== process.getuid?.() || identity.nlink > 2 || (identity.mode & 0o022)) throw mismatch();
    const header = Buffer.alloc(Math.min(identity.size, 256 * 1024));
    const bytes = readSync(fd, header, 0, header.length, 0);
    const end = header.subarray(0, bytes).indexOf(10);
    if (end < 0) throw mismatch();
    const meta = JSON.parse(header.toString("utf8", 0, end));
    if (meta?.type !== "session_meta" || meta.payload?.id !== sessionId || meta.payload?.cwd !== cwd) throw mismatch();
    return { file, parts, identity };
  } catch (error) {
    if (error instanceof SyntaxError) throw mismatch();
    throw error;
  } finally { closeSync(fd); }
}

/** Preserve a single append history across both homes. Never replace an existing file. */
export function attachOwnedCodexRollout(state: string, rollout: ReturnType<typeof ownedCodexRollout>) {
  const dir = roomDirectory(state, ["codex-home", "sessions", ...rollout.parts.slice(0, 3)], true);
  const destination = path.join(dir, rollout.parts[3]);
  const matches = (stat: Stats) => stat.isFile() && stat.dev === rollout.identity.dev && stat.ino === rollout.identity.ino;
  const source = lstatSync(rollout.file);
  if (!matches(source)) throw mismatch();
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (existing) {
    if (!matches(existing) || source.nlink !== 2) throw mismatch();
    return;
  }
  if (source.nlink !== 1) throw mismatch();
  try { linkSync(rollout.file, destination); } catch { throw unavailable(); }
  if (!matches(lstatSync(destination)) || !matches(lstatSync(rollout.file))) throw mismatch();
  syncRoomDirectory(dir);
}

export function hasOrdinaryCodexHistory(value: Conversation, turn: Turn) {
  if (turn.channel !== "control" || turn.profile?.toolId !== "codex-cli"
    || value.participants.find(m => m.id === turn.participantId)?.historyIsolation) return false;
  return value.turns?.some(t => {
    if (t.participantId !== turn.participantId || t.epoch !== turn.epoch || t.profileHash !== turn.profileHash
      || t.channel !== "control" || t.permissionMode) return false;
    if (t.state === "succeeded") return true;
    const code = value.transport?.messages.find(m => m.id === t.messageId)?.attempts?.find(a => a.id === t.id)?.code;
    // Both outcomes are recorded only after the runner verifies the native ID.
    return (t.state === "cancelled" && code === "CANCELLED_SESSION_REUSABLE")
      || (t.state === "failed" && code === "PROVIDER_RESPONSE_INVALID");
  });
}

export async function verifyOriginalCodex(sessions: RoomMemberSessionStore, value: Conversation, turn: Turn,
  memberKey: string, profile: ConversationProfile, boundedHash: string, mode: ConversationPermissionMode, matchesOldBounded?: (hash: string) => boolean) {
  const provider = await prepareConversationProvider(profile);
  const candidate = sessions.codexResumeCandidate(value.id, memberKey, turn.messageId, provider.identityHash);
  const prior = value.providerSessionBindings.find(b => b.participantId === turn.participantId && b.channel === "control" && b.epoch === turn.epoch);
  if (!candidate || !prior || prior.profileHash !== turn.profileHash || candidate.cwd !== prior.cwdPath || !sameDirectoryIdentity(candidate.identity,
    { dev: prior.cwdDev, ino: prior.cwdIno, volumeId: prior.cwdVolumeId, birthtimeMs: prior.cwdBirthtimeMs })) throw mismatch();
  const native = await checkCodexResume(provider.agent.command, provider.execution.env, candidate.cwd, candidate.sessionId, provider.codexBindingPolicy);
  if (native === "identity_mismatch") throw mismatch();
  if (!native?.rolloutPath) throw unavailable();
  if (native.missingConfiguredCredential) throw new MemberSessionBindingError("NATIVE_BINDING_CONFIG_CHANGED", "原 Codex 服务配置的凭证不可用");
  const compatible = (!candidate.boundedHash || candidate.boundedHash === boundedHash || matchesOldBounded?.(candidate.boundedHash)) && sessions.matchesResumeConfig(value.id,
    memberKey, "codex-cli", provider.identityHash, provider.matchesLegacyIdentity, provider.matchesSettingsRefresh, native.proof);
  if (!compatible && candidate.previousProof && (!native.proof || !sameCodexRoute(candidate.previousProof, native.proof))) {
    throw new MemberSessionBindingError("NATIVE_BINDING_CONFIG_CHANGED", "原 Codex 服务或启动配置已变化");
  }
  const confirmation = compatible ? undefined : codexResumeConfirmation(candidate.token, JSON.stringify([native.approvalHash, boundedHash, mode]));
  const home = provider.execution.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  try {
    const rollout = ownedCodexRollout(home, native.rolloutPath, candidate.sessionId, candidate.cwd);
    return { provider, native, rollout, confirmation, recordToken: candidate.token, sessionId: candidate.sessionId };
  } catch (error) {
    if (error instanceof MemberSessionBindingError) throw error;
    throw unavailable();
  }
}
