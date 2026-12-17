import type { Conversation } from "@agentmesh/core";
export const workTerminal = (state: string) => ["completed", "failed", "cancelled"].includes(state);
export const workLive = (state: string) => ["active", "paused", "waiting_user", "ready_for_user"].includes(state);

/** Restores waiting tasks and ended closing identities when work is explicitly reactivated. */
export function reactivateWorkTasks(value: Conversation, work: NonNullable<Conversation["work"]>[number], options?: { awaitingSupplement?: boolean }): void {
  const delegated = work.tasks.filter(task => work.taskInputs?.[task.id]);
  const delegatedDone = delegated.length > 0 && delegated.every(task => task.state === "done");
  for (const task of work.tasks) {
    if (!work.taskInputs?.[task.id]) {
      if (["waiting_user", "ready_for_user"].includes(task.state)) {
        task.state = delegatedDone ? "done" : "ready"; task.revision++; task.nextStep = null;
      }
      continue;
    }
    const pending = value.transport?.messages.find(message => message.workItemId === work.goal.id && message.taskId === task.id
      && ["queued", "running"].includes(message.status));
    if (task.state === "waiting_user" && !options?.awaitingSupplement && !pending) continue;
    if (!["waiting_user", "interrupted"].includes(task.state)) continue;
    task.state = pending?.reviewTask ? "in_review" : "ready"; task.revision++;
    delete work.taskInputs[task.id].cancelledDecision;
    if (options?.awaitingSupplement && !pending?.reviewTask) work.taskInputs[task.id].awaitingSupplement = true;
    if (!pending) work.taskInputs[task.id].dispatchMessageId = null;
  }
}

/** A task whose dependency chain cannot progress without coordinator/user action. */
export function taskDependencyBlocked(work: NonNullable<Conversation["work"]>[number], task: NonNullable<Conversation["work"]>[number]["tasks"][number],
  options?: { excludeAwaitingSupplement?: boolean }, seen = new Set<string>()): boolean {
  const pendingSupplement = (work.supplements ?? []).some(item => item.state === "pending");
  const children = work.tasks.filter(child => work.taskInputs?.[child.id]?.parentTaskId === task.id);
  const dependencies = [...task.dependsOn, ...children.map(child => child.id)];
  return dependencies.some(id => {
    if (seen.has(id)) return false;
    const dep = work.tasks.find(item => item.id === id);
    if (!dep) return true;
    if (["failed", "cancelled", "needs_revision"].includes(dep.state)) return true;
    const input = work.taskInputs?.[dep.id];
    if (input?.failure && input.failure.taskRevision === dep.revision) return true;
    if (options?.excludeAwaitingSupplement && pendingSupplement && (input?.awaitingSupplement || dep.state === "waiting_user" && !input?.cancelledDecision)) return true;
    if (dep.state === "waiting_user") {
      if (!pendingSupplement || input?.cancelledDecision) return true;
    }
    if (dep.state !== "done" && taskDependencyBlocked(work, dep, options, new Set([...seen, task.id]))) return true;
    return false;
  });
}

/** Review dispatches that still need a call: unqueued, queued, cancelled, failed, or waiting on a safe-failure choice. */
export function pendingReviewCalls(value: Conversation, work: NonNullable<Conversation["work"]>[number]): number {
  return work.tasks.filter(task => {
    const input = work.taskInputs?.[task.id];
    if (!input || task.state !== "in_review" || !task.reviewerId) return false;
    if (input.failure && input.failure.taskRevision === task.revision) return false;
    if (taskDependencyBlocked(work, task)) return false;
    if (!input.dispatchMessageId) return true;
    const dispatch = value.transport?.messages.find(message => message.id === input.dispatchMessageId);
    if (!dispatch || !dispatch.reviewTask) return true;
    return ["queued", "cancelled", "failed"].includes(dispatch.status);
  }).length;
}

/** True while a user-cancelled decision still owns an unfinished delegated step. */
export function hasCancelledDecisionTask(work: NonNullable<Conversation["work"]>[number]): boolean {
  return work.tasks.some(task => !["done", "failed", "cancelled"].includes(task.state) && work.taskInputs?.[task.id]?.cancelledDecision);
}

export function clearSupplementGates(work: NonNullable<Conversation["work"]>[number]): void {
  for (const input of Object.values(work.taskInputs ?? {})) delete input.awaitingSupplement;
}

export function rollbackSupplementGates(value: Conversation, work: NonNullable<Conversation["work"]>[number], allowPending = false): void {
  if (!allowPending && (work.supplements ?? []).some(item => item.state === "pending")) return;
  for (const task of work.tasks) {
    const input = work.taskInputs?.[task.id];
    if (!input?.awaitingSupplement || task.state !== "ready") continue;
    const liveTurn = value.turns?.some(turn => turn.workItemId === work.goal.id && turn.taskId === task.id && ["starting", "running", "unknown"].includes(turn.state));
    const liveMessage = value.transport?.messages.some(other => other.workItemId === work.goal.id && other.taskId === task.id && ["queued", "running", "unknown"].includes(other.status));
    if (liveTurn || liveMessage) continue;
    task.state = "waiting_user"; task.revision++; delete input.awaitingSupplement; input.dispatchMessageId = null;
  }
}
