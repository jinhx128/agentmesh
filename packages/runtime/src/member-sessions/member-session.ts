import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { RoomCommandError } from "./tasks.js";
import type { RoomService } from "./service.js";
import { RoomInvocationIntentSchema, RoomInvocationResultSchema, RoomInvocationStartedSchema } from "../invocations/room.js";
import { invocationProcessGroupGone } from "../invocations/process.js";
import { publishStorageFile, readStorageFile, replaceStorageFile, storageDirectory, processOwner, processOwnerIsLive, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";
import { readDirectoryIdentity, sameDirectoryIdentity } from '../workspaces/identity.js';
import { migrateDeliveryReceipt } from "./delivery-receipt.js";

/** Readable name of a route-identity part (see the provider's routeParts()), for change reports. */
export function describeConfigPart(key: string): string {
  if (key.startsWith("env:")) return `环境变量 ${key.slice(4)}`;
  const detail = /^file:(.+)#(.+)$/.exec(key);
  if (detail) return `配置文件 ${path.basename(detail[1])} · ${detail[2]}`;
  if (key.startsWith("file:")) return `配置文件 ${path.basename(key.slice(5))}`;
  return ({ tool: "工具", model: "模型" } as { [key: string]: string })[key] ?? key;
}
export interface RouteConfigView { parts?: { [key: string]: string }; details?: { [key: string]: string } }
const hasDetail = (details: { [key: string]: string } | undefined, part: string) =>
  !!details && Object.keys(details).some(key => key.startsWith(part + "#"));
const changedKeys = (before: { [key: string]: string } | undefined, after: { [key: string]: string } | undefined) =>
  before && after ? [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]) : [];
/** Parts whose hashes differ, including added and removed ones. With per-key details, a changed
 * settings file is named by its routing keys instead of the whole file. */
export function changedConfigParts(before: RouteConfigView | undefined, after: RouteConfigView | undefined): string[] | undefined {
  if (!before?.parts || !after?.parts) return undefined;
  // Both sides must carry details; an old record without them is reported at file level, never
  // as if every key it lacks had just been added.
  const detailed = before.details !== undefined && after.details !== undefined;
  const beforeDetails = detailed ? before.details! : {}, afterDetails = detailed ? after.details! : {};
  const suffix = (key: string, old: { [key: string]: string }, next: { [key: string]: string }) =>
    old[key] === undefined ? "（新增）" : next[key] === undefined ? "（移除）" : "";
  const out = new Set<string>();
  if (detailed) for (const key of changedKeys(beforeDetails, afterDetails).sort()) out.add(describeConfigPart(key) + suffix(key, beforeDetails, afterDetails));
  for (const key of changedKeys(before.parts, after.parts).sort()) {
    if (detailed && (hasDetail(beforeDetails, key) || hasDetail(afterDetails, key))) continue;
    out.add(describeConfigPart(key) + suffix(key, before.parts, after.parts));
  }
  return [...out];
}
/** All routing keys are detailed on both sides and identical: only their order in the file changed. */
function orderOnlyChange(beforeParts: RouteConfigView["parts"], beforeDetails: RouteConfigView["details"],
  afterParts: RouteConfigView["parts"], afterDetails: RouteConfigView["details"]): boolean {
  if (!beforeParts || !afterParts || !beforeDetails || !afterDetails) return false;
  const keys = new Set([...Object.keys(beforeDetails), ...Object.keys(afterDetails)]);
  if (!keys.size || keys.size !== Object.keys(beforeDetails).length || keys.size !== Object.keys(afterDetails).length
    || [...keys].some(key => beforeDetails[key] !== afterDetails[key])) return false;
  const parts = changedKeys(beforeParts, afterParts);
  return parts.length > 0 && parts.every(key => key.startsWith("file:") && hasDetail(beforeDetails, key) && hasDetail(afterDetails, key));
}
/** A name that carries a credential rather than a service address or account. Region, project,
 * profile, endpoint and base URL select where the call goes; keys and tokens only authenticate it. */
const addressName = /(?:BASE_URL|API_BASE|ENDPOINT|HOST|REGION|PROJECT|PROFILE|CREDENTIALS)$/;
const credentialName = (name: string) => name === "AWS_BEARER_TOKEN_BEDROCK"
  || (!addressName.test(name) && /(?:KEY|TOKEN|SECRET|PASSWORD)(?:_ID)?$/.test(name));
