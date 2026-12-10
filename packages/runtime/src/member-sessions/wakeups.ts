import { randomUUID } from "node:crypto";
import type { RoomState } from "@agentmesh/core";
import type { RoomEventDraft } from "./store.js";
import { activeRoomTurn, closedRoomGoal, roomTaskReadyState } from "./tasks.js";

type Work = RoomState["outbox"][number];
type Wait = RoomState["tasks"][number]["waitingOn"][number];

export function roomWaitTargetIsValid(state:RoomState, wait:Wait, scope:{memberId:string;goalId:string|null}):boolean {
  if(!scope.goalId)return false;
  if(wait.kind==="member")return wait.id!==scope.memberId&&(wait.id==="user"||state.members.some(m=>m.id===wait.id&&m.enabled));
  if(wait.kind==="resource")return false; // Workspace resources are not available in the text-only release.
  const targets=wait.kind==="task"?state.tasks:wait.kind==="decision"?state.decisions:wait.kind==="grant"?state.grants:wait.kind==="action_request"?state.actionRequests:state.materialRequests;
  return targets.some(target=>target.id===wait.id&&target.goalId===scope.goalId);
}

export function roomWaitResolved(state:RoomState, wait:Wait, scope:{memberId:string;goalId:string|null;taskId:string|null}):boolean {
  const goal=state.goals.find(g=>g.id===scope.goalId);
  if(wait.kind==="member") {
    const questions=state.messages.filter(m=>m.goalId===scope.goalId && m.goalGeneration===(goal?.generation??null) && m.taskId===scope.taskId && m.authorId===scope.memberId && m.to===wait.id && !m.inReplyTo && m.kind!=="notification" && m.deliveryState!=="cancelled");
    return questions.length>0 && questions.every(q=>state.messages.some(m=>m.inReplyTo===q.id && m.authorId===wait.id && m.to===scope.memberId && m.goalId===q.goalId && m.goalGeneration===q.goalGeneration && m.taskId===q.taskId && m.deliveryState!=="cancelled"));
  }
  if(wait.kind==="task")return state.tasks.some(t=>t.id===wait.id && t.goalId===scope.goalId && (!!t.waiver || (t.state==="done"&&!t.stale)));
  if(wait.kind==="decision")return state.decisions.some(d=>d.id===wait.id && d.goalId===scope.goalId && d.state==="resolved");
  if(wait.kind==="grant")return state.grants.some(g=>g.id===wait.id && g.goalId===scope.goalId && g.state==="active" && g.used<g.maxUses && (!g.expiresAt||Date.parse(g.expiresAt)>Date.now()));
  if(wait.kind==="action_request")return state.actionRequests.some(r=>r.id===wait.id && r.goalId===scope.goalId && ["granted","rejected"].includes(r.state));
  if(wait.kind==="material")return state.materialRequests.some(r=>r.id===wait.id && r.goalId===scope.goalId && ["completed","failed"].includes(r.state));
  return false;
}

function continuationIsCurrent(state:RoomState,turn:RoomState["turns"][number]):boolean {
  if(turn.state!=="succeeded"||["execute","direct_reply","summarize"].includes(turn.purpose))return false;
  const goal=state.goals.find(g=>g.id===turn.goalId),snapshot=state.contextSnapshots.find(s=>s.id===turn.contextSnapshotId);
  if(!goal||goal.generation!==snapshot?.goalGeneration)return false;
  if(state.turns.slice(state.turns.indexOf(turn)+1).some(t=>t.memberId===turn.memberId&&t.goalId===turn.goalId&&t.taskId===turn.taskId))return false;
  if(turn.purpose==="coordinate"&&turn.memberId!==state.room.coordinatorId)return false;
  if(turn.purpose==="review") {
    const task=state.tasks.find(t=>t.id===turn.taskId),target=state.artifactVersions.find(v=>v.id===snapshot.reviewTargetId);
    if(!task||task.reviewerId!==turn.memberId||task.state!=="in_review"||!target||target.stale||target.branch
      ||[...state.artifactVersions].reverse().find(v=>v.artifactId===target.artifactId&&!v.branch)?.id!==target.id)return false;
  }
  return turn.disposition==="continue"?!!turn.nextStep:turn.disposition==="wait"&&!!turn.waitingOn?.length&&turn.waitingOn.every(w=>roomWaitResolved(state,w,turn));
}

