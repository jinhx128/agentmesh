import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RoomActionRequestSchema, RoomActionSchema, RoomCommandRequestSchema, RoomContextSnapshotSchema, RoomMemberSchema, RoomStateSchema, roomControlBlocksWork, roomGoalCompletionIssues, roomTaskIsRunnable, roomValidArtifactReview, type RoomState, type RoomUserCommand } from "@agentmesh/core";
import { RoomStore, type RoomEventDraft, type RoomMutation } from "./store.js";
import { RoomCommandError, acceptRoomTask, activeRoomTurn, applyRoomTaskUpdate, canAutoAcceptRoomTask, closedRoomGoal, enabledRoomMember, pendingRoomControl, roomTask, roomTaskReadyState, updateRoomDependencies, validateRoomAssignment } from "./tasks.js";
import { consumeRoomGrant, closeRoomGoalWork, expireRoomActionRequests } from "./decisions.js";
import { requestRoomControl, settleRoomControls, type RoomEmitter } from "./controls.js";
import { projectRoomOverview } from "./projections.js";
import { normalizeRoomMaterialLocator, queueRoomMaterialRequest, restoreRoomMaterialRequests, settleRoomMaterialRequests } from "./materials.js";
import { applyRoomContextCommand, refreshRoomSourceImpacts } from "./context-sources.js";
import { assertRoomContextCurrent, RoomContextService, type RoomContextOptions, type RoomContextInput } from "./context.js";
import { unspawnedRetryIssue } from "./retry.js";
import { reserveRoomCall } from "./budget.js";
import { applyRoomArtifactCommand } from "./artifacts.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { WorkspaceCheckpointService } from "../invocations/workspace-checkpoint.js";

export type RoomActor = { kind: "user" } | { kind: "member"; memberId: string; turnId: string; attemptId: string; epoch: number };
type Request = z.infer<typeof RoomCommandRequestSchema>;
type Goal = RoomState["goals"][number];
const memberInput = RoomMemberSchema.pick({ agentId: true, name: true, responsibility: true, role: true });
const createInput = z.strictObject({ title: z.string().trim().min(1), outputPath: z.string().min(1), members: z.array(memberInput).min(1).max(32), idempotencyKey: z.string().min(1).max(160).optional() });
function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
const capabilities = { toolsDisabled: "unsupported", finalText: "unsupported", cancellation: "unsupported", textStreaming: "unsupported" } as const;
const authorizationInput = RoomActionRequestSchema.pick({ capability: true, object: true, actionRef: true, reason: true, taskId: true }).extend({ idempotencyKey: z.string().min(1).max(160) });

/** Trusted entry points. HTTP must supply only {kind:user}; member identities
 * are bound by the invocation runtime, never deserialized from a public request.
 */
