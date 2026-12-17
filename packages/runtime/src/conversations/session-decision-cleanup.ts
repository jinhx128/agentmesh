import type { Conversation } from "@agentmesh/core";
import { cancelSessionDecisionDelivery, resolveSessionDecision, unresolvedSessionDecisions, type SessionDecisionRecord } from "./session-decisions.js";
import { cancelDecisionExecutionTarget } from "./message-executions.js";
import { rollbackSupplementGates, workTerminal } from "./work-status.js";
import { queueWorkContinuation } from "./work-controls.js";

/** Releases queued work dispatches while preserving tool-result continuations for resume. */
export function releaseQueuedWorkMessages(value: Conversation, work: NonNullable<Conversation["work"]>[number]): void {
  for (const message of value.transport?.messages ?? []) {
    if (message.workItemId !== work.goal.id || message.status !== "queued" || !message.internal) continue;
    // Tool receipts stay queued with their dispatch link so resume sends the results, not the
    // original task again; member-queue skips them while the work is waiting.
    if (message.runtime === "read-result") continue;
    message.status = "cancelled";
    if (message.taskId) {
      const input = work.taskInputs?.[message.taskId];
      if (input?.dispatchMessageId === message.id) input.dispatchMessageId = null;
    }
    if (work.closingMessageId === message.id) work.closingMessageId = null;
  }
}

/** Settles a delivery and the frozen state it still owns when a session decision can no longer be answered. */
export function abandonSessionDecision(value: Conversation, record: SessionDecisionRecord, state: string, mode: "cancel" | "supersede" | "handoff" | "drop", decision?: "replace" | "cancel", settleSiblings = true): void {
  if (!unresolvedSessionDecisions(value).some(item => item.id === record.id)) return;
  const turn = value.turns?.find(item => item.id === record.attemptId);
  cancelSessionDecisionDelivery(value, record);
  const work = record.workItemId ? value.work?.find(item => item.goal.id === record.workItemId) : undefined;
  const closingDecision = work?.closingMessageId === record.messageId;
  if ((mode === "cancel" || mode === "supersede") && work) {
    let released = false;
    for (const item of work.supplements ?? []) {
      if (item.state !== "pending" || item.messageId !== record.messageId && !closingDecision) continue;
      item.state = "undelivered"; released = true;
      const source = value.transport?.messages.find(message => message.id === item.messageId);
      if (source?.status === "queued") source.status = "cancelled";
    }
    if (released) rollbackSupplementGates(value, work);
  }
  if (closingDecision && work) {
    const closing = value.transport?.messages.find(message => message.id === work.closingMessageId);
    if (closing?.runtime === "read-result") work.closingEvidenceIds = [...new Set([...(work.closingEvidenceIds ?? []), closing.id])];
    work.closingMessageId = null;
  }
  if (mode !== "drop" && work && !workTerminal(work.goal.state)) {
    const authority = record.authorityRevision ?? turn?.authorityRevision;
    const authorityMatches = authority === undefined || work.authority.authorityRevision === authority;
    const task = record.taskId ? work.tasks.find(item => item.id === record.taskId) : undefined;
    const taskMatches = !!task && (turn?.reviewTask || record.reviewTask ? task.reviewerId : task.ownerId) === record.participantId
      && (record.taskRevision === undefined || task.revision === record.taskRevision)
      && !["done", "failed", "cancelled"].includes(task.state);
    const reviewTask = record.reviewTask === true || turn?.reviewTask === true;
    if (mode === "handoff") {
      if (task && taskMatches) {
        task.state = "failed"; task.revision++;
        const input = work.taskInputs?.[task.id];
        if (input) input.failure = { taskRevision: task.revision, stage: reviewTask ? "review" : "execute", noticeMessageId: null, code: "SESSION_DECISION_CANCELLED" };
      }
    } else if (authorityMatches) {
      if (task && taskMatches) {
        const input = work.taskInputs?.[task.id];
        if (input) {
          input.dispatchMessageId = null; delete input.failure;
          if (mode === "cancel" || mode === "supersede") input.cancelledDecision = true;
        }
        // A submitted step whose review failed keeps its result and review stage: resuming retries
        // only the review, never the completed execution.
        if (reviewTask) task.state = "in_review";
        else { task.state = "interrupted"; task.revision++; }
      }
      // A stale task decision (for example after task rework moved the step) must not pause the
      // current goal; only a decision that still owns its task or the coordinator can do that.
      if (!record.taskId || taskMatches) {
        const pausePending = work.goal.state === "paused" || work.pendingControl?.kind === "pause";
        if (pausePending) {
          if (work.workSuspendedState !== undefined) work.workSuspendedState = "waiting_user";
          else if (work.conversationSuspendedState !== undefined) work.conversationSuspendedState = "waiting_user";
          else if (work.pendingControl?.kind === "pause") work.workSuspendedState = "waiting_user";
          if (work.goal.state !== "paused") { work.goal.state = "waiting_user"; work.goal.revision++; }
        } else { work.goal.state = "waiting_user"; work.goal.revision++; }
        // Other already-queued step dispatches wait with the work; release them from member
        // queues so independent messages can run. Their tasks stay ready for an explicit resume.
        releaseQueuedWorkMessages(value, work);
      }
    }
  }
  cancelDecisionExecutionTarget(value, record);
  resolveSessionDecision(value, record.id, state, decision);
  // Cancelling one plain-round step cancels its siblings; their choices must not stay pending or
  // leave deliveries retryable after the execution is terminal.
  if (settleSiblings && (mode === "cancel" || mode === "supersede") && record.executionId) {
    const execution = value.executions?.find(item => item.id === record.executionId);
    if (execution) {
      for (let other = unresolvedSibling(value, execution, record.id); other; other = unresolvedSibling(value, execution, record.id)) {
        abandonSessionDecision(value, other, state === "superseded" ? "superseded" : "cancelled", state === "superseded" ? "supersede" : "cancel");
      }
    }
  }
}