function deliveryWorkVersion(state:RoomState,goalId:string):string|null {
  const tasks=state.tasks.filter(t=>t.goalId===goalId&&t.required);
  if(!tasks.length||tasks.some(t=>!t.waiver&&(t.state!=="done"||t.stale)))return null;
  const heads=[...new Map(state.artifactVersions.filter(v=>v.goalId===goalId&&!v.branch).map(v=>[v.artifactId,v])).values()];
  if(!heads.length||heads.some(v=>v.stale))return null;
  return heads.map(v=>v.id).join(":");
}

export function roomWorkIsCurrent(state:RoomState,item:Work):boolean {
  const goal=state.goals.find(g=>g.id===item.goalId),task=state.tasks.find(t=>t.id===item.taskId);
  if(!goal||goal.generation!==item.goalGeneration||closedRoomGoal(goal.state)||!state.members.some(m=>m.id===item.memberId&&m.enabled))return false;
  if(item.cause==="message.received")return state.messages.some(m=>m.id===item.objectId&&m.to===item.memberId&&m.deliveryState==="queued"&&m.goalGeneration===goal.generation);
  if(item.cause==="task.ready"||item.cause==="review.revise")return !!task&&task.ownerId===item.memberId&&["ready","needs_revision"].includes(task.state)&&String(task.revision)===item.objectVersion;
  if(item.cause==="task.proposed")return !!task&&task.state==="todo"&&state.room.coordinatorId===item.memberId&&String(task.revision)===item.objectVersion;
  if(item.cause==="artifact.in_review") {
    const version=state.artifactVersions.find(v=>v.id===item.objectId);
    return !!task&&!!version&&!version.stale&&!version.branch&&["running","in_review"].includes(task.state)
      && [...state.artifactVersions].reverse().find(v=>v.artifactId===version.artifactId&&!v.branch)?.id===version.id
      && (task.reviewerId??state.room.coordinatorId)===item.memberId;
  }
  if(item.cause==="turn.continue")return state.turns.some(t=>t.id===item.objectId&&continuationIsCurrent(state,t));
  if(item.cause==="delivery.ready")return item.memberId===state.room.coordinatorId&&deliveryWorkVersion(state,goal.id)===item.objectVersion;
  return item.memberId===state.room.coordinatorId;
}

/** Synchronous transition effects run inside every commit, including material
 * completion and invocation finalization. This never invokes a provider. */