export class RoomService {
  constructor(readonly store: RoomStore, private readonly contextOptions: RoomContextOptions = {}, readonly executionOptions: { softwareEnabled?: boolean; permits?: InvocationResourcePermits; minimumMembers?: number } = {}) {}
  async createRoom(input: z.infer<typeof createInput>): Promise<RoomState> {
    const data = createInput.parse(input);
    const id = data.idempotencyKey ? "room-" + digest(data.idempotencyKey) : randomUUID();
    const creationRequestHash = data.idempotencyKey ? digest(data) : undefined;
    const existing = () => {
      try {
        const state = this.store.read(id);
        if (!creationRequestHash || state.room.creationRequestHash !== creationRequestHash) throw new Error("idempotency key already used by a different command");
        return state;
      } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error instanceof Error && error.message === "room has no committed state")) return null; throw error; }
    };
    if (creationRequestHash) { const prior = existing(); if (prior) return prior; }
    if (data.members.length < (this.executionOptions.minimumMembers ?? 1)) throw new RoomCommandError(`团队至少需要${this.executionOptions.minimumMembers}名启用成员`);
    if (data.members.filter((member) => member.role === "coordinator").length !== 1) throw new RoomCommandError("新群需要一位主持");
    const outputPath = realpathSync(data.outputPath), outputStat = statSync(outputPath);
    if (!outputStat.isDirectory() || outputPath.split(path.sep).some(p => [".agentmesh", ".git"].includes(p.toLowerCase()))) throw new RoomCommandError("输出目录无效或属于内部存储");
    const members = data.members.map((member) => ({ ...member, id: randomUUID(), revision: 0, enabled: true, configVersion: "unverified", capabilities }));
    const state = RoomStateSchema.parse({ schemaVersion: 1, room: { id, creationRequestHash, title: data.title, workspacePath: this.store.workspace, outputPath, outputAnchor: { dev: outputStat.dev, ino: outputStat.ino }, revision: 0, state: "open", currentGoalId: null, coordinatorId: members.find((m) => m.role === "coordinator")!.id, viewSequence: 0, sequence: 0 }, members,
      goals: [], tasks: [], turns: [], messages: [], contextEntries: [], contextSnapshots: [], artifactVersions: [], reviews: [], decisions: [], recordedDecisions: [], grants: [], materialRequests: [], materialVersions: [], outbox: [], receipts: [], controlRequests: [], actionRequests: [] });
    try { return await this.store.create(state); }
    catch (error) { if (creationRequestHash) { const prior = existing(); if (prior) return prior; } throw error; }
  }
  readRoomOverview(roomId: string) {
    const index = this.store.readIndex(roomId);
    // Projection does not load historical messages, source bodies or snapshots.
    const state = { schemaVersion: 1, room: index.room } as RoomState;
    for (const key of ["members", "goals", "tasks", "turns", "outbox", "decisions", "controlRequests", "actionRequests", "materialRequests"] as const) Object.assign(state, { [key]: this.store.readCollection(roomId, index, key) });
    return projectRoomOverview(state);
  }
  /** Internal scheduling primitive. The snapshot and ownership are checked in
   * the same transaction that claims the task; it does not spawn a process. */
  async claimTask(roomId: string, intent: { taskId: string; memberId: string; expectedRevision: number; attemptId: string; snapshot: RoomState["contextSnapshots"][number] }) {
    const snapshot = RoomContextSnapshotSchema.parse(intent.snapshot);
    return this.store.transact(roomId, { idempotencyKey: "claim", attemptId: intent.attemptId, commandHash: digest(intent) }, (state) => {
      const task = roomTask(state, intent.taskId, intent.expectedRevision), member = enabledRoomMember(state, intent.memberId);
      const goal = state.goals.find((g) => g.id === task.goalId)!;
      if (task.ownerId !== member.id || !roomTaskIsRunnable(state, task.id)) throw new RoomCommandError("任务当前不可认领", task.id, task.revision);
      if (snapshot.reviewTargetId) throw new RoomCommandError("执行回合不能使用复核快照");
      if (snapshot.memberId !== member.id || snapshot.taskId !== task.id || snapshot.goalId !== goal.id || snapshot.memberRevision !== member.revision || snapshot.taskRevision !== task.revision || snapshot.goalRevision !== goal.revision) throw new RoomCommandError("上下文版本已变化，请重新装配");
      assertRoomContextCurrent(state, snapshot, this.contextOptions);
      if (this.store.readBlob(roomId, snapshot.bodyRef).length !== snapshot.inputBytes) throw new RoomCommandError("上下文正文长度不匹配");
      const turnId = randomUUID();
      const budgetChargedAt = reserveRoomCall(state, goal.id, member.id);
      state.turns.push({ id: turnId, memberId: member.id, goalId: goal.id, taskId: task.id, purpose: "execute", attemptId: intent.attemptId, epoch: 1, state: "starting", contextSnapshotId: snapshot.id, budgetChargedAt, reconciliation: null });
      task.state = "running"; task.revision++;
      this.freezeTurnContext(state, snapshot, snapshot.id);
      return { events: [{ id: randomUUID(), type: "turn.changed", actorId: member.id, entityId: turnId, goalId: goal.id, message: "任务已认领，等待启动" }], receipt: { status: "accepted", entityId: turnId, entityRevision: null, reason: "" } };
    });
  }
  /** Internal review claim; ownership and the author's execution state stay intact. */
  async claimReview(roomId: string, intent: { taskId: string; memberId: string; expectedRevision: number; attemptId: string; snapshot: RoomState["contextSnapshots"][number] }) {
    const snapshot = RoomContextSnapshotSchema.parse(intent.snapshot);
    return this.store.transact(roomId, { idempotencyKey: "review-claim", attemptId: intent.attemptId, commandHash: digest(intent) }, state => {
      const task = roomTask(state, intent.taskId, intent.expectedRevision), member = enabledRoomMember(state, intent.memberId), goal = state.goals.find(g => g.id === task.goalId)!;
      if (task.reviewerId !== member.id || task.ownerId === member.id || task.state !== "in_review" || task.suspended || goal.state !== "active" || state.room.currentGoalId !== goal.id || state.room.state !== "open" || !state.room.coordinatorId) throw new RoomCommandError("任务当前不可复核");
      if (state.turns.some(t => (t.taskId === task.id || t.memberId === member.id) && (activeRoomTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation))) || state.controlRequests.some(r => roomControlBlocksWork(state, r, { goalId: goal.id, taskId: task.id, memberId: member.id }))) throw new RoomCommandError("已有相关活动回合或待处理控制");
      if (!snapshot.reviewTargetId || snapshot.taskId !== task.id || snapshot.memberId !== member.id || snapshot.goalId !== goal.id || snapshot.taskRevision !== task.revision || snapshot.memberRevision !== member.revision || snapshot.goalRevision !== goal.revision) throw new RoomCommandError("复核快照范围或版本不匹配");
      assertRoomContextCurrent(state, snapshot, this.contextOptions);
      if (this.store.readBlob(roomId, snapshot.bodyRef).length !== snapshot.inputBytes) throw new RoomCommandError("复核正文长度不匹配");
      const id = randomUUID(), budgetChargedAt = reserveRoomCall(state, goal.id, member.id);
      state.turns.push({ id, memberId: member.id, goalId: goal.id, taskId: task.id, purpose: "review", attemptId: intent.attemptId, epoch: 1, state: "starting", contextSnapshotId: snapshot.id, budgetChargedAt, reconciliation: null });
      this.freezeTurnContext(state, snapshot, snapshot.id);
      return { events: [{ id: randomUUID(), type: "turn.changed", actorId: member.id, entityId: id, goalId: goal.id, message: "独立复核已认领，等待启动" }], receipt: { status: "accepted", entityId: id, entityRevision: null, reason: "" } };
    });
  }
  /** Internal only. A prepared preview is not a committed historical snapshot;
   * freeze its final input after claim mutations, before the atomic commit. */
  freezeTurnContext(state: RoomState, input: RoomContextInput, id: string = randomUUID()) {
    const view = new RoomContextService(this.store, this.contextOptions).assemble(state, {
      memberId: input.memberId, goalId: input.goalId, taskId: input.taskId,
      triggerMessageIds: input.triggerMessageIds, reviewTargetId: input.reviewTargetId ?? null,
    }, "committed");
    const snapshot = { ...view.snapshot, id };
    this.store.putBlob(state.room.id, view.body);
    state.contextSnapshots.push(snapshot);
    return snapshot;
  }
  /** Invocation finalization calls this only after the participating turns exit. */
  async completeTask(roomId: string, input: { taskId: string; expectedRevision: number; evidence: NonNullable<RoomState["tasks"][number]["acceptance"]>["evidence"] }) {
    return this.store.transact(roomId, { idempotencyKey: `complete:${input.taskId}:${input.expectedRevision}`, commandHash: digest(input) }, state => {
      const task = roomTask(state, input.taskId, input.expectedRevision);
      if (!task.ownerId) throw new RoomCommandError("任务缺少负责人");
      refreshRoomSourceImpacts(state);
      if (!canAutoAcceptRoomTask(state,task)) throw new RoomCommandError("任务仍有依赖、暂停或目标控制，不能自动验收");
      acceptRoomTask(state, task, task.ownerId, input.evidence, state.room.sequence + 1);
      return { events: [{ id: randomUUID(), type: "task.changed", actorId: task.ownerId, entityId: task.id, goalId: task.goalId, message: "任务已按声明条件验收" }], receipt: { status: "accepted", entityId: task.id, entityRevision: task.revision, reason: "" } };
    });
  }
  /** Called by the command executor for a supported action that lacks a grant.
   * Model-generated URLs follow the material-needs flow, never this approval UI. */
  async requestAuthorization(roomId: string, input: z.infer<typeof authorizationInput>, actor: Extract<RoomActor, { kind: "member" }>) {
    const request = authorizationInput.parse(input);
    if (!["task.manage", "decision.adopt"].includes(request.capability)) throw new RoomCommandError("该动作未接入授权执行；资料请求请走 material 补料流程", null, null, "unsupported");
    return this.store.transact(roomId, { idempotencyKey: request.idempotencyKey, attemptId: actor.attemptId, commandHash: digest({ request, actor }) }, (state) => {
      const turn = this.memberTurn(state, actor), goal = state.goals.find((g) => g.id === turn.goalId)!;
      if (request.taskId && roomTask(state, request.taskId).goalId !== goal.id) throw new RoomCommandError("授权任务跨目标");
      if (request.capability === "task.manage" && roomTask(state, request.object).goalId !== goal.id) throw new RoomCommandError("授权对象跨目标");
      if (request.capability === "decision.adopt" && !["work_method", "task_allocation", "document_structure"].includes(request.object)) throw new RoomCommandError("用户范围决策不可委托");
      const id = randomUUID();
      state.actionRequests.push({ id, revision: 0, goalId: goal.id, goalGeneration: goal.generation, requesterId: actor.memberId, taskId: request.taskId, capability: request.capability, object: request.object, actionRef: request.actionRef, reason: request.reason, state: "pending", grantId: null, resolvedBy: null, resolution: null });
      return { events: [{ id: randomUUID(), type: "action_request.changed", actorId: actor.memberId, entityId: id, goalId: goal.id, message: request.reason }], receipt: { status: "accepted", entityId: id, entityRevision: 0, reason: "" } };
    });
  }
  async applyRoomCommand(roomId: string, input: Request, actor: RoomActor, authorizeAtCommit?: () => void) {
    authorizeAtCommit?.();
    const request = RoomCommandRequestSchema.parse(input);
    const verifiedCommands = ["artifact.accept", "task.accept", "task.update", "review.submit", "goal.propose_completion"];
    const initial = verifiedCommands.includes(request.command.type) ? this.store.read(roomId) : null;
    const allBoundVersions = initial?.artifactVersions.filter(v => v.goalId === request.goalId && v.executionBinding) ?? [];
    const boundVersions = allBoundVersions.filter(v => !v.stale);
    const referencedIds = request.command.type === "artifact.accept" ? [request.command.versionId] : request.command.type === "review.submit" && request.command.target.kind === "artifact" ? [request.command.target.artifactVersionId] : request.command.type === "task.accept" || request.command.type === "task.update" ? (request.command.evidence ?? []).filter(e => e.kind === "artifact").map(e => e.id) : request.command.type === "goal.propose_completion" ? request.command.deliveryVersionIds : [];
    const referencedBound = allBoundVersions.filter(v => referencedIds.includes(v.id));
    const bindings = boundVersions.map(v => v.executionBinding!);
    const output = request.command.type === "artifact.submit" ? this.store.readIndex(roomId).room.outputPath : null;
    const roots = [...new Set([...(output ? [output] : []), ...bindings.map(b => b.targetPath)])];
    const permit = roots.length ? await (this.executionOptions.permits ?? new InvocationResourcePermits()).acquire(roots, { timeoutMs: 30000 }) : null;
    try {
      if (output) await permit?.markWriteAttempt();
      return await this.store.transact(roomId, { idempotencyKey: request.idempotencyKey, commandHash: digest({ actor, request }), attemptId: actor.kind === "member" ? actor.attemptId : undefined,
        ...((authorizeAtCommit || allBoundVersions.length) ? { authorize: (state: RoomState) => {
          authorizeAtCommit?.();
          if (authorizeAtCommit) this.authorize(state, request, actor);
          // Replays also consume a previously validated software result; do
          // not let an old accepted receipt conceal current workspace drift.
          if (state.receipts.some(r => r.actionId === request.idempotencyKey && r.attemptId === (actor.kind === "member" ? actor.attemptId : null))) {
            if (referencedBound.some(v => state.artifactVersions.find(current => current.id === v.id)?.stale)) throw new RoomCommandError("已失效的软件证据不能重放为已验收");
            for (const version of boundVersions) { const binding = version.executionBinding!; new WorkspaceCheckpointService(binding.targetPath, { storageWorkspace: this.store.workspace }).assertCurrentHeld(binding.checkpointId, permit!); }
          }
        } } : {}),
      }, (state) => {
      authorizeAtCommit?.();
      if (permit) { permit.assertCurrent(); if (output && state.room.outputPath !== output) throw new RoomCommandError("成果输出目录已变化，请重试"); }
      let before = structuredClone(state); const events: RoomEventDraft[] = [];
      const actorId = actor.kind === "user" ? "user" : actor.memberId;
      const emit: RoomEmitter = (type, entityId, message, goalId = request.goalId) => events.push({ id: randomUUID(), type, actorId, entityId, message, goalId });
      try {
        if (verifiedCommands.includes(request.command.type)) {
          const current = state.artifactVersions.filter(v => v.goalId === request.goalId && v.executionBinding && !v.stale);
          if (current.some(v => !boundVersions.some(old => old.id === v.id && JSON.stringify(old.executionBinding) === JSON.stringify(v.executionBinding)))) throw new RoomCommandError("执行验收版本已变化，请重试");
          for (const version of current) {
            const binding = version.executionBinding!;
            try { new WorkspaceCheckpointService(binding.targetPath, { storageWorkspace: this.store.workspace }).assertCurrentHeld(binding.checkpointId, permit!); }
            catch {
              version.stale = true;
              refreshRoomSourceImpacts(state);
              before = structuredClone(state); // Drift is a fact, not a rolled-back user mutation.
              throw new RoomCommandError("工作目录或写入代次已变化，旧检查/复核不可采纳");
            }
          }
        }
        const goal = this.authorize(state, request, actor);
        expireRoomActionRequests(state);
        refreshRoomSourceImpacts(state);
        const entityId = this.execute(state, request.command, actor, goal, emit, () => state.room.sequence + events.length + 1);
        refreshRoomSourceImpacts(state);
        this.settleAfterTurn(state, emit);
        settleRoomMaterialRequests(state);
        this.activateQueuedGoal(state, emit);
        // Validate before returning to the store so business rejections leave a
        // receipt without accidentally retaining a partly mutated draft.
        RoomStateSchema.parse({ ...state, room: { ...state.room, sequence: state.room.sequence + events.length } });
        const entity = [...state.tasks, ...state.goals, ...state.members, ...state.decisions].find((item) => item.id === entityId);
        return { events, receipt: { status: "accepted", entityId, entityRevision: entity?.revision ?? null, reason: "" } };
      } catch (error) {
        if (!(error instanceof RoomCommandError) && !(error instanceof z.ZodError)) throw error;
        Object.assign(state, before);
        const failure = error instanceof RoomCommandError ? error : new RoomCommandError("命令违反状态、引用或证据约束");
        return { events: [{ id: randomUUID(), type: "command.rejected", actorId: state.members.some((m) => m.id === actorId) ? actorId : "user", entityId: failure.entityId ?? state.room.id, goalId: state.goals.some((g) => g.id === request.goalId) ? request.goalId : null, message: failure.message }], receipt: { status: failure.status, entityId: failure.entityId, entityRevision: failure.entityRevision, reason: failure.message, ...(failure.failureCode ? { failureCode: failure.failureCode } : {}) } };
      }
    }); } finally { await permit?.releaseUnspawned(); }
  }
  private authorize(state: RoomState, request: Request, actor: RoomActor): Goal | null {
    const command = request.command;
    if (state.room.state === "archived" && !["room.restore", "view_cursor.update"].includes(command.type)) throw new RoomCommandError("协作群已归档");
    const goal = request.goalId ? state.goals.find((g) => g.id === request.goalId) : null;
    if (request.goalId && (!goal || goal.generation !== request.goalGeneration)) throw new RoomCommandError("目标代际已变化");
    if ("goalId" in command && command.goalId !== request.goalId) throw new RoomCommandError("命令目标与请求范围不匹配");
    if ("taskId" in command && command.taskId && roomTask(state, command.taskId).goalId !== request.goalId) throw new RoomCommandError("任务不属于本次目标");
    if (actor.kind === "member") {
      const turn = this.memberTurn(state, actor);
      if (turn.goalId !== request.goalId) throw new RoomCommandError("回合目标与命令不匹配");
      if (!RoomActionSchema.safeParse(command).success) throw new RoomCommandError("该命令仅用户可操作");
    }
    if (goal && closedRoomGoal(goal.state) && !["view_cursor.update", "turn.reconcile", "context.promote"].includes(command.type)) throw new RoomCommandError("目标已经关闭");
    const needsGoal = /^(task\.|decision\.|budget\.|artifact\.|review\.|check\.|grant\.|material\.|goal\.propose)/.test(command.type);
    if (needsGoal && !goal) throw new RoomCommandError("该操作需要明确目标");
    return goal ?? null;
  }
  private memberTurn(state: RoomState, actor: Extract<RoomActor, { kind: "member" }>) {
    enabledRoomMember(state, actor.memberId);
    const turn = state.turns.find((t) => t.id === actor.turnId && t.attemptId === actor.attemptId && t.memberId === actor.memberId && t.epoch === actor.epoch && t.state === "running");
    if (!turn || !turn.goalId || state.room.state !== "open" || state.room.currentGoalId !== turn.goalId || !state.goals.some((g) => g.id === turn.goalId && g.state === "active")) throw new RoomCommandError("回合身份、代际或目标状态无效");
    if (state.controlRequests.some((r) => roomControlBlocksWork(state, r, turn))) throw new RoomCommandError("成员正在停止或交接");
    return turn;
  }
  private manage(state: RoomState, actor: RoomActor, goal: Goal, object: string): void {
    if (actor.kind === "user" || actor.memberId === state.room.coordinatorId) return;
    consumeRoomGrant(state, { goalId: goal.id, memberId: actor.memberId, capability: "task.manage", object }, Date.now());
  }
  private activateQueuedGoal(state: RoomState, emit: RoomEmitter): void {
    if (state.room.currentGoalId || !state.room.coordinatorId || state.room.state !== "open" || state.controlRequests.some((r) => pendingRoomControl(r.state))) return;
    if (state.turns.some((t) => activeRoomTurn(t.state) || (t.state === "interrupted" && !t.reconciliation))) return;
    const goal = state.goals.find((g) => g.state === "queued");
    if (goal) { goal.state = "active"; goal.revision++; state.room.currentGoalId = goal.id; emit("goal.activated", goal.id, "目标已激活", goal.id); }
  }
  /** Internal turn finalization shares the same control/queued-goal ordering
   * as commands and explicit stop confirmation. */
  settleAfterTurn(state: RoomState, emit: RoomEmitter): void {
    settleRoomControls(state, emit);
    const goal=state.goals.find(g=>g.id===state.room.currentGoalId);
    if(goal&&state.room.state==="open"&&["active","ready_for_user"].includes(goal.state)) {
      refreshRoomSourceImpacts(state);
      for(const task of state.tasks.filter(t=>t.goalId===goal.id&&t.ownerId&&!t.suspended&&!t.waitingOn.length&&!["done","cancelled","failed","interrupted","running","todo"].includes(t.state))) {
        if(!canAutoAcceptRoomTask(state,task))continue;
        const evidence:NonNullable<typeof task.acceptance>["evidence"]=[];
        if(task.reviewerId) {
          for(const version of state.artifactVersions.filter(v=>v.taskId===task.id&&!v.branch&&!v.stale))if(roomValidArtifactReview(state,version.id)?.verdict==="pass")evidence.push({kind:"artifact",id:version.id});
        } else if(task.completionCondition?.kind==="decision")evidence.push({kind:"decision",id:task.completionCondition.decisionId});
        else if(task.completionCondition?.kind==="reply") {
          const condition=task.completionCondition;
          for(const m of state.messages.filter(m=>m.inReplyTo===condition.questionId&&m.authorId===condition.responderId))evidence.push({kind:"message",id:m.id});
        }
        if(!evidence.length||!task.dependsOn.every(id=>state.tasks.some(t=>t.id===id&&(!!t.waiver||(t.state==="done"&&!t.stale)))))continue;
        try {acceptRoomTask(state,task,task.ownerId!,evidence,state.room.sequence+1);emit("task.changed",task.id,"已按声明条件和指定版本证据验收",goal.id);}
        catch(error) {if(!(error instanceof RoomCommandError))throw error;}
      }
      const proposalTurn=[...state.turns].reverse().find(t=>t.goalId===goal.id&&t.state==="succeeded"&&t.memberId===state.room.coordinatorId&&t.completionProposal?.goalGeneration===goal.generation);
      if(proposalTurn?.completionProposal && !state.artifactVersions.some(v => v.goalId === goal.id && v.executionBinding)) {
        const versions=proposalTurn.completionProposal.deliveryVersionIds;
        const valid=versions.length>0&&versions.every(id=>state.artifactVersions.some(v=>v.id===id&&v.goalId===goal.id&&!v.stale&&!v.branch&&[...state.artifactVersions].reverse().find(a=>a.artifactId===v.artifactId&&!a.branch)?.id===id));
        const issues=roomGoalCompletionIssues(state,goal.id);
        const coversAccepted=goal.deliveries.filter(d=>d.required&&d.acceptedVersionId).every(d=>versions.includes(d.acceptedVersionId!));
        const reviewed=goal.deliveries.every(d=>!d.required||!d.reviewRequired||(d.acceptedVersionId?roomValidArtifactReview(state,d.acceptedVersionId)?.verdict==="pass":versions.every(id=>roomValidArtifactReview(state,id)?.verdict==="pass")));
        if(valid&&coversAccepted&&!issues.length)this.completeGoal(state,goal,proposalTurn.memberId,versions,emit);
        else if(valid&&coversAccepted&&reviewed&&issues.length&&issues.every(issue=>/^delivery .+ is not accepted$/.test(issue))&&goal.state!=="ready_for_user") {
          goal.state="ready_for_user";goal.revision++;
          for(const delivery of goal.deliveries)if(delivery.state!=="accepted")delivery.state="ready_for_user";
          emit("goal.changed",goal.id,"成果和任务已就绪，等待用户采纳指定版本",goal.id);
        }
      }
    }
    this.activateQueuedGoal(state, emit);
  }
  private completeGoal(state:RoomState,goal:Goal,actorId:string,proposed:string[],emit:RoomEmitter) {
    const versions=goal.deliveries.filter(d=>d.required).map(d=>d.acceptedVersionId!);
    if(versions.some(id=>!proposed.includes(id)))throw new RoomCommandError("完成请求遗漏必需交付版本");
    const reviews=[...new Set([...goal.deliveries.filter(d=>d.required&&d.reviewRequired).map(d=>roomValidArtifactReview(state,d.acceptedVersionId!)!.id),...state.tasks.filter(t=>t.goalId===goal.id&&t.required&&t.reviewerId&&!t.waiver).flatMap(t=>(t.acceptance?.evidence??[]).flatMap(ref=>{const r=ref.kind==="artifact"?roomValidArtifactReview(state,ref.id):null;return r?.verdict==="pass"?[r.id]:[];}))])];
    goal.completion={acceptedBy:actorId,criteriaVersion:goal.criteriaVersion,deliveryVersionIds:versions,reviewIds:reviews,taskIds:state.tasks.filter(t=>t.goalId===goal.id&&t.required).map(t=>t.id),decisionIds:state.decisions.filter(d=>d.goalId===goal.id&&d.required&&d.state==="resolved").map(d=>d.id),sequence:state.room.sequence+1};
    goal.state="completed";goal.revision++;goal.generation++;closeRoomGoalWork(state,goal.id);state.room.currentGoalId=null;emit("goal.changed",goal.id,"目标验收完成",goal.id);
  }
  private execute(state: RoomState, command: RoomUserCommand, actor: RoomActor, goal: Goal | null, emit: RoomEmitter, nextSequence: () => number): string | null {
    const actorId = actor.kind === "user" ? "user" : actor.memberId;
    const userOnly = () => { if (actor.kind !== "user") throw new RoomCommandError("该操作仅用户可执行"); };
    if (command.type.startsWith("context.")) return applyRoomContextCommand(state, command, actor, goal?.id ?? null, emit);
    if (command.type.startsWith("artifact.") || command.type === "review.submit") return applyRoomArtifactCommand(this.store, state, command, actor, emit);
    switch (command.type) {
      case "execution.request": {
        const task = roomTask(state, command.taskId);
        const turn = actor.kind === "member" ? state.turns.find(t => t.id === actor.turnId) : null;
        if (!this.executionOptions.softwareEnabled || !task.nativeExecution) throw new RoomCommandError("请先由用户配置隔离目录和注册检查", null, null, "unsupported");
        if (actor.kind !== "member" || task.ownerId !== actor.memberId || turn?.purpose !== "execute" || turn.taskId !== task.id) throw new RoomCommandError("仅当前任务负责人的执行回合可请求目录执行");
        if (task.executionRequest) throw new RoomCommandError("已有目录执行请求，请等待结果或用户核对");
        task.executionRequest = { id: randomUUID(), memberId: actor.memberId, goalGeneration: goal!.generation, configurationHash: digest(task.nativeExecution), prompt: command.prompt };
        task.nextStep = "等待当前回合退出后执行已授权的目录任务"; task.revision++;
        emit("task.changed", task.id, "成员已请求用户预配置的目录执行", task.goalId); return task.id;
      }
      case "goal.create": {
        userOnly();
        if (command.deliveries.some(d => d.kind === "software") && !this.executionOptions.softwareEnabled) throw new RoomCommandError("软件执行交付尚未开放，请选择文档或方案", null, null, "unsupported");
        if (command.deliveries.some(d => d.kind === "software" && !d.reviewRequired)) throw new RoomCommandError("软件交付必须要求独立复核");
        if (command.deliveries.some((d) => d.state !== "draft" || d.acceptedVersionId)) throw new RoomCommandError("新目标不能携带已验收交付");
        const created: Goal = { id: randomUUID(), revision: 0, title: command.title, request: command.request, state: "queued", generation: 1, criteriaVersion: 1, criteria: command.criteria, deliveries: command.deliveries,
          budget: { maxCalls: 40, reservedClosingCalls: 2, activeDurationMs: 45 * 60 * 1000, maxConcurrency: 4, chargedCalls: 0, startedCalls: 0, activeElapsedMs: 0 }, completion: null };
        state.goals.push(created); emit("goal.changed", created.id, "目标已排队", created.id); return created.id;
      }
      case "message.send": {
        if (command.to !== "user") enabledRoomMember(state, command.to);
        if (command.inReplyTo && !state.messages.some((m) => m.id === command.inReplyTo && m.goalId === (goal?.id ?? null))) throw new RoomCommandError("回复消息不存在或跨目标");
        const turn = actor.kind === "member" ? state.turns.find((t) => t.id === actor.turnId)! : null;
        const id = randomUUID();
        state.messages.push({ id, sequence: nextSequence(), goalId: goal?.id ?? null, goalGeneration: goal?.generation ?? null, taskId: command.taskId ?? turn?.taskId ?? null, authorId: actorId, to: command.to, body: command.body, kind: command.inReplyTo ? "reply" : "message", inReplyTo: command.inReplyTo ?? null, turnId: turn?.id ?? null, contextSnapshotId: turn?.contextSnapshotId ?? null, deliveryState: "queued" });
        emit("message.sent", id, "消息已排队", goal?.id ?? null); return id;
      }
      case "turn.interrupt": {
        userOnly();
        const turn = state.turns.find(t => t.id === command.turnId && t.goalId === (goal?.id ?? null));
        if (!turn) throw new RoomCommandError("回合不属于本次目标");
        if (turn.epoch !== command.expectedEpoch) throw new RoomCommandError("回合代际已变化，请刷新后重试", turn.id, turn.epoch, "rejected", "stale_revision");
        if (!["starting", "running"].includes(turn.state)) throw new RoomCommandError("回合已经结束或正在停止");
        // Persist the adjustment and stop intent together. Until confirmed
        // exit, the existing turn continues to own its member/task slot.
        const messageId = this.execute(state, { type: "message.send", to: turn.memberId, ...(turn.taskId ? { taskId: turn.taskId } : {}), body: command.body }, actor, goal, emit, nextSequence);
        turn.state = "stopping";
        emit("turn.changed", turn.id, "用户已保存调整指令，等待当前回合停止", turn.goalId);
        return messageId;
      }
      case "material.request": {
        const request = queueRoomMaterialRequest(state, command, actor.kind === "user" ? state.room.coordinatorId! : actor.memberId, goal!.id);
        emit("material.changed", request.id, request.error ?? "资料请求已排队", goal!.id); return request.id;
      }
      case "task.propose": {
        if (command.ownerId) enabledRoomMember(state, command.ownerId);
        const id = randomUUID(), managed = actor.kind === "user" || actor.memberId === state.room.coordinatorId;
        const task: RoomState["tasks"][number] = { id, goalId: goal!.id, revision: 0, title: command.title, ownerId: command.ownerId ?? null, reviewerId: null, reviewBaselineRevision: 0, stale: false, criteria: command.criteria, required: true, waiver: null, acceptance: null, state: "todo", suspended: false, dependsOn: [], waitingOn: [], priority: 0, nextStep: null };
        state.tasks.push(task); updateRoomDependencies(state, task, command.dependsOn);
        if (managed) task.state = roomTaskReadyState(state, task);
        emit(task.state === "ready" ? "task.ready" : "task.changed", id, "任务已提出", goal!.id); return id;
      }
      case "task.assign": {
        const task = roomTask(state, command.taskId); this.manage(state, actor, goal!, task.id);
        roomTask(state, command.taskId, command.expectedRevision);
        requestRoomControl(state, { type: "task.assign", taskId: task.id, ownerId: command.ownerId, reviewerId: command.reviewerId ?? null }, actorId, emit); return task.id;
      }
      case "task.dependencies.update": {
        const task = roomTask(state, command.taskId); this.manage(state, actor, goal!, task.id);
        roomTask(state, command.taskId, command.expectedRevision);
        if (task.state === "running" || ["done", "cancelled"].includes(task.state)) throw new RoomCommandError("运行或结束任务不能修改依赖", task.id, task.revision);
        updateRoomDependencies(state, task, command.dependsOn); task.state = roomTaskReadyState(state, task); task.revision++; emit("task.changed", task.id, "依赖已更新", task.goalId); return task.id;
      }
      case "task.update": {
        const task = roomTask(state, command.taskId);
        if (actor.kind !== "user" && (task.ownerId !== actor.memberId || (task.required && command.state === "cancelled"))) this.manage(state, actor, goal!, task.id);
        roomTask(state, command.taskId, command.expectedRevision);
        if (command.state === "done") acceptRoomTask(state, task, actorId, command.evidence ?? [], nextSequence());
        else applyRoomTaskUpdate(state, task, command);
        emit("task.changed", task.id, command.reason, task.goalId); return task.id;
      }
      case "task.edit": {
        userOnly(); const task = roomTask(state, command.taskId, command.expectedRevision);
        if (["running", "done", "cancelled"].includes(task.state)) throw new RoomCommandError("先停止任务再修改验收，已结束任务请新建", task.id, task.revision);
        if (JSON.stringify(task.criteria) !== JSON.stringify(command.criteria)) { task.reviewBaselineRevision = task.revision + 1; task.completionCondition = null; }
        task.title = command.title; task.criteria = command.criteria; task.priority = command.priority; task.acceptance = null; task.revision++; emit("task.changed", task.id, "任务要求已更新", task.goalId); return task.id;
      }
      case "task.completion.set": {
        userOnly(); const task = roomTask(state, command.taskId, command.expectedRevision);
        if (["done", "cancelled", "running"].includes(task.state) || state.turns.some(t => t.taskId === task.id && activeRoomTurn(t.state))) throw new RoomCommandError("先停止任务再声明协调验收条件");
        if (command.condition?.kind === "reply") {
          const condition = command.condition;
          if (!state.messages.some(m => m.id === condition.questionId && m.taskId === task.id && m.goalId === task.goalId && m.to === condition.responderId && m.deliveryState !== "cancelled")) throw new RoomCommandError("协调验收问题不属于本任务或答复者");
          if (state.messages.some(m => m.inReplyTo === condition.questionId)) throw new RoomCommandError("协调验收条件必须在答复前声明");
        } else if (command.condition?.kind === "decision") {
          const id = command.condition.decisionId;
          if (!state.decisions.some(d => d.id === id && d.goalId === task.goalId && d.blockedTaskIds.includes(task.id) && d.state === "pending")) throw new RoomCommandError("协调决定必须尚待回应并关联本任务");
        }
        task.completionCondition = command.condition; task.acceptance = null; task.reviewBaselineRevision = ++task.revision;
        emit("task.changed", task.id, "用户已声明结构化协调验收条件", task.goalId); return task.id;
      }
      case "task.accept": {
        userOnly(); const task = roomTask(state, command.taskId, command.expectedRevision); acceptRoomTask(state, task, actorId, command.evidence, nextSequence()); emit("task.changed", task.id, "任务已验收", task.goalId); return task.id;
      }
      case "task.waive": {
        userOnly(); const task = roomTask(state, command.taskId, command.expectedRevision);
        if (state.turns.some((t) => t.taskId === task.id && activeRoomTurn(t.state))) throw new RoomCommandError("先停止任务再豁免", task.id, task.revision);
        task.waiver = { acceptedBy: actorId, reason: command.reason }; task.revision++; emit("task.changed", task.id, "任务义务已明确豁免，交付义务仍保留", task.goalId); return task.id;
      }
      case "task.pause": userOnly(); requestRoomControl(state, { type: "task.pause", taskId: command.taskId }, actorId, emit); return command.taskId;
      case "task.resume": {
        userOnly(); const task = roomTask(state, command.taskId);
        if (state.controlRequests.some((r) => pendingRoomControl(r.state) && r.affectedTaskIds.includes(task.id))) throw new RoomCommandError("任务仍有待处理控制请求");
        task.suspended = false; delete task.userPaused; task.revision++; emit("task.changed", task.id, "任务已恢复", task.goalId); return task.id;
      }
      case "goal.pause": case "goal.cancel": userOnly(); requestRoomControl(state, { type: command.type, goalId: command.goalId }, actorId, emit); return command.goalId;
      case "goal.resume": {
        userOnly(); if (!state.room.coordinatorId || state.controlRequests.some((r) => pendingRoomControl(r.state)) || state.turns.some((t) => t.goalId === goal!.id && t.state === "interrupted" && !t.reconciliation)) throw new RoomCommandError("主持、停止或中断状态尚未处理");
        if (state.room.currentGoalId !== goal!.id || !["paused", "waiting_user"].includes(goal!.state)) throw new RoomCommandError("目标不可恢复");
        goal!.state = "active"; goal!.revision++; emit("goal.changed", goal!.id, "目标已恢复", goal!.id); return goal!.id;
      }
      case "budget.update": {
        userOnly(); if (goal!.revision !== command.expectedRevision) throw new RoomCommandError("目标版本已变化", goal!.id, goal!.revision, "rejected", "stale_revision");
        if (command.maxCalls < goal!.budget.maxCalls || command.activeDurationMs < goal!.budget.activeDurationMs || command.maxConcurrency < goal!.budget.maxConcurrency) throw new RoomCommandError("预算更新只允许扩充");
        if (command.maxContextBytes !== undefined && command.maxContextBytes < (goal!.budget.maxContextBytes ?? 128 * 1024)) throw new RoomCommandError("上下文预算只允许扩充");
        const old = { ...goal!.budget }; Object.assign(goal!.budget, { maxCalls: command.maxCalls, activeDurationMs: command.activeDurationMs, maxConcurrency: command.maxConcurrency }); goal!.revision++;
        if (command.maxContextBytes !== undefined) goal!.budget.maxContextBytes = command.maxContextBytes;
        if(goal!.budget.chargedCalls<goal!.budget.maxCalls-goal!.budget.reservedClosingCalls)delete goal!.budget.closingTurnId;
        emit("budget.changed", goal!.id, JSON.stringify({ authorizedBy: "user", old, new: goal!.budget }), goal!.id); return goal!.id;
      }
      case "member.add": {
        userOnly(); const member = { id: randomUUID(), agentId: command.agentId, name: command.name, responsibility: command.responsibility, revision: 0, role: "specialist" as const, enabled: true, configVersion: "unverified", capabilities }; state.members.push(member); emit("member.changed", member.id, "成员已加入", null); return member.id;
      }
      case "room.output.configure": {
        userOnly();
        if (state.room.outputPath !== command.expectedOutputPath) throw new RoomCommandError("输出目录已经变化，请刷新后重试", state.room.id, state.room.revision, "rejected", "stale_revision");
        if (state.turns.some(t => activeRoomTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation))) throw new RoomCommandError("请先停止并核对回合，再修改输出目录");
        const outputPath = realpathSync(command.outputPath), outputStat = statSync(outputPath);
        if (!outputStat.isDirectory() || outputPath.split(path.sep).some(p => [".agentmesh", ".git"].includes(p.toLowerCase()))) throw new RoomCommandError("输出目录无效或属于内部存储");
        state.room.outputPath = outputPath; state.room.outputAnchor = { dev: outputStat.dev, ino: outputStat.ino };
        emit("room.configured", state.room.id, "用户重新配置了输出目录，已有成果版本保持不变", null); return state.room.id;
      }
      case "member.edit": {
        userOnly(); const member = enabledRoomMember(state, command.memberId); if (member.revision !== command.expectedRevision) throw new RoomCommandError("成员职责版本已变化", member.id, member.revision, "rejected", "stale_revision");
        member.name = command.name; member.responsibility = command.responsibility; member.revision++; emit("member.changed", member.id, "成员职责已更新，下回合生效", null); return member.id;
      }
      case "member.disable": {
        userOnly();
        if (this.executionOptions.minimumMembers !== undefined) {
          enabledRoomMember(state, command.memberId);
          // This executes under RoomStore's transaction lock. Reserve every
          // pending disable target, including controls awaiting reassignment.
          const disabling = new Set([command.memberId]);
          for (const request of state.controlRequests) if (pendingRoomControl(request.state) && request.operation.type === "member.disable") disabling.add(request.operation.memberId);
          if (state.members.filter(member => member.enabled && !disabling.has(member.id)).length < this.executionOptions.minimumMembers) throw new RoomCommandError(`团队至少需要${this.executionOptions.minimumMembers}名启用成员`);
        }
        requestRoomControl(state, { ...command, reassignTo: command.reassignTo ?? null }, actorId, emit); return command.memberId;
      }
      case "coordinator.handoff": userOnly(); requestRoomControl(state, { type: "coordinator.handoff", fromMemberId: state.room.coordinatorId, toMemberId: command.memberId }, actorId, emit); return command.memberId;
      case "room.archive": userOnly(); requestRoomControl(state, { type: "room.archive" }, actorId, emit); return state.room.id;
      case "room.restore": userOnly(); state.room.state = "open"; emit("room.restored", state.room.id, "协作群已恢复", null); return state.room.id;
      case "view_cursor.update": userOnly(); state.room.viewSequence = Math.max(state.room.viewSequence, Math.min(command.sequence, state.room.sequence)); return state.room.id;
      case "decision.request": {
        for (const id of command.blockedTaskIds) {
          const task = roomTask(state, id);
          if (task.goalId !== goal!.id || ["done", "cancelled"].includes(task.state)) throw new RoomCommandError("决策不能关联跨目标或已结束任务");
        }
        const id = randomUUID(); state.decisions.push({ id, goalId: goal!.id, revision: 0, question: command.question, options: command.options, required: true, state: "pending", blockedTaskIds: command.blockedTaskIds, resolution: null, resolvedBy: null });
        for (const taskId of command.blockedTaskIds) { const task = roomTask(state, taskId); task.waitingOn.push({ kind: "decision", id }); if (task.state !== "running") task.state = "waiting_user"; task.revision++; }
        emit("decision.requested", id, command.question, goal!.id); return id;
      }
      case "decision.respond": {
        userOnly(); const decision = state.decisions.find((d) => d.id === command.decisionId && d.goalId === goal!.id);
        if (!decision || decision.state !== "pending" || decision.revision !== command.expectedRevision) throw new RoomCommandError("决策已变化", decision?.id ?? command.decisionId, decision?.revision ?? null, "rejected", decision && decision.revision !== command.expectedRevision ? "stale_revision" : undefined);
        if (!decision.options.includes(command.resolution)) throw new RoomCommandError("请选择已列出的决策选项");
        decision.state = "resolved"; decision.resolvedBy = actorId; decision.resolution = command.resolution; decision.revision++;
        for (const task of state.tasks.filter((t) => t.goalId === goal!.id && !["done", "cancelled"].includes(t.state))) { const before = task.waitingOn.length; task.waitingOn = task.waitingOn.filter((w) => !(w.kind === "decision" && w.id === decision.id)); if (before !== task.waitingOn.length) { if (task.state !== "running") task.state = roomTaskReadyState(state, task); task.revision++; } }
        emit("decision.resolved", decision.id, command.resolution, goal!.id); return decision.id;
      }
      case "decision.record": {
        if (actor.kind !== "user") {
          if (command.scope === "user_scope") throw new RoomCommandError("范围和业务决策必须由用户采纳");
          if (actor.memberId !== state.room.coordinatorId) consumeRoomGrant(state, { goalId: goal!.id, memberId: actor.memberId, capability: "decision.adopt", object: command.scope }, Date.now());
        }
        if (command.supersedes) {
          const prior = state.recordedDecisions.find(d => d.id === command.supersedes && d.goalId === goal!.id);
          if (!prior || state.recordedDecisions.some(d => d.supersedes === prior.id)) throw new RoomCommandError("被取代决定不存在或已被取代");
          if (prior.scope !== command.scope || (prior.adoptedBy === "user" && actor.kind !== "user")) throw new RoomCommandError("不能改变决定范围或由成员取代用户决定");
        }
        const id = randomUUID(); state.recordedDecisions.push({ id, goalId: goal!.id, scope: command.scope, statement: command.statement, adoptedBy: actorId, sourceRefs: command.sourceRefs, supersedes: command.supersedes ?? null }); emit("decision.resolved", id, command.statement, goal!.id); return id;
      }
      case "grant.create": {
        userOnly(); if (command.memberId) enabledRoomMember(state, command.memberId);
        if (command.expiresAt && Date.parse(command.expiresAt) <= Date.now()) throw new RoomCommandError("授权有效期已过");
        const object = command.capability === "material.read" ? normalizeRoomMaterialLocator(state.room.workspacePath, command.object) : command.object;
        const id = randomUUID(); state.grants.push({ id, goalId: goal!.id, revision: 0, capability: command.capability, object, memberId: command.memberId, maxUses: command.maxUses, used: 0, expiresAt: command.expiresAt, state: "active" });
        if (command.requestId) {
          const request = state.actionRequests.find((r) => r.id === command.requestId && r.goalId === goal!.id && r.goalGeneration === goal!.generation && r.state === "pending");
          if (!request || request.capability !== command.capability || request.object !== command.object || (command.memberId && command.memberId !== request.requesterId)) throw new RoomCommandError("授权与原请求不匹配");
          request.state = "granted"; request.grantId = id; request.resolvedBy = "user"; request.resolution = "已授权"; request.revision++; emit("action_request.changed", request.id, "授权请求已解决", goal!.id);
        }
        if (command.capability === "material.read") restoreRoomMaterialRequests(state, goal!.id, object, command.memberId);
        emit("grant.changed", id, "用户已授予精确对象权限", goal!.id); return id;
      }
      case "grant.revoke": {
        userOnly(); const grant = state.grants.find((g) => g.id === command.grantId && g.goalId === goal!.id); if (!grant) throw new RoomCommandError("授权不存在"); grant.state = "revoked"; grant.revision++; emit("grant.changed", grant.id, "授权已撤销", goal!.id); return grant.id;
      }
      case "action_request.reject": {
        userOnly(); const request = state.actionRequests.find((r) => r.id === command.requestId && r.goalId === goal?.id); if (!request || request.state !== "pending" || request.revision !== command.expectedRevision) throw new RoomCommandError("授权请求已变化", request?.id ?? command.requestId, request?.revision ?? null, "rejected", request && request.revision !== command.expectedRevision ? "stale_revision" : undefined);
        request.state = "rejected"; request.resolvedBy = "user"; request.resolution = command.reason; request.revision++; emit("action_request.changed", request.id, command.reason, request.goalId); return request.id;
      }
      case "turn.retry":
      case "turn.reconcile": {
        userOnly(); const turn = state.turns.find((t) => t.id === command.turnId && t.goalId === (goal?.id ?? null));
        const retry=command.type==="turn.retry",resolution=retry?"continue":command.resolution;
        if(!turn)throw new RoomCommandError("调用尝试不存在或不属于当前目标");
        if(retry) {
          if(turn.epoch!==command.expectedEpoch)throw new RoomCommandError("调用代际已变化，请刷新后核对");
          const prior=state.turns.find(t=>t.retryOfTurnId===turn.id);if(prior)return prior.id;
          const issue=unspawnedRetryIssue(state,turn);if(issue)throw new RoomCommandError(issue);
        } else {
          if(turn.state!=="interrupted"||turn.reconciliation)throw new RoomCommandError("回合不是待核对中断");
          turn.reconciliation = { resolvedBy: "user", resolution, evidence: command.evidence, sequence: nextSequence() };
        }
        if (turn.taskId) {
          const task = roomTask(state, turn.taskId);
          if ((task.state === "interrupted" || retry&&task.state==="failed") && turn.purpose === "execute") {
            task.state = resolution === "continue" ? roomTaskReadyState(state, task) : "waiting_user";
            task.nextStep = resolution === "continue" ? "等待新回合" : "旧回合已放弃，等待重新安置";
            task.revision++;
          }
        }
        if (resolution === "continue") {
          const goal = state.goals.find(g => g.id === turn.goalId);
          const snapshot = state.contextSnapshots.find(s => s.id === turn.contextSnapshotId)!;
          const task = turn.taskId ? roomTask(state, turn.taskId) : null;
          if (state.room.state !== "open" || (turn.goalId && (!goal || goal.state !== "active" || state.room.currentGoalId !== goal.id || snapshot.goalGeneration !== goal.generation))) throw new RoomCommandError("目标当前不能继续回合");
          enabledRoomMember(state, turn.memberId);
          const occupied = (t: RoomState["turns"][number]) => activeRoomTurn(t.state) || t.state === "queued" || (t.state === "interrupted" && !t.reconciliation);
          if (state.turns.some(t => t.id !== turn.id && t.memberId === turn.memberId && occupied(t))) throw new RoomCommandError("成员仍有其他待处理回合");
          if (!goal && state.turns.filter(t => t.goalId === null && occupied(t)).length >= 4) throw new RoomCommandError("直接答复并发额度已满");
          if (task?.ownerId && task.ownerId !== turn.memberId && turn.purpose === "execute") throw new RoomCommandError("任务负责人已变化，不能继续旧回合");
          if (state.controlRequests.some(r => roomControlBlocksWork(state, r, turn))) throw new RoomCommandError("回合仍有待处理控制");
          const budgetChargedAt = goal ? reserveRoomCall(state, goal.id, turn.memberId, turn.purpose === "summarize") : undefined;
          const nextTurnId = randomUUID(), nextAttemptId = randomUUID(), nextSnapshotId = randomUUID();
          this.freezeTurnContext(state, { memberId: turn.memberId, goalId: turn.goalId, taskId: turn.taskId, triggerMessageIds: snapshot.triggerMessageIds, reviewTargetId: snapshot.reviewTargetId ?? null }, nextSnapshotId);
          state.turns.push({ id: nextTurnId, memberId: turn.memberId, goalId: turn.goalId, taskId: turn.taskId, purpose: turn.purpose, attemptId: nextAttemptId, epoch: 1, state: "queued", contextSnapshotId: nextSnapshotId, reconciliation: null, budgetChargedAt, repairOfAttemptId: turn.repairOfAttemptId, ...(retry?{retryOfTurnId:turn.id}:{}) });
          if (goal && turn.purpose === "summarize") goal.budget.closingTurnId = nextTurnId;
          emit("turn.changed", nextTurnId, "用户核对后创建新的待启动回合", turn.goalId);
        }
        emit("turn.changed", turn.id, retry?"用户请求重试未启动的调用，原失败证据保留":"中断已核对，保留原执行状态", turn.goalId); return retry?state.turns.find(t=>t.retryOfTurnId===turn.id)!.id:turn.id;
      }
      case "goal.propose_completion": {
        if (actor.kind !== "user" && actor.memberId !== state.room.coordinatorId) throw new RoomCommandError("仅主持可以提出完成");
        if(actor.kind==="member") {
          if(!command.deliveryVersionIds.length||command.deliveryVersionIds.some(id=>!state.artifactVersions.some(v=>v.id===id&&v.goalId===goal!.id&&!v.stale&&!v.branch)))throw new RoomCommandError("完成提议需要当前目标的有效交付版本");
          state.turns.find(t=>t.id===actor.turnId)!.completionProposal={deliveryVersionIds:command.deliveryVersionIds,goalGeneration:goal!.generation};
          emit("goal.changed",goal!.id,"完成提议已记录，回合退出后核对验收条件",goal!.id);return goal!.id;
        }
        const issues = roomGoalCompletionIssues(state, goal!.id); if (issues.length) throw new RoomCommandError(issues.join("；"), goal!.id, goal!.revision);
        this.completeGoal(state,goal!,actorId,command.deliveryVersionIds,emit);return goal!.id;
      }
      default: throw new RoomCommandError("该能力尚未开放", null, null, "unsupported");
    }
  }
  /** Called only with process-exit evidence from the invocation runtime (P3). */
  async confirmTurnStopped(roomId: string, evidence: { turnId: string; epoch: number; outcome: "clean" | "unknown"; evidence: string }) {
    if (!evidence.evidence.trim()) throw new RoomCommandError("停止确认需要执行证据");
    return this.store.transact(roomId, { idempotencyKey: `stop:${evidence.turnId}:${evidence.epoch}`, commandHash: digest(evidence) }, (state): RoomMutation => {
      const turn = state.turns.find((t) => t.id === evidence.turnId && t.epoch === evidence.epoch && t.state === "stopping");
      if (!turn) throw new RoomCommandError("停止回合或代际已变化");
      const unknown = evidence.outcome === "unknown" || !!turn.recoveryRef;
      turn.state = unknown ? "interrupted" : "cancelled"; turn.epoch++;
      if (turn.taskId && turn.purpose === "execute") { const task = roomTask(state, turn.taskId); task.state = unknown ? "interrupted" : roomTaskReadyState(state, task); task.revision++; }
      const events: RoomEventDraft[] = [], emit: RoomEmitter = (type, entityId, message, goalId = turn.goalId) => events.push({ id: randomUUID(), type, entityId, message, goalId, actorId: "user" });
      emit("turn.changed", turn.id, evidence.evidence); settleRoomControls(state, emit); this.activateQueuedGoal(state, emit);
      return { events, receipt: { status: "accepted", entityId: turn.id, entityRevision: null, reason: "" } };
    });
  }
}