/** Settles every choice whose execution or delegated step can no longer continue. */
export function settleOrphanedExecutionDecisions(value: Conversation): void {
  for (let record = orphanedExecutionDecision(value); record; record = orphanedExecutionDecision(value)) {
    abandonSessionDecision(value, record, "cancelled", "cancel");
  }
}

function orphanedExecutionDecision(value: Conversation): SessionDecisionRecord | undefined {
  return unresolvedSessionDecisions(value).find(record => {
    if (!record.executionId) return false;
    const execution = value.executions?.find(item => item.id === record.executionId);
    if (!execution) return false;
    if (["completed", "failed", "cancelled"].includes(execution.state)) return true;
    const edge = record.delegationId ? execution.delegations.find(item => item.id === record.delegationId) : undefined;
    return !!edge && ["done", "failed", "cancelled"].includes(edge.state);
  });
}

function unresolvedSibling(value: Conversation, execution: NonNullable<Conversation["executions"]>[number], currentId: string): SessionDecisionRecord | undefined {
  const terminal = ["completed", "failed", "cancelled"].includes(execution.state);
  return unresolvedSessionDecisions(value).find(record => {
    if (record.id === currentId || record.executionId !== execution.id) return false;
    if (terminal) return true;
    const edge = record.delegationId ? execution.delegations.find(item => item.id === record.delegationId) : undefined;
    return !!edge && ["done", "failed", "cancelled"].includes(edge.state);
  });
}

/** Closes every pending choice for a work item when its coordination authority is handed off. */
export function abandonWorkSessionDecisions(value: Conversation, workItemId: string): void {
  for (const record of unresolvedSessionDecisions(value).filter(item => item.workItemId === workItemId)) {
    abandonSessionDecision(value, record, "superseded", "handoff");
  }
  const work = value.work?.find(item => item.goal.id === workItemId);
  if (work && !workTerminal(work.goal.state)) queueWorkContinuation(value, work, { handoff: true });
}
