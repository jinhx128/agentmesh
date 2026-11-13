import type { Conversation } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { coordinatedQueueHolders, queueRecipients, queueSequence } from "./member-queue.js";
import { manuallyClosedTurn } from "./primary-idle.js";

/** A root waits on another root only through an owned member or an earlier
 * member FIFO entry. Never expose this graph: hidden roots may participate. */
export function assertDelegationWaitGraph(value: Conversation): void {
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(m => [m.id, m]));
  const rootOf = (message: typeof messages[number]) => message.executionId ? value.executions?.find(e => e.id === message.executionId)?.rootMessageId ?? message.id : message.id;
  const pending = messages.filter(m => !m.senderParticipantId && ["queued", "running", "unknown", "needs_user_choice"].includes(m.status));
  const holders = coordinatedQueueHolders(value);
  const operations = pending.flatMap(m => queueRecipients(value, m).filter(id => !m.deliveries?.some(d => d.participantId === id && ["succeeded", "failed", "cancelled"].includes(d.state))).map(id => ({ root: rootOf(m), member: id, position: queueSequence(value, m) })));
  for (const e of value.executions ?? []) if (!["completed", "failed", "cancelled"].includes(e.state)) {
    for (const d of e.delegations) if (!["done", "failed", "cancelled"].includes(d.state)) operations.push({ root: e.rootMessageId, member: d.state === "reviewing" ? d.reviewerParticipantId! : d.ownerParticipantId, position: byId.get(e.rootMessageId)?.sequence ?? Infinity });
  }
  const graph = new Map<string, Set<string>>(); let edges = 0;
  const add = (from: string, to: string) => {
    if (from === to) return;
    if (!graph.has(from)) graph.set(from, new Set());
    if (!graph.get(from)!.has(to)) { graph.get(from)!.add(to); edges++; }
    if (graph.size > 512 || edges > 8192) throw new ConversationControlError(409, "DELEGATION_WAIT_GRAPH_LIMIT");
  };
  for (const op of operations) {
    for (const holder of holders) if (holder.participantId === op.member) add(op.root, holder.root.id);
    for (const turn of value.turns ?? []) if (turn.participantId === op.member && ["starting", "running", "unknown"].includes(turn.state) && !manuallyClosedTurn(value, turn)) {
      const source = byId.get(turn.messageId); if (source) add(op.root, rootOf(source));
    }
    for (const earlier of operations) if (earlier.member === op.member && earlier.position < op.position) add(op.root, earlier.root);
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (root: string) => {
    if (visiting.has(root)) throw new ConversationControlError(409, "DELEGATION_WAIT_CYCLE");
    if (visited.has(root)) return;
    visiting.add(root); for (const target of graph.get(root) ?? []) visit(target);
    visiting.delete(root); visited.add(root);
  };
  for (const root of graph.keys()) visit(root);
}
