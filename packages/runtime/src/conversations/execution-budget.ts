import { EXECUTION_CALL_SAFETY_CAP, EXECUTION_COORDINATOR_CALL_LIMIT, EXECUTION_MEMBER_CALL_LIMIT, type Conversation, type ConversationExecution } from "@agentmesh/core";

type Message = NonNullable<Conversation["transport"]>["messages"][number];
type Turn = NonNullable<Conversation["turns"]>[number];
type Budget = ConversationExecution["budget"];
type Bucket = NonNullable<Budget["coordinator"]> | NonNullable<Budget["members"]>[number];

export type ExecutionCallBucket = { kind: "coordinator" } | { kind: "member"; participantId: string };
export const coordinatorBucket = (): ExecutionCallBucket => ({ kind: "coordinator" });
export const memberBucket = (participantId: string): ExecutionCallBucket => ({ kind: "member", participantId });

export function executionCallBucket(value: Conversation, execution: ConversationExecution, message: Pick<Message, "delegationId">, participantId: string): ExecutionCallBucket {
  const root = value.transport?.messages.find(item => item.id === execution.rootMessageId);
  const coordinatorRole = root?.routing?.mode === "coordinated" || execution.budget.coordinator !== undefined || execution.delegations.length > 0;
  return coordinatorRole && !message.delegationId ? coordinatorBucket() : memberBucket(participantId);
}

export function newExecutionCallBudget(message: Message, participantId: string, maxDurationMs: number): Budget {
  const coordinated = message.routing?.mode === "coordinated";
  const coordinatorParticipantId = message.routing?.mode === "coordinated" ? message.routing.coordinatorParticipantId : undefined;
  const memberIds = coordinated
    ? [...new Set([participantId, coordinatorParticipantId, ...(message.effectiveParticipantIds ?? []), ...message.addressedParticipantIds].filter((id): id is string => !!id))]
    : [participantId];
  const coordinator = coordinated ? { limit: EXECUTION_COORDINATOR_CALL_LIMIT, charged: 0, reserved: 0 } : undefined;
  const members = memberIds.map(id => ({ participantId: id, limit: EXECUTION_MEMBER_CALL_LIMIT, charged: 0, reserved: 0 }));
  const capacity = (coordinator?.limit ?? 0) + members.reduce((sum, bucket) => sum + bucket.limit, 0);
  return { calls: 0, maxCalls: Math.min(EXECUTION_CALL_SAFETY_CAP, capacity), elapsedMs: 0, maxDurationMs,
    ...(coordinator ? { coordinator } : {}), members };
}

function ensureMemberBucket(execution: ConversationExecution, participantId: string, grantDefaultAllowance = true) {
  const members = execution.budget.members;
  let bucket = members.find(item => item.participantId === participantId);
  if (bucket) return bucket;
  const previousCapacity = (execution.budget.coordinator?.limit ?? 0) + members.reduce((sum, item) => sum + item.limit, 0);
  const trackedCeiling = Math.min(EXECUTION_CALL_SAFETY_CAP, previousCapacity);
  bucket = { participantId, limit: grantDefaultAllowance ? EXECUTION_MEMBER_CALL_LIMIT : 0, charged: 0, reserved: 0 };
  members.push(bucket);
  if (grantDefaultAllowance && execution.budget.maxCalls >= trackedCeiling) {
    const safetyRoom = Math.max(0, EXECUTION_CALL_SAFETY_CAP - execution.budget.maxCalls);
    execution.budget.maxCalls += Math.min(EXECUTION_MEMBER_CALL_LIMIT, safetyRoom);
  }
  return bucket;
}

/** A direct owner that delegates gains the coordinator role bucket for disposition, summary and retries. */
export function ensureExecutionCoordinatorBudget(execution: ConversationExecution): void {
  if (execution.budget.coordinator) return;
  const previousCapacity = execution.budget.members.reduce((sum, bucket) => sum + bucket.limit, 0);
  const trackedCeiling = Math.min(EXECUTION_CALL_SAFETY_CAP, previousCapacity);
  execution.budget.coordinator = { limit: EXECUTION_COORDINATOR_CALL_LIMIT, charged: 0, reserved: 0 };
  if (execution.budget.maxCalls >= trackedCeiling) {
    const room = Math.max(0, EXECUTION_CALL_SAFETY_CAP - execution.budget.maxCalls);
    execution.budget.maxCalls += Math.min(EXECUTION_COORDINATOR_CALL_LIMIT, room);
  }
}

function findBucket(execution: ConversationExecution, bucket: ExecutionCallBucket): Bucket | undefined {
  return bucket.kind === "coordinator" ? execution.budget.coordinator : execution.budget.members.find(item => item.participantId === bucket.participantId);
}

export function executionCallBucketUsed(bucket: Bucket): number {
  return bucket.charged + bucket.reserved;
}

function effectiveBucketLimit(execution: ConversationExecution, bucket: ExecutionCallBucket, reserveClosing: boolean): number | undefined {
  const found = findBucket(execution, bucket);
  if (!found) return bucket.kind === "member" ? EXECUTION_MEMBER_CALL_LIMIT : undefined;
  return reserveClosing && bucket.kind === "coordinator" ? Math.max(0, found.limit - 1) : found.limit;
}

export function executionGlobalLimit(execution: ConversationExecution, reserveClosing: boolean): number {
  return reserveClosing ? Math.max(0, execution.budget.maxCalls - 1) : execution.budget.maxCalls;
}

export function executionBucketHasCapacity(execution: ConversationExecution, bucket: ExecutionCallBucket, reserveClosing: boolean, queued = 0): boolean {
  const found = findBucket(execution, bucket);
  const used = found ? executionCallBucketUsed(found) : 0;
  const limit = effectiveBucketLimit(execution, bucket, reserveClosing);
  return limit !== undefined && used + queued < limit && execution.budget.calls + queued < executionGlobalLimit(execution, reserveClosing);
}

export function reserveExecutionCall(execution: ConversationExecution, turn: Turn, bucket: ExecutionCallBucket): void {
  const found = bucket.kind === "coordinator" ? execution.budget.coordinator : ensureMemberBucket(execution, bucket.participantId);
  if (!found) throw new Error("EXECUTION_COORDINATOR_BUDGET_MISSING");
  found.reserved++;
  execution.budget.calls++;
  turn.budgetBucket = bucket.kind;
  turn.budgetState = "reserved";
}

/** Convert the claim's reservation into a charge, or release it when the provider never started. */
export function settleExecutionCall(execution: ConversationExecution, turn: Pick<Turn, "budgetBucket" | "budgetState" | "participantId">, started: boolean): boolean {
  if (!turn.budgetBucket || turn.budgetState !== "reserved") return false;
  const bucket = turn.budgetBucket === "coordinator" ? execution.budget.coordinator : execution.budget.members.find(item => item.participantId === turn.participantId);
  if (!bucket || bucket.reserved <= 0) return false;
  bucket.reserved--;
  if (started) bucket.charged++;
  else if (execution.budget.calls > 0) execution.budget.calls--;
  turn.budgetState = started ? "charged" : "released";
  return true;
}

export function expandExecutionCallBucket(execution: ConversationExecution, calls: number, target?: ExecutionCallBucket): "expanded" | "missing" {
  const selected = target;
  if (!selected) return "missing";
  const bucket = selected.kind === "coordinator" ? execution.budget.coordinator : ensureMemberBucket(execution, selected.participantId, false);
  if (!bucket) return "missing";
  bucket.limit += calls;
  execution.budget.maxCalls += calls;
  return "expanded";
}
