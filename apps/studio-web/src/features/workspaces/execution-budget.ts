type Bucket = { limit: number; charged: number; reserved: number };
type MemberBucket = Bucket & { participantId: string };
type Budget = { calls: number; maxCalls: number; coordinator?: Bucket; members: MemberBucket[] };
type ExecutionLike = { id?: string; rootMessageId?: string; budget: Budget; delegations?: readonly unknown[] };
type MessageLike = { id?: string; executionId?: string; status?: string; senderParticipantId?: string; delegationId?: string;
  effectiveParticipantIds?: readonly string[]; addressedParticipantIds?: readonly string[] };
type Target = { kind: "coordinator" } | { kind: "member"; participantId: string };

const used = (bucket: Bucket) => bucket.charged + bucket.reserved;

export function executionBudgetLabel(execution: ExecutionLike, names: ReadonlyMap<string, string>): string {
  const budget = execution.budget;
  const parts = [`调用 ${budget.calls}/${budget.maxCalls}`];
  if (budget.coordinator) parts.push(`协调 ${used(budget.coordinator)}/${budget.coordinator.limit}`);
  for (const bucket of budget.members) parts.push(`${names.get(bucket.participantId) ?? bucket.participantId} ${used(bucket)}/${bucket.limit}`);
  return parts.join(" · ");
}

/** The allowance button expands the bucket that blocks the round; it never borrows from another member. */
export function executionBudgetExpansion(execution: ExecutionLike, names: ReadonlyMap<string, string>, messages: readonly MessageLike[] = []): { calls: number; target: Target; label: string } | undefined {
  const budget = execution.budget;
  const coordinator = budget.coordinator;
  // Prefer the concrete queued turn that is blocked. This avoids growing the coordinator bucket when the
  // actual blocked call belongs to a member (or vice versa).
  const queued = messages.find(message => message.executionId === execution.id && message.status === "queued" && !message.senderParticipantId);
  if (queued) {
    const recipient = queued.effectiveParticipantIds?.[0] ?? queued.addressedParticipantIds?.[0];
    if (recipient && queued.delegationId) {
      const bucket = budget.members.find(item => item.participantId === recipient);
      if (bucket && used(bucket) >= bucket.limit) return { calls: 2, target: { kind: "member", participantId: recipient }, label: names.get(recipient) ?? recipient };
    } else if (coordinator && used(coordinator) >= Math.max(0, coordinator.limit - 1)) {
      return { calls: 2, target: { kind: "coordinator" }, label: "协调者" };
    }
  }
  if (coordinator && (used(coordinator) >= coordinator.limit
    || (execution.delegations?.length ?? 0) > 0 && used(coordinator) >= Math.max(0, coordinator.limit - 1))) {
    return { calls: 2, target: { kind: "coordinator" }, label: "协调者" };
  }
  const member = budget.members.find(bucket => used(bucket) >= bucket.limit);
  if (member) return { calls: 2, target: { kind: "member", participantId: member.participantId }, label: names.get(member.participantId) ?? member.participantId };
  const globalBlocked = budget.calls >= budget.maxCalls || (execution.delegations?.length ?? 0) > 0 && budget.calls >= Math.max(0, budget.maxCalls - 1);
  if (!globalBlocked) return undefined;
  const fallback = coordinator ? { kind: "coordinator" as const, label: "协调者" } : budget.members[0]
    ? { kind: "member" as const, participantId: budget.members[0].participantId, label: names.get(budget.members[0].participantId) ?? budget.members[0].participantId } : undefined;
  return fallback ? { calls: 2, target: { kind: fallback.kind, ...(fallback.kind === "member" ? { participantId: fallback.participantId } : {}) } as Target, label: fallback.label } : undefined;
}
