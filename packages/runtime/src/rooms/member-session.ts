import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { RoomCommandError } from "./tasks.js";
import { readRoomFile, replaceRoomFile, roomDirectory, roomProcessOwner, withRoomTransaction, writeRoomFile } from "./transactions.js";

const RecordSchema = z.strictObject({
  schemaVersion: z.literal(1), key: z.string(), workspace: z.string(), roomId: z.string(), memberId: z.string(), agentId: z.string(),
  sessionId: z.string().uuid(), epoch: z.number().int().positive(), configHash: z.string().nullable(),
  state: z.enum(["new", "ready", "pending", "blocked"]), initialized: z.boolean(),
  pending: z.strictObject({ attemptId: z.string(), token: z.string().uuid(), owner: z.object({ pid: z.number().int(), host: z.string(), start: z.string().nullable() }) }).nullable(),
  cwdIdentity: z.strictObject({ dev: z.number(), ino: z.number() }), lastAttemptId: z.string().nullable(), updatedAt: z.iso.datetime(),
});
type Record = z.infer<typeof RecordSchema>;
export interface RoomMemberSessionBinding {
  directory: string; cwd: string; key: string; sessionId: string; epoch: number;
}
export interface RoomMemberSessionClaim extends RoomMemberSessionBinding {
  mode: "fresh" | "resume"; attemptId: string; token: string;
}
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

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
  async open(roomId: string, memberId: string, agentId: string, priorBinding: boolean): Promise<RoomMemberSessionBinding> {
    const key = hash([this.workspace, roomId, memberId]), directory = roomDirectory(this.root, [key], true);
    this.assertPrivateDirectory(directory);
    return withRoomTransaction(directory, () => {
      const file = path.join(directory, "binding.json");
      let record: Record;
      if (!existsSync(file)) {
        if (priorBinding) throw new RoomCommandError("成员会话绑定丢失；请核对会话记录；当前不能自动继续或新建会话");
        const identity = lstatSync(roomDirectory(directory,["cwd"],true));
        record = { cwdIdentity: { dev: identity.dev, ino: identity.ino }, schemaVersion: 1, key, workspace: this.workspace, roomId, memberId, agentId, sessionId: randomUUID(), epoch: 1, configHash: null, state: "new", initialized: false, pending: null, lastAttemptId: null, updatedAt: new Date().toISOString() };
        writeRoomFile(file, JSON.stringify(record));
      } else record = this.read(directory);
      if (record.key !== key || record.workspace !== this.workspace || record.roomId !== roomId || record.memberId !== memberId || record.agentId !== agentId) throw new RoomCommandError("成员 Agent 或会话绑定配置不匹配；请核对会话记录；当前不能自动继续");
      if (record.state === "pending" || record.state === "blocked") throw new RoomCommandError("成员会话上次调用结果未确认或已阻塞；请核对会话记录；当前不能自动继续");
      const cwd = roomDirectory(directory, ["cwd"]), identity = lstatSync(cwd);
      if (identity.dev !== record.cwdIdentity.dev || identity.ino !== record.cwdIdentity.ino) throw new RoomCommandError("成员会话目录身份已变化，当前不能自动继续");
      return { directory, cwd: realpathSync(cwd), key, sessionId: record.sessionId, epoch: record.epoch };
    });
  }
  async claim(binding: RoomMemberSessionBinding, attemptId: string, configHash: string): Promise<RoomMemberSessionClaim> {
    return withRoomTransaction(binding.directory, () => {
      const record = this.bound(binding);
      if (record.state === "pending") throw new RoomCommandError("成员会话已有占用，结果未确认；不能重复调用");
      if (record.state === "blocked") throw new RoomCommandError("成员会话已阻塞，请核对会话记录；当前不能自动继续");
      if (record.configHash && record.configHash !== configHash) throw new RoomCommandError("成员会话配置已变化；请重新验证并明确处理已有会话");
      if (record.lastAttemptId === attemptId) throw new RoomCommandError("该成员会话 attempt 已消费，不能重复调用");
      const token = randomUUID(), mode = record.initialized ? "resume" : "fresh";
      record.configHash = configHash; record.state = "pending"; record.pending = { attemptId, token, owner: roomProcessOwner() };
      this.write(binding.directory, record);
      return { ...binding, mode, attemptId, token };
    });
  }
  async settle(claim: RoomMemberSessionClaim, outcome: "ready" | "blocked" | "unspawned"): Promise<void> {
    await withRoomTransaction(claim.directory, () => {
      const record = this.bound(claim);
      if (record.state !== "pending" || record.pending?.token !== claim.token || record.pending.attemptId !== claim.attemptId) throw new RoomCommandError("成员会话提交 epoch 或所有权已变化");
      record.state = outcome === "unspawned" ? record.initialized ? "ready" : "new" : outcome;
      if (outcome === "unspawned" && !record.initialized) record.configHash = null;
      if (outcome === "ready") record.initialized = true;
      if (outcome !== "unspawned") record.lastAttemptId = claim.attemptId;
      record.pending = null; this.write(claim.directory, record);
    });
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
  private assertPrivateDirectory(directory: string) {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new RoomCommandError("成员会话私有目录权限无效");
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
    const cwd = roomDirectory(binding.directory, ["cwd"]), stat = lstatSync(cwd);
    if (stat.dev !== record.cwdIdentity.dev || stat.ino !== record.cwdIdentity.ino || realpathSync(cwd) !== binding.cwd) throw new RoomCommandError("成员会话目录已变化");
    return record;
  }
  private write(directory: string, record: Record) {
    record.updatedAt = new Date().toISOString(); const temporary = path.join(directory, ".binding-" + randomUUID());
    writeRoomFile(temporary, JSON.stringify(RecordSchema.parse(record))); replaceRoomFile(temporary, path.join(directory, "binding.json"));
  }
}