export function enqueueRoomWakeups(before:RoomState,state:RoomState,events:RoomEventDraft[]):void {
  const enqueue=(cause:Work["cause"],memberId:string|null,goalId:string,taskId:string|null,objectId:string,objectVersion:string|null)=>{
    const goal=state.goals.find(g=>g.id===goalId);
    if(!memberId||!goal||goal.state==="queued"||closedRoomGoal(goal.state)||state.room.state!=="open")return;
    if(state.outbox.some(o=>o.cause===cause&&o.memberId===memberId&&o.goalId===goalId&&o.goalGeneration===goal.generation&&o.objectId===objectId&&o.objectVersion===objectVersion))return;
    let event=events.find(e=>e.type===cause&&e.entityId===objectId&&e.goalId===goalId);
    if(!event) {event={id:randomUUID(),type:cause,actorId:"user",entityId:objectId,goalId,message:"业务状态已具备后续协作条件"};events.push(event);}
    state.outbox.push({id:randomUUID(),eventId:event.id,goalId,goalGeneration:goal.generation,memberId,taskId,objectId,objectVersion,cause,state:"queued",turnId:null});
  };
  for(const goal of state.goals)if(goal.state==="active"&&(before.goals.find(g=>g.id===goal.id)?.state!=="active"||before.room.coordinatorId!==state.room.coordinatorId))enqueue("goal.activated",state.room.coordinatorId,goal.id,null,goal.id,String(goal.revision));
  for(const message of state.messages)if(message.goalId&&message.to!=="user"&&message.deliveryState==="queued"&&message.kind!=="notification"&&!before.messages.some(m=>m.id===message.id))enqueue("message.received",message.to,message.goalId,message.taskId,message.id,null);
  for(const task of state.tasks) {
    const previous=before.tasks.find(t=>t.id===task.id);
    if(!["running","done","cancelled","failed","interrupted","todo"].includes(task.state)) {
      const remaining=task.waitingOn.filter(w=>!roomWaitResolved(state,w,{memberId:task.ownerId!,goalId:task.goalId,taskId:task.id}));
      const dependencyReady=task.state==="waiting_dependency"&&task.dependsOn.every(id=>state.tasks.some(t=>t.id===id&&(!!t.waiver||(t.state==="done"&&!t.stale))));
      const userReply=task.state==="waiting_user"&&!remaining.length&&state.messages.some(m=>m.authorId==="user"&&m.to===task.ownerId&&m.taskId===task.id&&m.goalId===task.goalId&&m.deliveryState==="queued"&&!before.messages.some(prior=>prior.id===m.id));
      if(remaining.length!==task.waitingOn.length||dependencyReady||userReply) {task.waitingOn=remaining;task.state=roomTaskReadyState(state,task);task.revision++;}
    }
    if((task.state==="ready"||task.state==="needs_revision")&&(!previous||previous.state!==task.state||previous.revision!==task.revision))enqueue(task.state==="needs_revision"?"review.revise":"task.ready",task.ownerId,task.goalId,task.id,task.id,String(task.revision));
    if(task.state==="todo"&&(!previous||previous.state!=="todo"||previous.revision!==task.revision))enqueue("task.proposed",state.room.coordinatorId,task.goalId,task.id,task.id,String(task.revision));
    if(task.state==="in_review"||task.state==="running") {
      for(const version of state.artifactVersions.filter(v=>v.taskId===task.id&&!v.branch&&!v.stale)) {
        if([...state.artifactVersions].reverse().find(v=>v.artifactId===version.artifactId&&!v.branch)?.id!==version.id)continue;
        if(!state.reviews.some(r=>r.artifactVersionId===version.id&&!r.stale))enqueue("artifact.in_review",task.reviewerId??state.room.coordinatorId,task.goalId,task.id,version.id,`${version.id}:${task.reviewerId??"unassigned"}`);
      }
    }
  }
  for(const turn of state.turns) {
    if(turn.goalId&&continuationIsCurrent(state,turn))enqueue("turn.continue",turn.memberId,turn.goalId,turn.taskId,turn.id,null);
    const previous=before.turns.find(t=>t.id===turn.id);
    if(!previous||!activeRoomTurn(previous.state)||activeRoomTurn(turn.state))continue;
    const delivery=turn.state==="succeeded"?"responded":turn.state==="cancelled"?"cancelled":turn.state==="interrupted"?"claimed":"failed";
    for(const item of state.outbox.filter(o=>o.turnId===turn.id&&["claimed","delivered"].includes(o.state)))item.state=delivery;
    const snapshot=state.contextSnapshots.find(s=>s.id===turn.contextSnapshotId)!;
    for(const m of state.messages.filter(m=>snapshot.triggerMessageIds.includes(m.id)&&["claimed","delivered"].includes(m.deliveryState)))m.deliveryState=delivery;
  }
  for(const goal of state.goals) {
    const version=deliveryWorkVersion(state,goal.id);
    if(version)enqueue("delivery.ready",state.room.coordinatorId,goal.id,null,goal.id,version);
  }
  for(const item of state.outbox)if(item.state==="queued"&&!roomWorkIsCurrent(state,item))item.state="cancelled";
}
