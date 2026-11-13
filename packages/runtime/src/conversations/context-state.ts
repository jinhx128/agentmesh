import { z } from "zod";
import { createHash } from "node:crypto";
import type { Conversation } from "@agentmesh/core";

const State = z.object({ executionId: z.string(), rootMessageId: z.string(), executionRevision: z.number(), state: z.string(), waitingReason: z.string().optional(),
  sourceMessageIds: z.array(z.string()), boundary: z.number().optional(),
  members: z.array(z.object({ participantId: z.string(), state: z.string(), code: z.string().optional() })) });
export type RequestState = Omit<z.infer<typeof State>, "boundary"> & { stateRevision: string };
export const executionStateSnapshot = (value: Conversation) => new Map((value.executions ?? []).map(e => [e.id, JSON.stringify(e)]));
export function executionStateChanges(value: Conversation, before: Map<string, string>, causeMessageId?: string) {
  const boundaries = new Map<string, number>();
  for (const event of value.transport?.events ?? []) for (const raw of Array.isArray(event.payload.executionStates) ? event.payload.executionStates : []) {
    const s = State.safeParse(raw); if (s.success && s.data.boundary !== undefined) boundaries.set(s.data.executionId, Math.max(boundaries.get(s.data.executionId) ?? 0, s.data.boundary));
  }
  return (value.executions ?? []).filter(e => before.get(e.id) !== JSON.stringify(e)).map(e => ({ executionId: e.id, rootMessageId: e.rootMessageId, executionRevision: e.revision, state: e.state,
    ...(e.waitingReason ? { waitingReason: e.waitingReason } : {}),
    sourceMessageIds: [...new Set([e.rootMessageId, ...(causeMessageId ? [causeMessageId] : []), ...(e.resultMessageId ? [e.resultMessageId] : []), ...e.delegations.flatMap(d => [...d.inputMessageIds, d.dispatchMessageId, d.resultMessageId, d.reviewMessageId].filter((id): id is string => !!id))])],
    ...(!causeMessageId || boundaries.has(e.id) ? { boundary: Math.max(boundaries.get(e.id) ?? 0, !causeMessageId ? (value.transport?.messages.length ?? 0) + 1 : 0) } : {}),
    members: e.delegations.map(d => ({ participantId: d.ownerParticipantId, state: d.state, ...(d.failureCode ? { code: d.failureCode } : {}) })) }));
}
export function requestStateCandidates(value: Conversation, allowed: Set<string>, cutoff: number): RequestState[] {
  const states = new Map<string, RequestState>();
  for (const event of value.transport?.events ?? []) {
    for (const raw of Array.isArray(event.payload.executionStates) ? event.payload.executionStates : []) {
      const parsed = State.safeParse(raw); if (!parsed.success) continue;
      const s = parsed.data;
      if ((s.boundary ?? 0) > cutoff || !s.sourceMessageIds.every(id => allowed.has(id))) continue;
      const { boundary: _boundary, ...safe } = s;
      states.set(s.executionId, { ...safe, stateRevision: createHash("sha256").update(JSON.stringify([s.executionId, event.sequence, s])).digest("hex") });
    }
  }
  for (const e of value.executions ?? []) if (!states.has(e.id) && allowed.has(e.rootMessageId)) states.set(e.id, {
    executionId: e.id, rootMessageId: e.rootMessageId, executionRevision: 0, stateRevision: "unavailable", state: "unavailable_at_this_boundary", sourceMessageIds: [e.rootMessageId], members: [],
  });
  return [...states.values()];
}
