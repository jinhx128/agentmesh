import { randomUUID } from "node:crypto";
import { RoomArtifactVersionSchema, RoomArtifactVersionViewSchema, RoomReviewSchema, RoomStateSchema, roomValidArtifactReview, type RoomState, type RoomUserCommand } from "@agentmesh/core";
import type { RoomActor } from "./service.js";
import type { RoomEmitter } from "./controls.js";
import { RoomStore } from "./store.js";
import { RoomCommandError, activeRoomTurn, roomTask } from "./tasks.js";
import { assertRoomCapturedSources, refreshRoomSourceImpacts, roomSnapshotSourcesChanged } from "./context-sources.js";
import { writeRoomArtifactOutput } from "./artifact-output.js";

const MAX_ARTIFACT_BYTES = 256 * 1024;
export function applyRoomArtifactCommand(store: RoomStore, state: RoomState, command: RoomUserCommand, actor: RoomActor, emit: RoomEmitter): string {
  if (command.type === "artifact.submit") {
    const task = roomTask(state, command.taskId);
    if (["done", "cancelled"].includes(task.state)) throw new RoomCommandError("已结束任务不能追加成果，请建立后继任务");
    if (state.turns.some(t => t.taskId === task.id && t.state === "interrupted" && !t.reconciliation)) throw new RoomCommandError("先核对中断回合再提交成果");
    const turn = actor.kind === "member" ? state.turns.find(t => t.id === actor.turnId)! : null;
    if (actor.kind === "member" && (task.ownerId !== actor.memberId || turn?.purpose !== "execute" || turn.taskId !== task.id)) throw new RoomCommandError("只有当前任务负责人执行回合可提交成果");
    if (!command.body.trim() || Buffer.byteLength(command.body) > MAX_ARTIFACT_BYTES) throw new RoomCommandError("成果正文为空或超过256 KiB，请分章节提交");
    if (command.format === "json") { try { JSON.parse(command.body); } catch { throw new RoomCommandError("JSON成果语法无效"); } }
    if (turn) assertRoomCapturedSources(state, turn.contextSnapshotId, command.sourceRefs, turn.memberId);
    const history = command.artifactId ? state.artifactVersions.filter(v => v.artifactId === command.artifactId) : [];
    if (command.artifactId && (!history.length || history.some(v => v.taskId !== task.id || v.goalId !== task.goalId))) throw new RoomCommandError("逻辑成果不存在或不属于本任务");
    if (command.baseVersion && !history.some(v => v.id === command.baseVersion)) throw new RoomCommandError("成果基线不存在或不属于本成果");
    const head = [...history].reverse().find(v => !v.branch);
    const bodyRef = store.putBlob(state.room.id, command.body), version = RoomArtifactVersionSchema.parse({
      id: randomUUID(), artifactId: command.artifactId ?? randomUUID(), taskId: task.id, goalId: task.goalId,
      authorId: actor.kind === "user" ? "user" : actor.memberId, turnId: turn?.id ?? null, contextSnapshotId: turn?.contextSnapshotId ?? null,
      baseVersion: command.baseVersion ?? null, branch: !!head && head.id !== command.baseVersion, title: command.title, format: command.format,
      bodyRef, contentHash: bodyRef, sourceRefs: command.sourceRefs, stale: false, executionStatus: "unexecuted", containsExampleCode: command.containsExampleCode === true || /```/.test(command.body),
    });
    state.artifactVersions.push(version); refreshRoomSourceImpacts(state);
    // Validate references before materializing any output outside the blob store.
    RoomStateSchema.parse(state);
    writeRoomArtifactOutput(state.room, version.id, version.format, command.body);
    if (!version.branch && !task.waitingOn.length && ["ready", "needs_revision", "in_review"].includes(task.state)) { task.state = "in_review"; task.revision++; }
    emit(!version.branch && !task.waitingOn.length ? "artifact.in_review" : "artifact.submitted", version.id, version.branch ? "基线已变化，保留候选分叉" : "成果新版本已保存，文本示例未执行", task.goalId);
    return version.id;
  }
  if (command.type === "review.submit") {
    if (command.target.kind !== "artifact") throw new RoomCommandError("工作目录复核尚未开放", null, null, "unsupported");
    if (actor.kind !== "member") throw new RoomCommandError("独立复核必须来自指派成员的真实复核回合");
    const task = roomTask(state, command.taskId), goal = state.goals.find(g => g.id === task.goalId)!;
    const turn = state.turns.find(t => t.id === actor.turnId)!, snapshot = state.contextSnapshots.find(s => s.id === turn.contextSnapshotId)!;
    const targetId = command.target.artifactVersionId, version = state.artifactVersions.find(v => v.id === targetId && v.taskId === task.id);
    if (task.reviewerId !== actor.memberId || task.ownerId === actor.memberId || !version || version.authorId === actor.memberId || version.stale || version.branch || ["done", "cancelled"].includes(task.state)) throw new RoomCommandError("复核者、任务或成果版本无效");
    if (turn.purpose !== "review" || turn.taskId !== task.id || snapshot.reviewTargetId !== version.id || (snapshot.taskRevision ?? -1) < task.reviewBaselineRevision || snapshot.criteriaVersion !== goal.criteriaVersion || command.criteriaVersion !== goal.criteriaVersion) throw new RoomCommandError("复核目标、验收清单或指派基线已变化");
    if (roomSnapshotSourcesChanged(state, snapshot)) throw new RoomCommandError("复核输入依据已变化，请重新复核");
    assertRoomCapturedSources(state, snapshot.id, command.sourceRefs, actor.memberId);
    if (command.verdict === "revise" && !command.findings.length) throw new RoomCommandError("要求修改需要说明问题");
    const review = RoomReviewSchema.parse({ id: randomUUID(), goalId: task.goalId, taskId: task.id, reviewerId: actor.memberId, artifactVersionId: version.id, criteriaVersion: goal.criteriaVersion, assignmentRevision: snapshot.taskRevision, turnId: turn.id, contextSnapshotId: snapshot.id, stale: false, verdict: command.verdict, findings: command.findings, sourceRefs: command.sourceRefs });
    state.reviews.push(review);
    const latest = [...state.artifactVersions].reverse().find(v => v.artifactId === version.artifactId && !v.branch);
    if (latest?.id === version.id && !task.waitingOn.length && ["in_review", "needs_revision"].includes(task.state)) { task.state = command.verdict === "revise" ? "needs_revision" : "in_review"; task.revision++; }
    emit(command.verdict === "revise" ? "review.revise" : "review.submitted", review.id, command.verdict === "pass" ? "指定版本复核通过，等待回合退出与验收" : "指定版本需要修改", task.goalId);
    return review.id;
  }
  if (command.type === "artifact.accept") {
    if (actor.kind !== "user") throw new RoomCommandError("成果采纳仅用户可执行");
    const goal = state.goals.find(g => g.id === command.goalId)!;
    if (goal.revision !== command.expectedRevision) throw new RoomCommandError("目标版本已变化", goal.id, goal.revision, "rejected", "stale_revision");
    const delivery = goal.deliveries.find(d => d.id === command.deliveryId), version = state.artifactVersions.find(v => v.id === command.versionId && v.goalId === goal.id);
    if (!delivery || !version || version.branch || version.stale || [...state.artifactVersions].reverse().find(v => v.artifactId === version.artifactId && !v.branch)?.id !== version.id) throw new RoomCommandError("只能采纳未过期的当前成果主版本");
    if (delivery.kind === "software" && (!version.executionBinding || version.executionStatus !== "verified_files")) throw new RoomCommandError("软件交付需要当前检查点的运行时检查报告", null, null, "unsupported");
    if (state.turns.some(t => t.taskId === version.taskId && (activeRoomTurn(t.state) || (t.state === "interrupted" && !t.reconciliation)))) throw new RoomCommandError("成果关联回合尚未退出或核对");
    const task = roomTask(state, version.taskId);
    if ((delivery.reviewRequired || task.reviewerId) && roomValidArtifactReview(state, version.id)?.verdict !== "pass") throw new RoomCommandError("缺少当前版本和验收清单的有效独立复核");
    delivery.state = "accepted"; delivery.acceptedVersionId = version.id; goal.revision++;
    emit("delivery.ready", version.id, "用户采纳指定成果版本", goal.id); return version.id;
  }
  throw new RoomCommandError("未知成果操作");
}

export class RoomArtifactService {
  constructor(readonly store: RoomStore) {}
  readVersion(roomId: string, versionId: string) {
    const state = this.store.read(roomId), version = state.artifactVersions.find(v => v.id === versionId);
    if (!version) throw new RoomCommandError("成果版本不存在");
    return RoomArtifactVersionViewSchema.parse({ schemaVersion: 1, roomId, revision: state.room.revision, version, body: this.store.readBlob(roomId, version.bodyRef).toString("utf8"), reviews: state.reviews.filter(r => r.artifactVersionId === version.id), acceptedByDeliveryIds: state.goals.flatMap(g => g.deliveries.filter(d => d.acceptedVersionId === version.id).map(d => d.id)) });
  }
}
