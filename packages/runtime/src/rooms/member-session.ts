import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { RoomCommandError } from "./tasks.js";
import type { RoomService } from "./service.js";
import { RoomInvocationIntentSchema, RoomInvocationResultSchema, RoomInvocationStartedSchema } from "../invocations/room.js";
import { invocationProcessGroupGone } from "../invocations/process.js";
import { publishRoomFile, readRoomFile, replaceRoomFile, roomDirectory, roomProcessOwner, roomProcessOwnerIsLive, withRoomTransaction, writeRoomFile } from "./transactions.js";
import { readDirectoryIdentity, sameDirectoryIdentity, type DirectoryIdentity } from '../workspaces/identity.js';

const CodexBindingProof = z.strictObject({ invocationHash: z.hash("sha256"), settingsHash: z.hash("sha256"), routeHash: z.hash("sha256"), effectiveHash: z.hash("sha256") });
export type CodexBindingProof = z.infer<typeof CodexBindingProof>;
export function sameCodexRoute(a: CodexBindingProof, b: CodexBindingProof) {
  return a.invocationHash === b.invocationHash && a.routeHash === b.routeHash;
}
export function sameCodexProof(a: CodexBindingProof | undefined, b: CodexBindingProof | undefined) {
  return !!a && !!b && a.routeHash === b.routeHash && a.effectiveHash === b.effectiveHash && a.invocationHash === b.invocationHash && a.settingsHash === b.settingsHash;
}
const RecordSchema = z.strictObject({
  schemaVersion: z.literal(1), key: z.string(), workspace: z.string(), roomId: z.string(), memberId: z.string(), agentId: z.string(),
  sessionId: z.string().trim().min(8).max(200), epoch: z.number().int().positive(), configHash: z.string().nullable(),
  codexBoundedHash: z.hash("sha256").optional(),
  stableConfigHash: z.string().length(64).optional(),
  codexProof: CodexBindingProof.optional(),
  // Never promoted until the same route is observed on both sides of a successful turn.
  codexEnrollmentGuard: CodexBindingProof.optional(),
  state: z.enum(["new", "ready", "pending", "blocked"]), initialized: z.boolean(),
  pending: z.strictObject({ attemptId: z.string(), token: z.string().uuid(), owner: z.object({ pid: z.number().int(), host: z.string(), start: z.string().nullable() }) }).nullable(),
  cwdIdentity: z.strictObject({ dev: z.number(), ino: z.number(), volumeId: z.string().uuid().optional(), birthtimeMs: z.number().positive().optional() }), lastAttemptId: z.string().nullable(), updatedAt: z.iso.datetime(),
  cwdName: z.string().regex(/^cwd(?:-[1-9][0-9]*)?$/).optional(),
  executionCwd: z.string().optional(),
});
type Record = z.infer<typeof RecordSchema>;
// The original digest scopes delivery receipts and invocation evidence. Once a
// legacy digest is verified, future claims need only the stable digest.
function matchesConfig(record: Record, current: string, matchesLegacy?: (hash: string) => boolean, matchesRefresh?: (hash: string) => boolean, proof?: CodexBindingProof) {
  const expected = record.codexEnrollmentGuard ?? record.codexProof;
  if (expected) {
    const previous = record.stableConfigHash ?? record.configHash;
    return !!proof && expected.invocationHash === proof.invocationHash && expected.routeHash === proof.routeHash && expected.effectiveHash === proof.effectiveHash
      && (expected.settingsHash === proof.settingsHash || previous !== null && matchesRefresh?.(previous) === true);
  }
  return matchesStrictConfig(record, current, matchesLegacy, matchesRefresh);
}
function matchesStrictConfig(record: Record, current: string, matchesLegacy?: (hash: string) => boolean, matchesRefresh?: (hash: string) => boolean) {
  if (record.stableConfigHash) return record.stableConfigHash === current || matchesRefresh?.(record.stableConfigHash) === true;
  return record.configHash === null || record.configHash === current || matchesLegacy?.(record.configHash) === true || matchesRefresh?.(record.configHash) === true;
}
export interface RoomMemberSessionBinding {
  directory: string; cwd: string; key: string; sessionId: string; epoch: number;
}
export interface RoomMemberSessionClaim extends RoomMemberSessionBinding {
  boundedHash?: string; receiptConfigHash?: string; verifyEnrollment?: boolean; codexProof?: CodexBindingProof; previousStableHash?: string;
  mode: "fresh" | "resume"; attemptId: string; token: string;
}
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
// Consent covers one failed message, the last settled call, the original session and the current configuration.
function codexResumeToken(record: Record, messageId: string, configHash: string) {
  if (record.agentId !== "codex-cli" || record.executionCwd || record.state !== "ready" || !record.initialized || record.pending || !record.lastAttemptId || !record.configHash) return null;
  return hash([record.key, record.sessionId, record.epoch, record.configHash, record.stableConfigHash, record.lastAttemptId, messageId, configHash, ...(record.codexBoundedHash ? [record.codexBoundedHash] : [])]);
}
export const MemberSessionRecoveryInput = z.strictObject({ expectedHash: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.uuid(), evidence: z.string().trim().min(1).max(2000) });
export class MemberSessionBindingError extends RoomCommandError {
  constructor(readonly code: "NATIVE_RESUME_CHECK_UNAVAILABLE" | "NATIVE_BINDING_MISSING" | "NATIVE_BINDING_BLOCKED" | "NATIVE_BINDING_CONFIG_CHANGED" | "NATIVE_BINDING_IDENTITY_CHANGED" | "NATIVE_BINDING_PERMISSIONS_CHANGED", message: string, readonly bindingChanges?: string[]) { super(message); }
}

