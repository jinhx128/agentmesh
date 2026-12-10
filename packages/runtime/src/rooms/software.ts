import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import path from "node:path";
import { RoomArtifactVersionSchema, RoomExecutionRefSchema, roomControlBlocksWork, roomExecutionIsUnresolved, type RoomExecutionRef, type RoomState } from "@agentmesh/core";
import { runWorkspaceCheck, WorkspaceCheckRegistrationSchema, WorkspaceCheckResultSchema, type WorkspaceCheckRegistration } from "../invocations/workspace-check.js";
import { WorkspaceCheckpointService, type WorkspaceCheckpoint } from "../invocations/workspace-checkpoint.js";
import { captureExecutionBoundary } from "../invocations/execution-boundary.js";
import { refreshRoomSourceImpacts } from "../member-sessions/context-sources.js";
import { captureWorkspaceSnapshot } from "../invocations/workspace-snapshot.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { RoomService } from "../member-sessions/service.js";
import { publishStorageFile, readStorageFile, storageDirectory } from "../fs/transactions.js";
import { RoomCommandError, activeRoomTurn } from "../member-sessions/tasks.js";
import { consumeRoomGrant } from "../member-sessions/decisions.js";
import { settleRoomControls } from "../member-sessions/controls.js";
import { redactRoomContext } from "../member-sessions/context.js";
import { roomGoalElapsedMs } from "../member-sessions/budget.js";
import type { RoomEventDraft } from "../member-sessions/store.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bytesHash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const MAX_REPORT = 128 * 1024;
const safeId = (id: string) => { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(id)) throw new RoomCommandError("检查注册标识无效"); return id; };
type CheckInput = { executionId: string; registeredCheckId: string; idempotencyKey: string };

/** Host-only entry points. A check uses no provider budget; unresolved execution
 * references serialize it with all other work for its task and owner. */
