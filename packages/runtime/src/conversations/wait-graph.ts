import type { Conversation } from "@agentmesh/core";
import { ConversationControlError } from "./control-error.js";
import { coordinatedQueueHolders, queueRecipients, queueSequence } from "./member-queue.js";
import { manuallyClosedTurn } from "./primary-idle.js";
import { canDispatchMessage } from "./dispatch-grants.js";

/** A root waits on another root only through an owned member or an earlier
 * member FIFO entry. Never expose this graph: hidden roots may participate. */
export function assertDelegationWaitGraph(value: Conversation): void {
  const messages = value.transport?.messages ?? [], byId = new Map(messages.map(m => [m.id, m]));
  const rootOf = (message: typeof messages[number]) => message.executionId ? value.executions?.find(e => e.id === message.executionId)?.rootMessageId ?? message.id : message.id;
  const pending = messages.filter(m => !m.senderParticipantId && ["queued", "running", "unknown", "needs_user_choice"].includes(m.status)
    && canDispatchMessage(value, m)
    && !(m.executionId && value.executions?.find(e => e.id === m.executionId)?.state === "paused"));
  const holders = coordinatedQueueHolders(value).filter(holder => canDispatchMessage(value, holder.root));
  const operations = pending.flatMap(m => queueRecipients(value, m).filter(id => !m.deliveries?.some(d => d.participantId === id && ["succeeded", "failed", "cancelled"].includes(d.state))).map(id => ({ root: rootOf(m), member: id, position: queueSequence(value, m), scheduled: m.dispatchOrder !== undefined })));
  for (const e of value.executions ?? []) if (!["completed", "failed", "cancelled", "paused"].includes(e.state)) {
    const root = byId.get(e.rootMessageId);
    if (!root || !canDispatchMessage(value, root)) continue;
    for (const d of e.delegations) if (!["done", "failed", "cancelled"].includes(d.state)) {
      const dispatch = d.dispatchMessageId ? byId.get(d.dispatchMessageId) : undefined;
      operations.push({ root: e.rootMessageId, member: d.state === "reviewing" ? d.reviewerParticipantId! : d.ownerParticipantId,
        position: dispatch ? queueSequence(value, dispatch) : queueSequence(value, root),
        scheduled: dispatch ? dispatch.dispatchOrder !== undefined : root.dispatchOrder !== undefined });
    }
  }
  const graph = new Map<string, Set<string>>(); let edges = 0;
  const add = (from: string, to: string) => {
    if (from === to) return;
    if (!graph.has(from)) graph.set(from, new Set());
    if (!graph.get(from)!.has(to)) { graph.get(from)!.add(to); edges++; }
    if (graph.size > 512 || edges > 8192) throw new ConversationControlError(409, "DELEGATION_WAIT_GRAPH_LIMIT");
  };
  const position = (rootId: string) => { const root = byId.get(rootId); return root ? queueSequence(value, root) : Infinity; };
  for (const op of operations) {
    for (const holder of holders) if (holder.participantId === op.member && (!op.scheduled || position(holder.root.id) <= op.position)) add(op.root, holder.root.id);
    for (const turn of value.turns ?? []) if (turn.participantId === op.member && ["starting", "running", "unknown"].includes(turn.state) && !manuallyClosedTurn(value, turn)) {
      const source = byId.get(turn.messageId); if (source) add(op.root, rootOf(source));
    }
  }
  // Adjacent FIFO predecessors have the same transitive reachability as all
  // earlier entries, without quadratic edges for ordinary message backlogs.
  const members = new Map<string, typeof operations>();
  for (const op of operations) { if (!members.has(op.member)) members.set(op.member, []); members.get(op.member)!.push(op); }
  for (const queue of members.values()) {
    queue.sort((a, b) => a.position - b.position);
    for (let i = 1; i < queue.length; i++) if (queue[i - 1].position < queue[i].position) add(queue[i].root, queue[i - 1].root);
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