/** Native IDs stay in this private registry, never in Room snapshots or blobs.
 * A pending record is a durable fence, not a lease that expires with time. */
export class RoomMemberSessionStore {
  private readonly root: string;
  readonly workspace: string;
  constructor(workspace: string, options: { directory?: string } = {}) {
    this.workspace = realpathSync(workspace);
    this.root = options.directory ? realpathSync(options.directory) : roomDirectory(realpathSync(os.homedir()), [".local", "share", "agentmesh", "room-member-sessions"], true);
    this.assertPrivateDirectory(this.root);
  }
  async open(roomId: string, memberId: string, agentId: string, priorBinding: boolean, executionCwd?: string, confirmLegacy?: (cwd: string, expected: DirectoryIdentity, actual: DirectoryIdentity) => boolean): Promise<RoomMemberSessionBinding> {
    const key = hash([this.workspace, roomId, memberId]), directory = roomDirectory(this.root, [key], true);
    this.assertPrivateDirectory(directory);
    return withRoomTransaction(directory, () => {
      const file = path.join(directory, "binding.json");
      let record: Record;
      if (!existsSync(file)) {
        if (priorBinding) throw new MemberSessionBindingError("NATIVE_BINDING_MISSING", "成员会话绑定丢失；请核对会话记录；当前不能自动继续或新建会话");
        const identity = readDirectoryIdentity(executionCwd ? realpathSync(executionCwd) : roomDirectory(directory,["cwd"],true));
        record = { cwdIdentity: identity, schemaVersion: 1, key, workspace: this.workspace, roomId, memberId, agentId, sessionId: randomUUID(), epoch: 1, configHash: null, state: "new", initialized: false, pending: null, lastAttemptId: null, updatedAt: new Date().toISOString() };
        if(executionCwd)record.executionCwd=realpathSync(executionCwd);
        writeRoomFile(file, JSON.stringify(record));
      } else record = this.read(directory);
      if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId || record.agentId !== agentId) throw new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "成员 Agent 或会话绑定配置不匹配；请核对会话记录；当前不能自动继续");
      if (record.state === "pending" || record.state === "blocked") throw new MemberSessionBindingError("NATIVE_BINDING_BLOCKED", "成员会话上次调用结果未确认或已阻塞；请核对会话记录；当前不能自动继续");
      if(record.executionCwd!==executionCwd)throw new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "执行根绑定已变化");
      const cwd = record.executionCwd ?? roomDirectory(directory, [record.cwdName ?? "cwd"]), identity = readDirectoryIdentity(cwd);
      if (!sameDirectoryIdentity(record.cwdIdentity, identity) && !(priorBinding && identity.birthtimeMs !== undefined && identity.birthtimeMs <= Date.parse(record.updatedAt) + 1 && confirmLegacy?.(cwd, record.cwdIdentity, identity))) throw new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "成员会话目录身份已变化，当前不能自动继续");
      if (!record.cwdIdentity.volumeId && identity.volumeId) { record.cwdIdentity = identity; this.write(directory, record); }
      return { directory, cwd: realpathSync(cwd), key, sessionId: record.sessionId, epoch: record.epoch };
    });
  }
  async claim(binding: RoomMemberSessionBinding, attemptId: string, configHash: string, matchesLegacy?: (hash: string) => boolean, matchesRefresh?: (hash: string) => boolean, confirmation?: { messageId: string; token: string }, proof?: CodexBindingProof, boundedHash?: string, matchesOldBounded?: (hash: string) => boolean): Promise<RoomMemberSessionClaim> {
    return withRoomTransaction(binding.directory, () => {
      const record = this.bound(binding);
      if (record.state === "pending") throw new MemberSessionBindingError("NATIVE_BINDING_BLOCKED", "成员会话已有占用，结果未确认；不能重复调用");
      if (record.state === "blocked") throw new MemberSessionBindingError("NATIVE_BINDING_BLOCKED", "成员会话已阻塞，请核对会话记录；当前不能自动继续");
      const previous = record.codexEnrollmentGuard ?? record.codexProof;
      const mayConfirm = !previous || (boundedHash && proof && sameCodexRoute(previous, proof));
      const configAccepted = confirmation ? mayConfirm && codexResumeToken(record, confirmation.messageId, configHash) === confirmation.token
        : matchesConfig(record, configHash, matchesLegacy, matchesRefresh, proof);
      if (boundedHash && record.codexBoundedHash && record.codexBoundedHash !== boundedHash && !matchesOldBounded?.(record.codexBoundedHash) && !confirmation) throw new MemberSessionBindingError("NATIVE_BINDING_CONFIG_CHANGED", "受管 Codex 配置已变化");
      if (!configAccepted) {
        const expected = record.codexEnrollmentGuard ?? record.codexProof;
        const changes = expected && (proof ? (Object.keys(expected) as (keyof CodexBindingProof)[])
          .filter(key => expected[key] !== proof[key]) : ["nativeProofUnavailable"]);
        throw new MemberSessionBindingError("NATIVE_BINDING_CONFIG_CHANGED", "成员会话配置已变化；请重新验证并明确处理已有会话", changes);
      }
      if (record.lastAttemptId === attemptId) throw new RoomCommandError("该成员会话 attempt 已消费，不能重复调用");
      const token = randomUUID(), mode = record.initialized ? "resume" : "fresh";
      record.configHash ??= configHash;
      const previousStableHash = record.stableConfigHash;
      if (record.configHash !== configHash) record.stableConfigHash = configHash;
      else delete record.stableConfigHash;
      record.state = "pending"; record.pending = { attemptId, token, owner: roomProcessOwner() };
      this.write(binding.directory, record);
      return { ...binding, mode, attemptId, token, boundedHash, receiptConfigHash: record.configHash, previousStableHash, ...(proof && { codexProof: proof, verifyEnrollment: !sameCodexProof(record.codexProof, proof) || !!record.codexEnrollmentGuard }) };
    });
  }
  /** Recovery of a settled call with caller-verified exit and identity. Never releases a pending
   * owner, changes native identity, or recovers a first turn without its native ID. */
  async recoverVerifiedStopped(roomId: string, memberId: string, agentId: string, configHash: string, executionCwd: string | undefined,
    verify: (attemptId: string, binding: RoomMemberSessionBinding, receiptConfigHash: string) => boolean, matchesLegacy?: (hash: string) => boolean, matchesRefresh?: (hash: string) => boolean): Promise<boolean> {
    const key = hash([this.workspace, roomId, memberId]), directory = path.join(this.root, key);
    if (!existsSync(directory)) return false;
    this.assertPrivateDirectory(roomDirectory(this.root, [key]));
    return withRoomTransaction(directory, () => {
      const record = this.read(directory);
      // A bridged Codex call keeps its ordinary digest for receipts and a separate
      // verified digest for the bounded launch. Never replace the receipt identity.
      const matchesBounded = agentId === "codex-cli" && !record.executionCwd && !!(record.codexProof ?? record.codexEnrollmentGuard)
        && !!record.codexBoundedHash && (record.codexBoundedHash === configHash || matchesLegacy?.(record.codexBoundedHash) === true);
      if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId || record.agentId !== agentId
        || record.state !== "blocked" || !record.initialized || record.pending || !record.lastAttemptId || !record.configHash || record.executionCwd !== executionCwd
        || !(matchesBounded || matchesStrictConfig(record, configHash, matchesLegacy, matchesRefresh))) return false;
      const cwd = record.executionCwd ?? roomDirectory(directory, [record.cwdName ?? "cwd"]);
      const binding = { key, directory, cwd: realpathSync(cwd), epoch: record.epoch, sessionId: record.sessionId };
      this.bound(binding);
      if (!verify(record.lastAttemptId, binding, record.configHash)) return false;
      record.state = "ready";
      this.write(directory, record);
      return true;
    });
  }
  async settle(claim: RoomMemberSessionClaim, outcome: "ready" | "blocked" | "unspawned", verifiedEnrollment?: CodexBindingProof): Promise<void> {
    await withRoomTransaction(claim.directory, () => {
      const record = this.bound(claim);
      if (record.state !== "pending" || record.pending?.token !== claim.token || record.pending.attemptId !== claim.attemptId) throw new RoomCommandError("成员会话提交 epoch 或所有权已变化");
      record.state = outcome === "unspawned" ? record.initialized ? "ready" : "new" : outcome;
      if (outcome === "unspawned") {
        if (!record.initialized) record.configHash = null;
        record.stableConfigHash = claim.previousStableHash;
      }
      if (outcome === "ready") record.initialized = true;
      if (outcome !== "unspawned" && claim.boundedHash) record.codexBoundedHash = claim.boundedHash;
      if (outcome !== "unspawned" && claim.verifyEnrollment && claim.codexProof) {
        if (outcome === "ready" && sameCodexProof(claim.codexProof, verifiedEnrollment)) {
          record.codexProof = claim.codexProof;
          delete record.codexEnrollmentGuard;
        } else record.codexEnrollmentGuard = claim.codexProof; // Keep the pre-spawn fence, including across blocked-call recovery.
      }
      if (outcome !== "unspawned") record.lastAttemptId = claim.attemptId;
      record.pending = null; this.write(claim.directory, record);
    });
  }
  /** Provider-owned session IDs are recorded only after a fresh invocation
   * returns the exact ID from its structured lifecycle. Resume never rebinds. */
  async bindProviderSessionId(claim: RoomMemberSessionClaim, providerSessionId: string): Promise<RoomMemberSessionClaim> {
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(providerSessionId)) throw new RoomCommandError("成员原生会话 ID 无效");
    return withRoomTransaction(claim.directory, () => {
      const record = this.bound(claim);
      if (record.state !== "pending" || record.pending?.token !== claim.token || record.pending.attemptId !== claim.attemptId) throw new RoomCommandError("成员会话提交 epoch 或所有权已变化");
      if (claim.mode === "resume" && record.sessionId !== providerSessionId) throw new RoomCommandError("成员会话身份与原生会话不一致");
      record.sessionId = providerSessionId;
      this.write(claim.directory, record);
      return { ...claim, sessionId: providerSessionId };
    });
  }
  codexResumeCandidate(roomId: string, memberId: string, messageId: string, configHash: string) {
    const key = hash([this.workspace, roomId, memberId]), directory = roomDirectory(this.root, [key]);
    this.assertPrivateDirectory(directory);
    const record = this.read(directory);
    if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId) return null;
    const token = codexResumeToken(record, messageId, configHash);
    if (!token) return null;
    const cwd = roomDirectory(directory, [record.cwdName ?? "cwd"]);
    this.bound({ directory, key, cwd, sessionId: record.sessionId, epoch: record.epoch });
    return { token, cwd, boundedHash: record.codexBoundedHash, previousProof: record.codexEnrollmentGuard ?? record.codexProof, sessionId: record.sessionId, identity: record.cwdIdentity, hasProof: !!(record.codexProof || record.codexEnrollmentGuard) };
  }
  /** Read-only preflight. The actual claim still checks the record under its lock. */
  matchesResumeConfig(roomId: string, memberId: string, agentId: string, current: string,
    legacy?: (hash: string) => boolean, refresh?: (hash: string) => boolean, proof?: CodexBindingProof): boolean {
    const key = hash([this.workspace, roomId, memberId]);
    const directory = roomDirectory(this.root, [key]);
    this.assertPrivateDirectory(directory);
    const record = this.read(directory);
    return record.key === key && record.roomId === roomId && record.workspace === this.workspace
      && record.memberId === memberId && record.agentId === agentId && record.state === "ready" && record.initialized
      && matchesConfig(record, current, legacy, refresh, proof);
  }
  /** Read-only route selection. The actual claim and recovery recheck the binding under its lock. */
  matchesSettledConfig(roomId: string, memberId: string, agentId: string, current: string, legacy?: (hash: string) => boolean, refresh?: (hash: string) => boolean): boolean {
    const key = hash([this.workspace, roomId, memberId]), directory = path.join(this.root, key);
    if (!existsSync(directory)) return false;
    this.assertPrivateDirectory(roomDirectory(this.root, [key]));
    const record = this.read(directory);
    return record.key === key && record.workspace === this.workspace && record.roomId === roomId && record.memberId === memberId && record.agentId === agentId
      && (record.state === "ready" || record.state === "blocked") && record.initialized && !record.pending && !!record.configHash
      && matchesStrictConfig(record, current, legacy, refresh);
  }
  status(roomId: string, memberId: string): Record["state"] | null {
    const key = hash([this.workspace,roomId,memberId]), directory = path.join(this.root,key);
    if (!existsSync(directory)) return null;
    this.assertPrivateDirectory(roomDirectory(this.root,[key]));
    const record = this.read(directory);
    return record.state;
  }
  available(roomId: string, memberId: string): boolean {
    const state = this.status(roomId,memberId);
    return state !== "pending" && state !== "blocked";
  }
  inspectRecovery(roomId: string, memberId: string) {
    const key = hash([this.workspace, roomId, memberId]), directory = path.join(this.root, key);
    if (!existsSync(directory)) return { state: "missing" as const, hash: null, epoch: null, attemptId: null, owner: null };
    this.assertPrivateDirectory(roomDirectory(this.root, [key]));
    const record = this.read(directory);
    if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId) throw new RoomCommandError("成员恢复记录身份不匹配");
    return { state: record.state, hash: hash(record), epoch: record.epoch, attemptId: record.pending?.attemptId ?? record.lastAttemptId, owner: record.pending?.owner ?? null };
  }
  async replaceBlocked(roomId: string, memberId: string, raw: z.input<typeof MemberSessionRecoveryInput>, verifyStopped: (attemptId: string | null) => void) {
    const input = MemberSessionRecoveryInput.parse(raw), requestHash = hash({ roomId, memberId, ...input });
    const key = hash([this.workspace, roomId, memberId]), directory = roomDirectory(this.root, [key]);
    this.assertPrivateDirectory(directory);
    return withRoomTransaction(directory, () => {
      const auditDirectory = roomDirectory(directory, ["recovery"], true), auditFile = path.join(auditDirectory, `${input.requestId}.json`);
      const Audit = z.strictObject({ requestHash: z.string(), before: RecordSchema, after: RecordSchema, evidence: z.string(), result: z.strictObject({ epoch: z.number(), requestId: z.uuid() }) });
      let audit: z.infer<typeof Audit> | undefined;
      if (existsSync(auditFile)) audit = Audit.parse(JSON.parse(readRoomFile(auditFile).toString("utf8")));
      if (audit && audit.requestHash !== requestHash) throw new RoomCommandError("恢复请求已用于其他内容");
      const record = this.read(directory);
      if (record.key !== key || record.roomId !== roomId || record.memberId !== memberId || record.workspace !== this.workspace) throw new RoomCommandError("成员恢复记录身份不匹配");
      if (audit && record.epoch >= audit.after.epoch) {
        // A receipt remains replayable after a newer successful turn, but the
        // recorded replacement epoch may never point at a different native ID.
        if (record.epoch === audit.after.epoch && record.sessionId !== audit.after.sessionId) throw new RoomCommandError("恢复会话身份已变化");
        return audit.result;
      }
      if (hash(record) !== input.expectedHash) throw new RoomCommandError("成员会话记录已变化，请刷新核对");
      if (!["pending", "blocked", "ready"].includes(record.state)) throw new RoomCommandError("仅已有绑定且完成执行核对的成员可新建替代会话");
      if (record.pending && roomProcessOwnerIsLive(record.pending.owner)) throw new RoomCommandError("原会话持有者仍活动，不能覆盖占用");
      verifyStopped(record.pending?.attemptId ?? record.lastAttemptId);
      const epoch = record.epoch + 1, cwdName = `cwd-${epoch}`, cwd = record.executionCwd ?? roomDirectory(directory, [cwdName], true), identity = readDirectoryIdentity(cwd);
      const after: Record = audit?.after ?? { ...record, epoch, sessionId: randomUUID(), cwdName, cwdIdentity: identity, state: "new", initialized: false, configHash: null, codexBoundedHash: undefined, stableConfigHash: undefined, pending: null, lastAttemptId: null, codexProof: undefined, codexEnrollmentGuard: undefined, updatedAt: new Date().toISOString() };
      if (!sameDirectoryIdentity(after.cwdIdentity, identity)) throw new RoomCommandError("替代会话目录身份已变化");
      const result = audit?.result ?? { epoch, requestId: input.requestId };
      if (!audit && !publishRoomFile(auditFile, JSON.stringify({ requestHash, before: record, after, evidence: input.evidence, result }))) throw new RoomCommandError("恢复记录冲突");
      this.write(directory, after);
      return result;
    });
  }
  private assertPrivateDirectory(directory: string) {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new MemberSessionBindingError("NATIVE_BINDING_PERMISSIONS_CHANGED", "成员会话私有目录权限无效");
  }
  assertOwned(claim: RoomMemberSessionClaim): void {
    const record = this.bound(claim);
    if (record.state !== "pending" || record.pending?.token !== claim.token || record.pending.attemptId !== claim.attemptId) throw new RoomCommandError("成员会话调用所有权已变化");
  }
  private read(directory: string): Record {
    const file = path.join(directory, "binding.json"), stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new RoomCommandError("成员会话私有记录权限无效");
    return RecordSchema.parse(JSON.parse(readRoomFile(file).toString("utf8")));
  }
  private bound(binding: RoomMemberSessionBinding): Record {
    if (path.dirname(binding.directory) !== this.root || path.basename(binding.directory) !== binding.key) throw new RoomCommandError("成员会话记录越界");
    this.assertPrivateDirectory(this.root);
    this.assertPrivateDirectory(roomDirectory(this.root, [binding.key]));
    const record = this.read(binding.directory);
    if (record.key !== binding.key || record.epoch !== binding.epoch || record.sessionId !== binding.sessionId) throw new RoomCommandError("成员会话绑定已变化");
    const cwd = record.executionCwd ?? roomDirectory(binding.directory, [record.cwdName ?? "cwd"]);
    if (!sameDirectoryIdentity(record.cwdIdentity, readDirectoryIdentity(cwd)) || realpathSync(cwd) !== binding.cwd) throw new RoomCommandError("成员会话目录已变化");
    return record;
  }
  private write(directory: string, record: Record) {
    record.updatedAt = new Date().toISOString(); const temporary = path.join(directory, ".binding-" + randomUUID());
    writeRoomFile(temporary, JSON.stringify(RecordSchema.parse(record))); replaceRoomFile(temporary, path.join(directory, "binding.json"));
  }
}