const credentialDetail = (key: string) => {
  const leaf = /^file:.*#(.+)$/.exec(key)?.[1];
  if (!leaf) return false;
  if (leaf === "apiKeyHelper" || leaf === "awsAuthRefresh" || leaf === "awsCredentialExport") return true;
  const env = /^env\.(.+)$/.exec(leaf);
  return !!env && credentialName(env[1]);
};
const credentialPart = (key: string) => key === "model" || (key.startsWith("env:") && credentialName(key.slice(4)));
/** The same service address and account, with only credentials or the model changed. */
function credentialsOnly(before: RouteConfigView | undefined, after: RouteConfigView | undefined): boolean {
  if (!before?.parts || !before.details || !after?.parts || !after.details || before.parts.tool !== after.parts.tool) return false;
  const parts = changedKeys(before.parts, after.parts).filter(key => !(key.startsWith("file:") && (hasDetail(before.details, key) || hasDetail(after.details, key))));
  const details = changedKeys(before.details, after.details);
  return (parts.length > 0 || details.length > 0) && parts.every(credentialPart) && details.every(credentialDetail);
}
const sameTool = (before: RouteConfigView["parts"], after: RouteConfigView["parts"]) => !!before && !!after && before.tool === after.tool;
/** safe: the same service address and account (or only key order changed). all: anything but the tool. */
export type BindingRebindMode = "safe" | "all";
export interface RouteConfig { hash: string; parts?: { [key: string]: string }; details?: { [key: string]: string } }
const RecordSchema = z.strictObject({
  schemaVersion: z.literal(1), key: z.string(), workspace: z.string(), roomId: z.string(), memberId: z.string(), agentId: z.string(),
  sessionId: z.string().trim().min(8).max(200), epoch: z.number().int().positive(),
  contextGeneration: z.number().int().positive().optional(),
  /** Route identity the native session is bound to; null until its first spawned call. */
  configHash: z.string().nullable(),
  /** Hashes of each route-identity part behind configHash, so a mismatch can name what changed. Never values. */
  configParts: z.record(z.string(), z.string().regex(/^[0-9a-f]{16}$/)).optional(),
  state: z.enum(["new", "ready", "pending", "blocked"]), initialized: z.boolean(),
  pending: z.strictObject({ attemptId: z.string(), token: z.string().uuid(), owner: z.object({ pid: z.number().int(), host: z.string(), start: z.string().nullable() }) }).nullable(),
  cwdIdentity: z.strictObject({ dev: z.number(), ino: z.number(), volumeId: z.string().uuid().optional(), birthtimeMs: z.number().positive().optional() }), lastAttemptId: z.string().nullable(), updatedAt: z.iso.datetime(),
  cwdName: z.string().regex(/^cwd(?:-[1-9][0-9]*)?$/).optional(),
  executionCwd: z.string().optional(),
});
type Record = z.infer<typeof RecordSchema>;
/** Per-key route hashes kept beside binding.json, so older readers of binding.json keep working. */
const DetailSchema = z.strictObject({
  schemaVersion: z.literal(1), key: z.string(), epoch: z.number().int().positive(), configHash: z.string().regex(/^[a-f0-9]{64}$/),
  details: z.record(z.string(), z.string().regex(/^[0-9a-f]{16}$/)),
});
/** A native session keeps exactly the route it was first used with, unless the change is accepted
 * as a continuation (same address and account, or the conversation's rebind switch is on). */
function matchesConfig(record: Record, current: string) {
  return record.configHash === null || record.configHash === current;
}
export interface RoomMemberSessionBinding {
  directory: string; cwd: string; key: string; sessionId: string; epoch: number;
}
export interface RoomMemberSessionClaim extends RoomMemberSessionBinding {
  /** The route identity delivery receipts and invocation evidence are scoped to. */
  receiptConfigHash: string;
  mode: "fresh" | "resume"; attemptId: string; token: string;
  /** The route changed but the conversation continued the session; `changed` names the parts. */
  rebound?: boolean; changed?: string[];
  contextGeneration?: number;
  allowSessionRebind?: boolean;
}
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
export const MemberSessionRecoveryInput = z.strictObject({ expectedHash: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.uuid(), evidence: z.string().trim().min(1).max(2000) });
export class MemberSessionBindingError extends RoomCommandError {
  constructor(readonly code: "NATIVE_BINDING_MISSING" | "NATIVE_BINDING_BLOCKED" | "NATIVE_BINDING_CONFIG_CHANGED" | "NATIVE_BINDING_IDENTITY_CHANGED" | "NATIVE_BINDING_PERMISSIONS_CHANGED", message: string, readonly bindingChanges?: string[]) { super(message); }
}

