import type { Conversation, ConversationTransport } from "@agentmesh/core";
import { pendingSessionDecisionsForParticipant } from "./session-decisions.js";
import { pendingWorkCalls } from "./work-state.js";
import { canDispatchMessage } from "./dispatch-grants.js";
import { manuallyClosedTurn } from "./primary-idle.js";

type Message = ConversationTransport["messages"][number];
export function deliveryStatus(message: Message, value?: Conversation): Message["status"] {
  const closedTurn = (turnId: string | undefined) => {
    if (!value || !turnId) return false;
    const turn = value.turns?.find(item => item.id === turnId);
    return !!turn && manuallyClosedTurn(value, turn);
  };
  const closedExecutionOwners = new Set((value?.executions ?? []).filter(execution => execution.manualClose && execution.rootMessageId === message.id)
    .map(execution => execution.ownerParticipantId));
  const deliveries = (message.deliveries ?? []).filter(item => !(item.state === "unknown" && closedTurn(item.turnId)));
  if (deliveries.some(item => item.state === "unknown")) return "unknown";
  if (deliveries.some(item => item.state === "starting" || item.state === "running")) return "running";
  const recipients = (message.effectiveParticipantIds ?? message.addressedParticipantIds).filter(id => !closedExecutionOwners.has(id));
  if (recipients.some(id => !deliveries.some(item => item.participantId === id))) return "queued";
  if (deliveries.some(item => item.state === "failed")) return "failed";
  return deliveries.every(item => item.state === "succeeded") ? "succeeded" : "cancelled";
}

export function coordinatedQueueHolders(value: Conversation) {
  return (value.executions ?? []).filter(e => !e.manualClose && e.state !== "paused" && (!["completed", "failed", "cancelled"].includes(e.state) || value.turns?.some(t => t.executionId === e.id && ["starting", "running", "unknown"].includes(t.state))))
    .flatMap(e => {
      const root = value.transport?.messages.find(m => m.id === e.rootMessageId);
      return root?.routing?.mode === "coordinated" ? [{ root, execution: e, participantId: root.routing.coordinatorParticipantId }] : [];
    });
}
/** Tool continuations and delegated steps remain part of the original request's place in the queue. */
export function historySequence(value: Conversation, message: Message): number {
  if (message.executionId) {
    const execution = value.executions?.find(e => e.id === message.executionId);
    return value.transport?.messages.find(source => source.id === execution?.rootMessageId)?.sequence ?? message.sequence;
  }
  const work = message.internal ? value.work?.find(work => work.goal.id === message.workItemId) : undefined;
  if (!work) return message.sequence;
  return value.transport?.messages.find(source => source.id === work.authority.originMessageId)?.sequence ?? message.sequence;
}
/** Scheduling priority only. History/causal cutoffs use historySequence instead. */
export function queueSequence(value: Conversation, message: Message): number {
  return message.dispatchOrder ?? historySequence(value, message);
}

export function queueRecipients(value: Conversation, message: Message): string[] {
  const work = value.work?.find(work => work.goal.id === message.workItemId);
  const task = work?.tasks.find(task => task.id === message.taskId);
  return work ? [task ? (message.reviewTask ? task.reviewerId! : task.ownerId!) : work.authority.coordinatorParticipantId]
    : message.effectiveParticipantIds ?? message.addressedParticipantIds;
}

/** A delivery is ordered only against earlier messages for this member, including unresolved routing. */

function taskDependsOn(work: NonNullable<Conversation["work"]>[number], task: NonNullable<Conversation["work"]>[number]["tasks"][number], targetId: string, seen = new Set<string>()): boolean {
  if (seen.has(task.id)) return false;
  seen.add(task.id);
  const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
  return [...task.dependsOn, ...children.map(child => child.id)].some(id => id === targetId
    || (() => { const dep = work.tasks.find(item => item.id === id); return !!dep && taskDependsOn(work, dep, targetId, seen); })());
}

