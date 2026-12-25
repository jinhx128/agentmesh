/** Test-only builder for the required per-role/per-member execution budget shape. */
export function testExecutionBudget(calls: number, maxCalls: number, elapsedMs = 0, maxDurationMs = 300_000, participantId = "a", options: { coordinated?: boolean; members?: string[] } = {}) {
  if (options.coordinated) {
    const memberIds = [...new Set(options.members ?? [participantId])];
    const coordinatorLimit = Math.max(6, calls);
    return {
      calls, maxCalls, elapsedMs, maxDurationMs,
      coordinator: { limit: coordinatorLimit, charged: calls, reserved: 0 },
      members: memberIds.map(id => ({ participantId: id, limit: 2, charged: 0, reserved: 0 })),
    };
  }
  return {
    calls, maxCalls, elapsedMs, maxDurationMs,
    members: [{ participantId, limit: Math.max(calls, maxCalls, 1), charged: calls, reserved: 0 }],
  };
}