export class RoomSoftwareService {
  private jobs = new Map<string, { stop(): void; result: Promise<void> }>();
  private admissions = new Set<Promise<RoomExecutionRef>>();
  private closed = false;
  lastError: string | null = null;
  constructor(readonly service: RoomService, private readonly dependencies = { runCheck: runWorkspaceCheck }) {}
  private directory() { return storageDirectory(this.service.store.workspace, [".agentmesh", "registered-checks"], true); }
  register(input: WorkspaceCheckRegistration) {
    const registration = WorkspaceCheckRegistrationSchema.parse(input), file = path.join(this.directory(), safeId(registration.id) + ".json");
    const content = JSON.stringify({ registration, contentHash: digest(registration) });
    if (!publishStorageFile(file, content) && JSON.stringify(this.registration(registration.id)) !== JSON.stringify(registration)) throw new RoomCommandError("检查注册不可替换，请使用新标识");
    return registration;
  }
  private registration(id: string) {
    const stored = JSON.parse(readStorageFile(path.join(this.directory(), safeId(id) + ".json")).toString("utf8"));
    const registration = WorkspaceCheckRegistrationSchema.parse(stored.registration);
    if (registration.id !== id || stored.contentHash !== digest(registration)) throw new RoomCommandError("检查注册内容校验失败");
    return registration;
  }
  list() { return readdirSync(this.directory()).filter(name => name.endsWith(".json")).sort().map(name => this.registration(name.slice(0, -5))); }
  private scope(state: RoomState, originalId: string, except?: string) {
    const original = state.executions.find(e => e.id === originalId), task = state.tasks.find(t => t.id === original?.taskId), goal = state.goals.find(g => g.id === task?.goalId);
    if (!original || original.kind !== "restricted" || original.state !== "succeeded" || !original.targetPath || !original.afterCheckpointId || !task || !goal || task.ownerId !== original.memberId || !state.members.some(m => m.id === original.memberId && m.enabled)) throw new RoomCommandError("需要当前负责人成功退出的目录执行和检查点");
    if (task.userPaused || this.closed || state.room.state !== "open" || state.room.currentGoalId !== goal.id || goal.state !== "active" || roomGoalElapsedMs(goal, Date.now()) >= goal.budget.activeDurationMs || ["done", "cancelled", "failed", "running"].includes(task.state) || state.controlRequests.some(r => roomControlBlocksWork(state, r, { goalId: goal.id, taskId: task.id, memberId: original.memberId })) || state.turns.some(t => (t.taskId === task.id || t.memberId === original.memberId) && (activeRoomTurn(t.state) || t.state === "queued" || t.state === "interrupted" && !t.reconciliation)) || state.executions.some(e => e.id !== except && (e.taskId === task.id || e.memberId === original.memberId) && roomExecutionIsUnresolved(e))) throw new RoomCommandError("当前任务有活动工作、控制请求或目标已暂停");
    return { original, task, goal };
  }
  check(roomId: string, input: CheckInput, options: { permits?: InvocationResourcePermits } = {}) {
    const pending = this.admit(roomId, input, options);
    this.admissions.add(pending); void pending.finally(() => this.admissions.delete(pending)).catch(() => {});
    return pending;
  }
  private async admit(roomId: string, input: CheckInput, options: { permits?: InvocationResourcePermits }) {
    if (this.closed) throw new RoomCommandError("software manager closed");
    const registration = this.registration(input.registeredCheckId);
    const reserved = await this.service.store.transact(roomId, { idempotencyKey: `software.check:${input.idempotencyKey}`, commandHash: digest(input) }, state => {
      const { original, task, goal } = this.scope(state, input.executionId);
      if (state.turns.filter(t => t.goalId === goal.id && (activeRoomTurn(t.state) || t.state === "queued" || t.state === "interrupted" && !t.reconciliation)).length + state.executions.filter(e => e.goalId === goal.id && roomExecutionIsUnresolved(e)).length >= goal.budget.maxConcurrency) throw new RoomCommandError("目标并发额度已满");
      const ref = RoomExecutionRefSchema.parse({ id: randomUUID(), kind: "check", referenceId: randomUUID(), goalId: goal.id, taskId: task.id, memberId: original.memberId, targetPath: original.targetPath, state: "reserved", beforeCheckpointId: original.afterCheckpointId, afterCheckpointId: null, resultRef: null, createdAt: new Date().toISOString(), endedAt: null });
      state.executions.push(ref); task.suspended = true; task.revision++;
      return { events: [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: ref.id, goalId: goal.id, message: "已预留注册检查，等待精确授权" }], receipt: { status: "accepted", entityId: ref.id, entityRevision: null, reason: "" } };
    });
    const ref = reserved.state.executions.find(e => e.id === reserved.receipt.entityId)!;
    if (reserved.replayed) return ref;
    const controller = new AbortController(), generation = reserved.state.goals.find(g => g.id === ref.goalId)!.generation;
    const assertScope = (state: RoomState) => {
      const scope = this.scope(state, input.executionId, ref.id), current = state.executions.find(e => e.id === ref.id);
      if (controller.signal.aborted || scope.goal.generation !== generation || !current || !["reserved", "running"].includes(current.state)) throw new RoomCommandError("检查授权范围已变化");
      return scope;
    };
    const watcher = setInterval(() => { try { assertScope(this.service.store.read(roomId)); } catch { controller.abort(); } }, 100); watcher.unref();
    const job = (async () => {
      let persisted = false;
      try {
        assertScope(this.service.store.read(roomId));
        const raw = await this.dependencies.runCheck({ workspace: this.service.store.workspace, target: ref.targetPath!, checkpointId: ref.beforeCheckpointId!, registration, signal: controller.signal, ...options, authorityPaths: [this.directory()], authorize: async () => {
          await this.service.store.transact(roomId, { idempotencyKey: `software.authorize:${ref.id}`, commandHash: digest({ ref: ref.id, registration }) }, state => {
            const { goal } = assertScope(state);
            consumeRoomGrant(state, { goalId: goal.id, memberId: ref.memberId, capability: "check.execute", object: registration.id }, Date.now());
            state.executions.find(e => e.id === ref.id)!.state = "running";
            return { events: [], receipt: { status: "accepted", entityId: ref.id, entityRevision: null, reason: "精确检查授权已消费" } };
          });
        } });
        const { beforeCheckpoint, afterCheckpoint, ...evidence } = raw;
        const result = WorkspaceCheckResultSchema.parse(evidence);
        if (result.registeredCheckId !== registration.id || result.requestedCheckpointId !== ref.beforeCheckpointId || beforeCheckpoint.id !== ref.beforeCheckpointId || result.afterCheckpointId !== (afterCheckpoint?.id ?? null)) throw new RoomCommandError("检查证据范围不一致");
        let outcome: RoomExecutionRef["state"] = result.status === "passed" ? "succeeded" : result.status === "failed" ? "failed" : "interrupted";
        try { assertScope(this.service.store.read(roomId)); } catch { outcome = "interrupted"; }
        const resultRef = this.service.store.putBlob(roomId, JSON.stringify({ ...result, beforeCheckpoint, afterCheckpoint }));
        await this.finish(roomId, ref.id, outcome, resultRef, afterCheckpoint?.id ?? null); persisted = true;
      } catch {
        await this.finish(roomId, ref.id, "interrupted", null, null); persisted = true;
      } finally { clearInterval(watcher); if (persisted) this.jobs.delete(ref.id); }
    })();
    this.jobs.set(ref.id, { stop: () => controller.abort(), result: job });
    void job.catch(() => { this.lastError = "检查证据落盘失败；保留占用与停止句柄，需要人工核对"; });
    return ref;
  }
  private async finish(roomId: string, id: string, outcome: RoomExecutionRef["state"], resultRef: string | null, afterCheckpointId: string | null) {
    return this.service.store.transact(roomId, { idempotencyKey: `software.finish:${id}`, commandHash: digest({ outcome, resultRef, afterCheckpointId }) }, state => {
      const ref = state.executions.find(e => e.id === id)!;
      if (!["reserved", "running"].includes(ref.state)) return { events: [], receipt: { status: "accepted", entityId: id, entityRevision: null, reason: "保留已结束或核对状态" } };
      Object.assign(ref, { state: outcome, resultRef, afterCheckpointId, endedAt: new Date().toISOString() });
      const task = state.tasks.find(t => t.id === ref.taskId)!; task.revision++; task.nextStep = outcome === "succeeded" ? "检查通过，等待生成文件报告和独立复核" : "检查未通过或已中断，需人工核对";
      const events: RoomEventDraft[] = [{ id: randomUUID(), type: "execution.changed", actorId: "user", entityId: id, goalId: ref.goalId, message: task.nextStep }];
      settleRoomControls(state, (type, entityId, message, goalId = null) => events.push({ id: randomUUID(), type, actorId: "user", entityId, goalId, message }));
      return { events, receipt: { status: "accepted", entityId: id, entityRevision: null, reason: "" } };
    });
  }
  private report(checkpoint: WorkspaceCheckpoint, check: { id: string; registeredCheckId: string }) {
    let totalBytes = 0;
    const files = checkpoint.snapshot.entries.filter(entry => entry.kind === "file").map(entry => {
      if (entry.bytes > MAX_REPORT || path.isAbsolute(entry.path) || entry.path.split("/").some(p => p === "..")) throw new RoomCommandError("文件过大或路径无效，无法完整复核");
      const file = path.join(checkpoint.snapshot.root.path, entry.path), fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        const stat = fstatSync(fd); if (!stat.isFile() || stat.size !== entry.bytes || stat.nlink !== 1) throw new RoomCommandError("报告文件已变化");
        bytes = Buffer.alloc(entry.bytes + 1); let count = 0, read = 0;
        do { read = readSync(fd, bytes, count, bytes.length - count, null); count += read; } while (read && count < bytes.length);
        bytes = bytes.subarray(0, count);
      } finally { closeSync(fd); }
      if (bytes.length !== entry.bytes || bytesHash(bytes) !== entry.hash) throw new RoomCommandError("报告文件哈希已变化");
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (!Buffer.from(content, "utf8").equals(bytes) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content) || redactRoomContext(content).content !== content || redactRoomContext(entry.path).content !== entry.path) throw new RoomCommandError("报告包含二进制或敏感信息，不能发布");
      const fileReport = { path: entry.path, hash: entry.hash, bytes: entry.bytes, content };
      totalBytes += Buffer.byteLength(JSON.stringify(fileReport));
      if (totalBytes > MAX_REPORT) throw new RoomCommandError("完整文件报告超过128 KiB");
      return fileReport;
    });
    const body = JSON.stringify({ schemaVersion: 1, checkpointId: checkpoint.id, registeredCheckId: check.registeredCheckId, checkResultId: check.id, checkStatus: "passed", scope: checkpoint.snapshot.scope, files }, null, 2);
    if (Buffer.byteLength(body) > MAX_REPORT || !files.length) throw new RoomCommandError("完整文件报告为空或超过128 KiB");
    return body;
  }
  async publishReport(roomId: string, input: { executionId: string; checkExecutionId: string; idempotencyKey: string }, permits = new InvocationResourcePermits()) {
    const initial = this.service.store.read(roomId), original = initial.executions.find(e => e.id === input.executionId), check = initial.executions.find(e => e.id === input.checkExecutionId);
    if (!original?.targetPath || !check?.afterCheckpointId) throw new RoomCommandError("缺少检查完成的文件检查点");
    const checkpoints = new WorkspaceCheckpointService(original.targetPath, { storageWorkspace: this.service.store.workspace, permits });
    return checkpoints.withCurrent(check.afterCheckpointId, async checkpoint => {
      const boundary = captureExecutionBoundary({ target: original.targetPath!, authorityPaths: [storageDirectory(this.service.store.workspace, [".agentmesh"]), permits.directory] });
      const assertBoundary = () => { boundary.assertCurrent(); if (readdirSync(original.targetPath!).some(name => name.toLowerCase() === ".agentmesh")) throw new RoomCommandError("报告目录含保留运行时元数据"); };
      assertBoundary();
      const applied = await this.service.store.transact(roomId, { idempotencyKey: `software.report:${input.idempotencyKey}`, commandHash: digest(input) }, state => {
        const { original: current, task, goal } = this.scope(state, input.executionId), checked = state.executions.find(e => e.id === input.checkExecutionId);
        if (!task.reviewerId || task.reviewerId === task.ownerId || !state.members.some(m => m.id === task.reviewerId && m.enabled) || task.waitingOn.length || task.dependsOn.some(id => !state.tasks.some(d => d.id === id && (!!d.waiver || d.state === "done" && !d.stale)))) throw new RoomCommandError("需要可用的独立复核者且依赖已完成");
        if (!checked || checked.kind !== "check" || checked.state !== "succeeded" || checked.taskId !== task.id || checked.memberId !== task.ownerId || checked.targetPath !== current.targetPath || checked.beforeCheckpointId !== current.afterCheckpointId || checked.afterCheckpointId !== checkpoint.id || !checked.resultRef) throw new RoomCommandError("检查结果与执行检查点不匹配");
        const stored = JSON.parse(this.service.store.readBlob(roomId, checked.resultRef).toString("utf8")), { beforeCheckpoint, afterCheckpoint, ...raw } = stored;
        const result = WorkspaceCheckResultSchema.parse(raw);
        if (result.status !== "passed" || result.requestedCheckpointId !== current.afterCheckpointId || result.afterCheckpointId !== checkpoint.id || beforeCheckpoint.id !== current.afterCheckpointId || afterCheckpoint.id !== checkpoint.id) throw new RoomCommandError("检查成功证据无效");
        const prior = state.artifactVersions.find(v => v.executionBinding?.executionId === current.id && v.executionBinding?.checkResultRef === checked.resultRef);
        if (prior) return { events: [], receipt: { status: "accepted", entityId: prior.id, entityRevision: null, reason: "已有同一检查报告" } };
        assertBoundary();
        const body = this.report(checkpoint, result);
        assertBoundary();
        // Verify the whole tree again after reading every body, before commit.
        if (captureWorkspaceSnapshot(current.targetPath!).fingerprint !== checkpoint.snapshot.fingerprint) throw new RoomCommandError("报告读取期间文件已变化");
        const previousReport = [...state.artifactVersions].reverse().find(v => v.taskId === task.id && v.executionBinding && !v.branch);
        const bodyRef = this.service.store.putBlob(roomId, body), version = RoomArtifactVersionSchema.parse({ id: randomUUID(), artifactId: previousReport?.artifactId ?? randomUUID(), goalId: goal.id, taskId: task.id, authorId: "user", turnId: null, contextSnapshotId: null, baseVersion: previousReport?.id ?? null, branch: false, title: "已验证文件报告", format: "json", bodyRef, contentHash: bodyRef, sourceRefs: [], stale: false, executionStatus: "verified_files", containsExampleCode: false, executionBinding: { executionId: current.id, targetPath: current.targetPath, checkpointId: checkpoint.id, checkId: result.id, checkResultRef: checked.resultRef } });
        for (const old of state.artifactVersions.filter(v => v.taskId === task.id && v.executionBinding)) { old.stale = true; for (const review of state.reviews.filter(r => r.artifactVersionId === old.id)) review.stale = true; }
        state.artifactVersions.push(version);
        if (task.executionRequest && state.receipts.some(r => r.actionId === `execution.start:auto-${task.executionRequest!.id}` && r.entityId === current.id)) delete task.executionRequest;
        refreshRoomSourceImpacts(state); task.suspended = false; task.state = "in_review"; task.revision++; task.nextStep = "完整文件报告已生成，等待独立复核";
        return { events: [{ id: randomUUID(), type: "artifact.in_review", actorId: "user", entityId: version.id, goalId: goal.id, message: task.nextStep }], receipt: { status: "accepted", entityId: version.id, entityRevision: null, reason: "" } };
      });
      return applied.state.artifactVersions.find(v => v.id === applied.receipt.entityId)!;
    });
  }
  async stop(id: string) { const job = this.jobs.get(id); if (!job) throw new RoomCommandError("检查不属于当前服务，请先核对原进程"); job.stop(); await job.result; }
  async close() { this.closed = true; for (const job of this.jobs.values()) job.stop(); await Promise.allSettled([...this.admissions]); const jobs = [...this.jobs.values()]; for (const job of jobs) job.stop(); await Promise.allSettled(jobs.map(job => job.result)); }
}