/** Native IDs stay in this private registry, never in Room snapshots or blobs.
 * A pending record is a durable fence, not a lease that expires with time. */
export class RoomMemberSessionStore {
  private readonly root: string;
  readonly workspace: string;
  constructor(workspace: string, options: { directory?: string } = {}) {
    this.workspace = realpathSync(workspace);
    this.root = options.directory ? realpathSync(options.directory) : storageDirectory(realpathSync(os.homedir()), [".local", "share", "agentmesh", "room-member-sessions"], true);
    this.assertPrivateDirectory(this.root);
  }
  async open(roomId: string, memberId: string, agentId: string, priorBinding: boolean, executionCwd?: string): Promise<RoomMemberSessionBinding> {
    const key = hash([this.workspace, roomId, memberId]), directory = storageDirectory(this.root, [key], true);
    this.assertPrivateDirectory(directory);
    return withStorageTransaction(directory, () => {
      const file = path.join(directory, "binding.json");
      let record: Record;
      if (!existsSync(file)) {
        if (priorBinding) throw new MemberSessionBindingError("NATIVE_BINDING_MISSING", "成员会话绑定丢失；请核对会话记录；当前不能自动继续或新建会话");
        const identity = readDirectoryIdentity(executionCwd ? realpathSync(executionCwd) : storageDirectory(directory,["cwd"],true));
        record = { cwdIdentity: identity, schemaVersion: 1, key, workspace: this.workspace, roomId, memberId, agentId, sessionId: randomUUID(), epoch: 1, configHash: null, state: "new", initialized: false, pending: null, lastAttemptId: null, updatedAt: new Date().toISOString() };
        if(executionCwd)record.executionCwd=realpathSync(executionCwd);
        writeStorageFile(file, JSON.stringify(record));
      } else record = this.read(directory);
      if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId || record.agentId !== agentId) throw new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "成员 Agent 或会话绑定配置不匹配；请核对会话记录；当前不能自动继续");
      if (record.state === "pending" || record.state === "blocked") throw new MemberSessionBindingError("NATIVE_BINDING_BLOCKED", "成员会话上次调用结果未确认或已阻塞；请核对会话记录；当前不能自动继续");
      if(record.executionCwd!==executionCwd)throw new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "执行根绑定已变化");
      const cwd = record.executionCwd ?? storageDirectory(directory, [record.cwdName ?? "cwd"]), identity = readDirectoryIdentity(cwd);
      if (!sameDirectoryIdentity(record.cwdIdentity, identity)) throw new MemberSessionBindingError("NATIVE_BINDING_IDENTITY_CHANGED", "成员会话目录身份已变化，当前不能自动继续");
      return { directory, cwd: realpathSync(cwd), key, sessionId: record.sessionId, epoch: record.epoch };
    });
  }
  /** Reserves the native session for one call. A route that changed to a different service address
   * or account is refused unless the conversation chose to continue; credentials and key order
   * alone keep the session. A replacement epoch remains the explicit way to start over. */
  async claim(binding: RoomMemberSessionBinding, attemptId: string, route: string | RouteConfig, rebind: BindingRebindMode = "safe",
    options: { contextGeneration?: number; allowSessionRebind?: boolean } = {}): Promise<RoomMemberSessionClaim> {
    const configHash = typeof route === "string" ? route : route.hash;
    const parts = typeof route === "string" ? undefined : route.parts;
    const details = typeof route === "string" ? undefined : route.details;
    return withStorageTransaction(binding.directory, () => {
      const record = this.bound(binding);
      if (record.state === "pending") throw new MemberSessionBindingError("NATIVE_BINDING_BLOCKED", "成员会话已有占用，结果未确认；不能重复调用");
      if (record.state === "blocked") throw new MemberSessionBindingError("NATIVE_BINDING_BLOCKED", "成员会话已阻塞，请核对会话记录；当前不能自动继续");
      const previousHash = record.configHash, previousDetails = previousHash ? this.readDetail(binding.directory, record.key, record.epoch, previousHash) : undefined;
      const before = { parts: record.configParts, details: previousDetails }, after = { parts, details };
      const accepted = matchesConfig(record, configHash) || orderOnlyChange(record.configParts, previousDetails, parts, details)
        || rebind === "all" && sameTool(record.configParts, parts) || credentialsOnly(before, after);
      if (!accepted) throw new MemberSessionBindingError("NATIVE_BINDING_CONFIG_CHANGED", "成员会话的服务配置已变化", changedConfigParts(before, after));
      if (record.lastAttemptId === attemptId) throw new RoomCommandError("该成员会话 attempt 已消费，不能重复调用");
      const rebound = !matchesConfig(record, configHash) && previousHash !== null;
      const changes = rebound ? changedConfigParts(before, after) : undefined;
      const token = randomUUID(), mode = record.initialized ? "resume" : "fresh";
      record.configHash = configHash;
      if (parts) record.configParts = parts;
      record.state = "pending"; record.pending = { attemptId, token, owner: processOwner() };
      this.write(binding.directory, record);
      if (details) this.writeDetail(binding.directory, record.key, record.epoch, configHash, details);
      // The receipt earned under the old route still describes this same native session.
      if (rebound && previousHash) try {
        migrateDeliveryReceipt(binding.directory, { key: binding.key, epoch: record.epoch, sessionId: record.sessionId,
          ...(record.contextGeneration ? { contextGeneration: record.contextGeneration } : {}) }, previousHash, configHash);
      } catch { /* A stale receipt only re-sends context; it never blocks the call. */ }
      if (options.contextGeneration) record.contextGeneration = options.contextGeneration;
      this.write(binding.directory, record);
      return { ...binding, mode, attemptId, token, receiptConfigHash: configHash, ...(options.contextGeneration ? { contextGeneration: options.contextGeneration } : {}),
        ...(options.allowSessionRebind ? { allowSessionRebind: true } : {}), ...(rebound ? { rebound: true, changed: changes ?? [] } : {}) };
    });
  }
  /** Recovery of a settled call with caller-verified exit and identity. Never releases a pending
   * owner, changes native identity, or recovers a first turn without its native ID. */
  async recoverVerifiedStopped(roomId: string, memberId: string, agentId: string, configHash: string, executionCwd: string | undefined,
    verify: (attemptId: string, binding: RoomMemberSessionBinding, receiptConfigHash: string) => boolean): Promise<boolean> {
    const key = hash([this.workspace, roomId, memberId]), directory = path.join(this.root, key);
    if (!existsSync(directory)) return false;
    this.assertPrivateDirectory(storageDirectory(this.root, [key]));
    return withStorageTransaction(directory, () => {
      const record = this.read(directory);
      if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId || record.agentId !== agentId
        || record.state !== "blocked" || !record.initialized || record.pending || !record.lastAttemptId || !record.configHash || record.executionCwd !== executionCwd
        || record.configHash !== configHash) return false;
      const cwd = record.executionCwd ?? storageDirectory(directory, [record.cwdName ?? "cwd"]);
      const binding = { key, directory, cwd: realpathSync(cwd), epoch: record.epoch, sessionId: record.sessionId };
      this.bound(binding);
      if (!verify(record.lastAttemptId, binding, record.configHash)) return false;
      record.state = "ready";
      this.write(directory, record);
      return true;
    });
  }
  async settle(claim: RoomMemberSessionClaim, outcome: "ready" | "blocked" | "unspawned"): Promise<void> {
    await withStorageTransaction(claim.directory, () => {
      const record = this.bound(claim);
      if (record.state !== "pending" || record.pending?.token !== claim.token || record.pending.attemptId !== claim.attemptId) throw new RoomCommandError("成员会话提交 epoch 或所有权已变化");
      record.state = outcome === "unspawned" ? record.initialized ? "ready" : "new" : outcome;
      // Nothing reached the provider: an unused session is not bound to this route yet.
      if (outcome === "unspawned" && !record.initialized) { record.configHash = null; delete record.configParts; this.removeDetail(claim.directory); }
      if (outcome === "ready") record.initialized = true;
      if (outcome !== "unspawned") record.lastAttemptId = claim.attemptId;
      record.pending = null; this.write(claim.directory, record);
    });
  }
  /** Provider-owned session IDs are recorded only after a fresh invocation
   * returns the exact ID from its structured lifecycle. Resume never rebinds. */
  async bindProviderSessionId(claim: RoomMemberSessionClaim, providerSessionId: string): Promise<RoomMemberSessionClaim> {
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(providerSessionId)) throw new RoomCommandError("成员原生会话 ID 无效");
    return withStorageTransaction(claim.directory, () => {
      const record = this.bound(claim);
      if (record.state !== "pending" || record.pending?.token !== claim.token || record.pending.attemptId !== claim.attemptId) throw new RoomCommandError("成员会话提交 epoch 或所有权已变化");
      if (claim.mode === "resume" && record.sessionId !== providerSessionId && claim.allowSessionRebind !== true) throw new RoomCommandError("成员会话身份与原生会话不一致");
      record.sessionId = providerSessionId;
      if (claim.contextGeneration) record.contextGeneration = claim.contextGeneration;
      this.write(claim.directory, record);
      return { ...claim, sessionId: providerSessionId };
    });
  }
  /** Read-only preflight: whether a call with this route would be accepted, and if not what differs.
   * The claim rechecks under its lock. */
  inspectConfig(roomId: string, memberId: string, agentId: string, route: string | RouteConfig, rebind: BindingRebindMode = "safe"): { accepted: boolean; changes?: string[]; rebound?: boolean } {
    const key = hash([this.workspace, roomId, memberId]), directory = path.join(this.root, key);
    if (!existsSync(directory)) return { accepted: true };
    this.assertPrivateDirectory(storageDirectory(this.root, [key]));
    const record = this.read(directory);
    if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId || record.agentId !== agentId) return { accepted: false };
    const configHash = typeof route === "string" ? route : route.hash;
    if (matchesConfig(record, configHash)) return { accepted: true };
    const previousDetails = record.configHash ? this.readDetail(directory, record.key, record.epoch, record.configHash) : undefined;
    const parts = typeof route === "string" ? undefined : route.parts, details = typeof route === "string" ? undefined : route.details;
    const accepted = orderOnlyChange(record.configParts, previousDetails, parts, details) || rebind === "all" && sameTool(record.configParts, parts)
      || credentialsOnly({ parts: record.configParts, details: previousDetails }, { parts, details });
    return accepted ? { accepted: true, rebound: record.configHash !== null }
      : { accepted: false, changes: changedConfigParts({ parts: record.configParts, details: previousDetails }, { parts, details }) };
  }
  status(roomId: string, memberId: string): Record["state"] | null {
    const key = hash([this.workspace,roomId,memberId]), directory = path.join(this.root,key);
    if (!existsSync(directory)) return null;
    this.assertPrivateDirectory(storageDirectory(this.root,[key]));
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
    this.assertPrivateDirectory(storageDirectory(this.root, [key]));
    const record = this.read(directory);
    if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId) throw new RoomCommandError("成员恢复记录身份不匹配");
    return { state: record.state, hash: hash(record), epoch: record.epoch, attemptId: record.pending?.attemptId ?? record.lastAttemptId, owner: record.pending?.owner ?? null };
  }
  async replaceBlocked(roomId: string, memberId: string, raw: z.input<typeof MemberSessionRecoveryInput>, verifyStopped: (attemptId: string | null) => void) {
    const input = MemberSessionRecoveryInput.parse(raw), requestHash = hash({ roomId, memberId, ...input });
    const key = hash([this.workspace, roomId, memberId]), directory = storageDirectory(this.root, [key]);
    this.assertPrivateDirectory(directory);
    return withStorageTransaction(directory, () => {
      const auditDirectory = storageDirectory(directory, ["recovery"], true), auditFile = path.join(auditDirectory, `${input.requestId}.json`);
      const Audit = z.strictObject({ requestHash: z.string(), before: RecordSchema, after: RecordSchema, evidence: z.string(), result: z.strictObject({ epoch: z.number(), requestId: z.uuid() }) });
      let audit: z.infer<typeof Audit> | undefined;
      if (existsSync(auditFile)) audit = Audit.parse(JSON.parse(readStorageFile(auditFile).toString("utf8")));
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
      if (record.pending && processOwnerIsLive(record.pending.owner)) throw new RoomCommandError("原会话持有者仍活动，不能覆盖占用");
      verifyStopped(record.pending?.attemptId ?? record.lastAttemptId);
      const epoch = record.epoch + 1, cwdName = `cwd-${epoch}`, cwd = record.executionCwd ?? storageDirectory(directory, [cwdName], true), identity = readDirectoryIdentity(cwd);
      const after: Record = audit?.after ?? { ...record, epoch, sessionId: randomUUID(), cwdName, cwdIdentity: identity, state: "new", initialized: false, configHash: null, configParts: undefined, pending: null, lastAttemptId: null, updatedAt: new Date().toISOString() };
      if (!sameDirectoryIdentity(after.cwdIdentity, identity)) throw new RoomCommandError("替代会话目录身份已变化");
      const result = audit?.result ?? { epoch, requestId: input.requestId };
      if (!audit && !publishStorageFile(auditFile, JSON.stringify({ requestHash, before: record, after, evidence: input.evidence, result }))) throw new RoomCommandError("恢复记录冲突");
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
  private detailFile(directory: string) { return path.join(directory, "route-detail.json"); }
  /** Detail hashes only help name a change; a missing companion falls back to the file-level part. */
  private readDetail(directory: string, key: string, epoch: number, configHash: string): { [key: string]: string } | undefined {
    try {
      const parsed = DetailSchema.parse(JSON.parse(readStorageFile(this.detailFile(directory)).toString("utf8")));
      return parsed.key === key && parsed.epoch === epoch && parsed.configHash === configHash ? parsed.details : undefined;
    } catch { return undefined; }
  }
  private writeDetail(directory: string, key: string, epoch: number, configHash: string, details: { [key: string]: string }) {
    try {
      const temporary = path.join(directory, ".detail-" + randomUUID());
      writeStorageFile(temporary, JSON.stringify(DetailSchema.parse({ schemaVersion: 1, key, epoch, configHash, details })));
      replaceStorageFile(temporary, this.detailFile(directory));
    } catch { /* Diagnostics only: the binding remains valid without it. */ }
  }
  private removeDetail(directory: string) { try { unlinkSync(this.detailFile(directory)); } catch { /* already gone */ } }
  private read(directory: string): Record {
    const file = path.join(directory, "binding.json"), stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new RoomCommandError("成员会话私有记录权限无效");
    return RecordSchema.parse(JSON.parse(readStorageFile(file).toString("utf8")));
  }
  private bound(binding: RoomMemberSessionBinding): Record {
    if (path.dirname(binding.directory) !== this.root || path.basename(binding.directory) !== binding.key) throw new RoomCommandError("成员会话记录越界");
    this.assertPrivateDirectory(this.root);
    this.assertPrivateDirectory(storageDirectory(this.root, [binding.key]));
    const record = this.read(binding.directory);
    if (record.key !== binding.key || record.epoch !== binding.epoch || record.sessionId !== binding.sessionId) throw new RoomCommandError("成员会话绑定已变化");
    const cwd = record.executionCwd ?? storageDirectory(binding.directory, [record.cwdName ?? "cwd"]);
    if (!sameDirectoryIdentity(record.cwdIdentity, readDirectoryIdentity(cwd)) || realpathSync(cwd) !== binding.cwd) throw new RoomCommandError("成员会话目录已变化");
    return record;
  }
  private write(directory: string, record: Record) {
    record.updatedAt = new Date().toISOString(); const temporary = path.join(directory, ".binding-" + randomUUID());
    writeStorageFile(temporary, JSON.stringify(RecordSchema.parse(record))); replaceStorageFile(temporary, path.join(directory, "binding.json"));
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
        if (view.owner && processOwnerIsLive(view.owner)) throw new RoomCommandError("原持有者仍活动，请先停止相关服务并核对");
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