export function isMemberQueueHead(value: Conversation, message: Message, participantId: string): boolean {
  const sequence = queueSequence(value, message);
  const currentRoot = message.executionId ? value.executions?.find(e => e.id === message.executionId)?.rootMessageId : message.id;
  if (coordinatedQueueHolders(value).some(holder => {
    if (holder.participantId !== participantId || holder.root.id === currentRoot) return false;
    if (message.dispatchOrder !== undefined) {
      const holderPriority = holder.root.dispatchOrder ?? historySequence(value, holder.root);
      return holderPriority <= queueSequence(value, message);
    }
    return !(canDispatchMessage(value, message) && !canDispatchMessage(value, holder.root));
  })) return false;
  const waiting = pendingSessionDecisionsForParticipant(value, participantId);
  return !(value.transport?.messages ?? []).some(previous => {
    if (previous.senderParticipantId || previous.status === "cancelled") return false;
    // A grant created by an explicit pause-time send/revision makes older frozen inputs dormant
    // for this dispatch. They keep their order and become visible again when the conversation resumes.
    if (canDispatchMessage(value, message) && !canDispatchMessage(value, previous)) return false;
    const earlier = queueSequence(value, previous);
    if (earlier > sequence || earlier === sequence && previous.sequence >= message.sequence || !queueRecipients(value, previous).includes(participantId)) return false;
    // A failed delivery waiting for the person's new-session choice keeps this member's later
    // messages behind it; other members and completed work are unaffected.
    if (waiting.some(record => record.messageId === previous.id)) return true;
    if (["pending", "classifying", "needs_user_choice"].includes(previous.intentStatus ?? "")) return true;
    if (previous.intentStatus === "failed" || !["queued", "running", "unknown"].includes(previous.status)) return false;
    const memberDelivery = previous.deliveries?.find(delivery => delivery.participantId === participantId);
    if (previous.status === "unknown" && memberDelivery && (memberDelivery.state !== "unknown" || (() => {
      const turn = value.turns?.find(turn => turn.id === memberDelivery.turnId);
      return !!turn && manuallyClosedTurn(value, turn);
    })())) return false;
    const work = value.work?.find(work => work.goal.id === previous.workItemId);
    if (work && ["completed", "cancelled", "failed"].includes(work.goal.state)) return false;
    // Queued tool continuations and pending supplement sources wait with suspended work and must
    // not hold the member queue; they keep their receipt/order and become runnable on resume.
    if (work && work.goal.state !== "active" && previous.internal && previous.runtime === "read-result") return false;
    if (work && work.goal.state !== "active" && work.supplements?.some(item => item.messageId === previous.id && item.state === "pending")) return false;
    if (work && work.goal.state === "paused") return false;
    // An upstream step that unblocks an earlier queued tool continuation may run ahead of it,
    // so the same-member dependency does not deadlock the queue; the continuation keeps its receipt.
    if (message.taskId && work && message.workItemId === previous.workItemId && previous.internal
      && previous.runtime === "read-result" && previous.taskId) {
      const previousTask = work.tasks.find(task => task.id === previous.taskId);
      if (previousTask && taskDependsOn(work, previousTask, message.taskId)) return false;
    }
    // A necessary step (execution or review) may overtake an earlier coordinator continuation
    // when the continuation yields the reserved non-closing call to pending work.
    if (message.taskId && work && message.workItemId === previous.workItemId && previous.internal && !previous.taskId && !previous.senderParticipantId) {
      const budget = work.goal.budget, nonClosing = Math.max(0, budget.maxCalls - budget.reservedClosingCalls);
      const pending = pendingWorkCalls(value, work, { excludeAwaitingSupplement: true });
      const futureCalls = pending.reviews + pending.executions + pending.futureReviews;
      if (futureCalls > 0 && nonClosing - budget.chargedCalls <= futureCalls) return false;
    }
    if (work?.closingMessageId && work.closingMessageId !== previous.id) {
      const closing = value.transport?.messages.find(item => item.id === work.closingMessageId);
      if (closing?.inputMessageIds?.includes(previous.id)
        && work.supplements?.some(item => item.messageId === previous.id && item.state === "pending")) return false;
    }
    if (previous.executionId && value.executions?.find(e => e.id === previous.executionId)?.state !== "active") return false;
    const delivery = previous.deliveries?.find(delivery => delivery.participantId === participantId);
    if (delivery?.state === "unknown") {
      const turn = value.turns?.find(turn => turn.id === delivery.turnId);
      if (turn && manuallyClosedTurn(value, turn)) return false;
    }
    return !delivery || ["starting", "running", "unknown"].includes(delivery.state);
  });
}