/** Only the runtime can establish process safety. User text records why the
 * replacement was requested; it cannot serve as exit evidence. */
export class RoomMemberRecovery {
  private readonly sessions: RoomMemberSessionStore;
  constructor(private readonly service: RoomService, options: { directory?: string } = {}) {
    this.sessions = new RoomMemberSessionStore(service.store.workspace, options);
  }
  inspect(roomId: string, memberId: string) {
    const state = this.service.store.read(roomId);
    if (!state.members.some(member => member.id === memberId)) throw new RoomCommandError("成员不存在");
    const view = this.sessions.inspectRecovery(roomId, memberId);
    let canReplace = false, reason = "会话正常，无需替代";
    if (view.state === "missing") reason = "尚无绑定或原绑定已丢失；不自动新建替代，请核对原始备份与调用证据";
    else if (["pending", "blocked", "ready"].includes(view.state)) {
      try {
        if (view.owner && roomProcessOwnerIsLive(view.owner)) throw new RoomCommandError("原持有者仍活动，请先停止相关服务并核对");
        this.verifyStopped(roomId, memberId, view.attemptId);
        canReplace = true; reason = view.state === "ready" ? "原执行已退出；通常可继续复用。若配置变化或原生会话不可用，可明确创建替代会话，隐藏记忆不继承" : "已确认旧执行退出，可用本会话公开历史创建替代会话；原生隐藏记忆不会继承";
      } catch (error) { reason = error instanceof RoomCommandError ? error.message : "调用证据无法验证，暂不允许替代"; }
    }
    return { ...view, canReplace, reason, publicMessageCount: state.messages.length };
  }
  async replace(roomId: string, memberId: string, raw: z.input<typeof MemberSessionRecoveryInput> & { sharePublicHistory: boolean }) {
    if (raw.sharePublicHistory !== true) throw new RoomCommandError("需要明确批准以当前会话公开历史初始化替代会话");
    const { sharePublicHistory: _share, ...input } = raw;
    return this.sessions.replaceBlocked(roomId, memberId, input, attemptId => this.verifyStopped(roomId, memberId, attemptId));
  }
  private verifyStopped(roomId: string, memberId: string, attemptId: string | null): void {
    const state = this.service.store.read(roomId);
    if (!state.members.some(member => member.id === memberId && member.enabled)) throw new RoomCommandError("成员未启用或不存在");
    if (state.turns.some(turn => turn.memberId === memberId && (["queued", "starting", "running", "stopping"].includes(turn.state) || turn.state === "interrupted" && !turn.reconciliation))) throw new RoomCommandError("请先停止并核对该成员所有活动或中断回合");
    const turn = state.turns.find(turn => turn.attemptId === attemptId && turn.memberId === memberId);
    if (!turn) throw new RoomCommandError("缺少对应调用证据，无法确认原执行已退出");
    if (!turn.invocationRef) return; // Runner publishes its intent before spawning.
    const intent = RoomInvocationIntentSchema.parse(JSON.parse(this.service.store.readBlob(roomId, turn.invocationRef).toString("utf8")));
    if (intent.attemptId !== attemptId || intent.memberId !== memberId || intent.turnId !== turn.id) throw new RoomCommandError("调用身份不匹配");
    const result = turn.invocationResultRef ? RoomInvocationResultSchema.parse(JSON.parse(this.service.store.readBlob(roomId, turn.invocationResultRef).toString("utf8"))) : null;
    if (result && result.intentRef !== turn.invocationRef) throw new RoomCommandError("退出证据身份不匹配");
    if (result && !result.spawned && result.pid === null) return;
    const started = turn.invocationStartedRef ? RoomInvocationStartedSchema.parse(JSON.parse(this.service.store.readBlob(roomId, turn.invocationStartedRef).toString("utf8"))) : null;
    if (started && started.intentRef !== turn.invocationRef) throw new RoomCommandError("启动证据身份不匹配");
    const pid = started?.owner.pid ?? result?.pid;
    if (!pid || process.platform === "win32" || started?.owner.host !== os.hostname() || !invocationProcessGroupGone(pid)) throw new RoomCommandError("原进程组未确认退出或启动窗口未知，不能创建替代会话");
    if (!result?.closeConfirmed && !turn.reconciliation) throw new RoomCommandError("旧结果仍未核对，请先记录中断结果核对");
  }
}
