import type { ConversationTimelineEntry, ConversationView, MessageExecution } from "@agentmesh/sdk";

export type TimelineMessage = NonNullable<ConversationView["transport"]>["messages"][number];
export interface ReplyRound {
  id: string;
  root?: TimelineMessage;
  executions: MessageExecution[];
  replies: TimelineMessage[];
  final?: { messageId: string; execution: MessageExecution; previous?: MessageExecution };
}
type Row = ConversationTimelineEntry | { type: "round"; round: ReplyRound };

export type HistoricalRoles = { primary?: string; roundLead?: string };

export function historicalRoles(root: TimelineMessage | undefined, conversation: Pick<ConversationView, "primaryRevision" | "primaryParticipantId">): HistoricalRoles {
  const route = root?.routing?.mode === "coordinated" ? root.routing : undefined;
  if (route?.version === 1) return { primary: route.coordinatorParticipantId };
  if (route?.version === 2) return { roundLead: route.coordinatorParticipantId, primary: route.coordinatorSource === "primary" ? route.coordinatorParticipantId : undefined };
  return { primary: root && root.primaryRevision === conversation.primaryRevision ? conversation.primaryParticipantId : undefined };
}

export function memberRole(id: string, roles: HistoricalRoles) {
  return [id === roles.primary && "主 Agent", id === roles.roundLead && "本轮协调者"].filter(Boolean).join(" · ");
}

/** Only an execution root or a delivery receipt establishes which request owns a reply. */
export function replyRows(entries: ConversationTimelineEntry[], lookup: ReadonlyMap<string, TimelineMessage>, executions: MessageExecution[], folded = true) {
  const rounds = new Map<string, ReplyRound>();
  const byExecution = new Map<string, ReplyRound>();
  const byReceipt = new Map<string, string>();
  const forRoot = (id: string) => {
    let round = rounds.get(id);
    if (!round) {
      round = { id, root: lookup.get(id), executions: [], replies: [] };
      rounds.set(id, round);
    }
    return round;
  };
  for (const execution of executions) {
    const round = forRoot(execution.rootMessageId);
    round.executions.push(execution);
    byExecution.set(execution.id, round);
  }
  for (const message of lookup.values()) {
    if (message.internal || message.senderParticipantId || message.executionId) continue;
    for (const delivery of message.deliveries ?? []) if (delivery.outputMessageId) byReceipt.set(delivery.outputMessageId, message.id);
  }
  const byReply = new Map<string, ReplyRound>();
  const visibleRoots = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.internal) continue;
    const m = entry.message;
    if (!m.senderParticipantId) { visibleRoots.add(m.id); continue; }
    const receipt = byReceipt.get(m.id);
    const round = (m.executionId ? byExecution.get(m.executionId) : undefined) ?? (receipt ? forRoot(receipt) : undefined);
    if (round && !byReply.has(m.id)) { round.replies.push(m); byReply.set(m.id, round); }
  }
  for (const round of rounds.values()) {
    const owner = round.root?.routing?.mode === "coordinated" ? round.root.routing.coordinatorParticipantId : undefined;
    const retryOf = round.root?.retryOfExecutionId;
    const execution = round.executions.find(e => e.ownerParticipantId === owner && (e.state === "completed" || e.state === "failed") && (e.closingMessageId || retryOf) && e.resultMessageId);
    const final = execution && round.replies.find(m => m.id === execution.resultMessageId && m.senderParticipantId === owner);
    const closingId = execution?.closingMessageId ?? (retryOf ? round.id : undefined);
    if (final && execution && closingId && (final.inputMessageIds?.includes(closingId)
      || lookup.get(closingId)?.deliveries?.some(d => d.outputMessageId === final.id))) {
      round.final = { execution, messageId: final.id, previous: retryOf ? executions.find(prior => prior.id === retryOf) : undefined };
    }
  }
  const rows: Row[] = [], placed = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "system") { if (!entry.legacy) rows.push(entry); continue; }
    const m = entry.message;
    if (m.internal && m.executionId) continue;
    const reply = byReply.get(m.id);
    if (!reply || !folded) rows.push(entry);
    const round = rounds.get(m.id) ?? reply;
    if (!round || placed.has(round.id)) continue;
    const position = folded ? round.id === m.id || !visibleRoots.has(round.id) : m.id === (round.replies.at(-1)?.id ?? round.id);
    if (position) {
      placed.add(round.id);
      rows.push({ type: "round", round });
    }
  }
  return { rows, rounds, byReply };
}

/** Quote submitted prose verbatim (apart from Markdown decoration); never infer a position from a task or status. */
export function replyExcerpt(text: string): string | undefined {
  const prose = text.split(/```|~~~/).filter((_, i) => i % 2 === 0).flatMap(chunk => chunk.split(/\r?\n/))
    .map(line => line.trim().replace(/^(?:#{1,6}|[-+*])\s+/, "").replace(/\*\*/g, ""))
    .filter(line => line && !/^(?:\||>|_used_:|---|https?:\/\/)/.test(line) && !/[:：]$/.test(line));
  const labeled = prose.filter(line => /^[^：:。！？.!?]{1,24}[：:]\s*\S/.test(line));
  const line = labeled.find(s => /^(?:我的)?(?:建议|推荐|观点|结论|判断|recommendation|conclusion|finding)/i.test(s)) ?? labeled[0] ?? prose[0];
  if (!line) return;
  const chars = Array.from(line);
  return chars.length > 120 ? chars.slice(0, 119).join("") + "…" : line;
}

export function coordinatorReport(round: ReplyRound | undefined, message: TimelineMessage, member: (id: string) => string, lookup: ReadonlyMap<string, TimelineMessage>): string {
  if (round?.final?.messageId !== message.id) return message.text;
  const e = round.final.execution;
  const head = "### 协作小结\n", divider = "\n### 详细结论\n";
  const split = message.text.startsWith(head) ? message.text.indexOf(divider, head.length) : -1;
  const recap = split < 0 ? "" : message.text.slice(head.length, split).trim();
  const rows = recap.split("\n").map(s => s.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "").replace(/\*\*/g, ""));
  const excerpts = new Map<string, Set<string>>();
  const add = (id: string | null | undefined, who: string | null, source: MessageExecution) => {
    if (!id || !who) return;
    const reused = source.id !== e.id;
    if (reused && !round.root?.inputMessageIds?.includes(id)) return;
    const m = lookup.get(id);
    if (!m || m.internal || m.status !== "succeeded" || m.executionId !== source.id || m.senderParticipantId !== who || m.supersededBy) return;
    const name = member(who);
    if (rows.some(row => row.startsWith(name + "：") || row.startsWith(name + ":"))) return;
    const quote = replyExcerpt(m.text);
    if (quote) excerpts.set(who, (excerpts.get(who) ?? new Set<string>()).add(`${reused ? "沿用上轮 " : ""}「${quote}」`));
  };
  for (const source of [e, round.final.previous]) {
    for (const d of source?.delegations ?? []) if (source && d.state === "done") {
      add(d.resultMessageId, d.ownerParticipantId, source);
      add(d.reviewMessageId, d.reviewerParticipantId, source);
    }
  }
  if (split >= 0 && !excerpts.size) return message.text;
  const names = (states: string[], withoutExcerpts = false) => [...new Set(e.delegations.filter(d => states.includes(d.state) && !(withoutExcerpts && excerpts.has(d.ownerParticipantId))).map(d => member(d.ownerParticipantId)))].join("、");
  const done = names(["done"], true), missing = names(["failed", "cancelled"]);
  const facts = recap || [`本轮由 ${member(e.ownerParticipantId)} 协调。`, done && `${done} 已交回结果。`, missing && `${missing} 有未完成的分工。`].filter(Boolean).join("");
  const quotes = [...excerpts].map(([id, lines]) => `- ${member(id)}：${[...lines].join("；")}`);
  const details = split < 0 ? "\n" + message.text : message.text.slice(split + divider.length);
  return `${head}\n${facts}${quotes.length ? "\n\n成员回复摘录：\n\n" + quotes.join("\n") : ""}\n${divider}${details}`;
}

/** One assigned member's outcome in a coordinated round that ended without its summary. */
export interface UnfinishedResult { participantId: string; done: boolean; excerpt?: string }

/**
 * What the members handed back when a coordinated round ended without the coordinator's summary,
 * so their finished work is not hidden behind its failure. Undefined while the round still runs or once it has a summary.
 */
export function unfinishedResults(round: ReplyRound, lookup: ReadonlyMap<string, TimelineMessage>): UnfinishedResult[] | undefined {
  const coordinator = round.root?.routing?.mode === "coordinated" ? round.root.routing.coordinatorParticipantId : undefined;
  if (round.final || !coordinator || !round.executions.length) return;
  if (round.executions.some(e => !["completed", "failed", "cancelled"].includes(e.state))) return;
  const results = new Map<string, UnfinishedResult>();
  for (const e of round.executions) for (const step of e.delegations) {
    const reply = step.state === "done" && step.resultMessageId ? lookup.get(step.resultMessageId) : undefined;
    const excerpt = reply && !reply.internal ? replyExcerpt(reply.text) : undefined;
    results.set(step.ownerParticipantId, { participantId: step.ownerParticipantId, done: step.state === "done", ...(excerpt ? { excerpt } : {}) });
  }
  return results.size ? [...results.values()] : undefined;
}

/** The coordinator failed before producing a summary even though every delegated member succeeded. */
export function summaryOnlyFailure(round: ReplyRound): MessageExecution | undefined {
  const root = round.root;
  if (root?.routing?.mode !== "coordinated") return;
  const coordinator = root.routing.coordinatorParticipantId;
  const execution = round.executions.find(item => item.ownerParticipantId === coordinator && item.state === "failed");
  if (!execution || !execution.delegations.length || execution.delegations.some(step => step.state !== "done")) return;
  return round.replies.some(reply => reply.senderParticipantId && reply.senderParticipantId !== coordinator) ? execution : undefined;
}

type TimelineAttempt = NonNullable<TimelineMessage["attempts"]>[number];
type TimelineDelivery = NonNullable<TimelineMessage["deliveries"]>[number];
export interface MemberAttemptFact {
  message: TimelineMessage;
  delivery?: TimelineDelivery;
  attempt?: TimelineAttempt;
  state: string;
  failed: boolean;
  seq?: number;
  at?: number;
  attemptIndex: number;
  order: number;
}

const executionMessageIndexCache = new WeakMap<ReadonlyMap<string, TimelineMessage>, Map<string, TimelineMessage[]>>();

/** One sorted message list per execution, shared by every round rendered from the same message map. */
export function executionMessageIndex(messages: ReadonlyMap<string, TimelineMessage>): ReadonlyMap<string, TimelineMessage[]> {
  const cached = executionMessageIndexCache.get(messages);
  if (cached) return cached;
  const index = new Map<string, TimelineMessage[]>();
  for (const message of messages.values()) {
    if (!message.executionId) continue;
    const list = index.get(message.executionId) ?? [];
    list.push(message);
    index.set(message.executionId, list);
  }
  for (const list of index.values()) list.sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0));
  executionMessageIndexCache.set(messages, index);
  return index;
}

function timestampMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function compareAttemptFacts(left: MemberAttemptFact, right: MemberAttemptFact): number {
  if (left.seq !== undefined && right.seq !== undefined) {
    if (left.seq !== right.seq) return left.seq - right.seq;
  } else if (left.at !== undefined && right.at !== undefined && left.at !== right.at) {
    return left.at - right.at;
  }
  if (left.at !== undefined && right.at !== undefined && left.at !== right.at) return left.at - right.at;
  if (left.attemptIndex !== right.attemptIndex) return left.attemptIndex - right.attemptIndex;
  return left.order - right.order;
}

/** The latest turn/attempt record per participant in this round, including turns superseded by a retry. */
export function roundMemberAttempts(
  round: ReplyRound,
  messages: ReadonlyMap<string, TimelineMessage>,
): Map<string, MemberAttemptFact> {
  const result = new Map<string, MemberAttemptFact>();
  const index = executionMessageIndex(messages);
  const roundMessages = round.executions
    .flatMap(execution => index.get(execution.id) ?? [])
    .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0));
  let order = 0;
  for (const message of roundMessages) {
    const deliveries = message.deliveries ?? [];
    const covered = new Set(deliveries.map(delivery => delivery.turnId));
    const attempts = message.attempts ?? [];
    const record = (participantId: string, delivery: TimelineDelivery | undefined, attempt: TimelineAttempt | undefined, attemptIndex: number) => {
      const state = attempt?.state ?? delivery?.state ?? "unknown";
      const failed = state === "failed" || delivery?.state === "failed";
      const fact: MemberAttemptFact = {
        message, delivery, attempt, state, failed,
        ...(typeof message.sequence === "number" ? { seq: message.sequence } : {}),
        ...(timestampMs(attempt?.endedAt) ?? timestampMs(attempt?.startedAt) ?? timestampMs(message.createdAt)) !== undefined
          ? { at: timestampMs(attempt?.endedAt) ?? timestampMs(attempt?.startedAt) ?? timestampMs(message.createdAt) }
          : {},
        attemptIndex,
        order: order++,
      };
      const previous = result.get(participantId);
      if (!previous || compareAttemptFacts(previous, fact) <= 0) result.set(participantId, fact);
    };
    for (const delivery of deliveries) {
      if (!delivery.participantId) continue;
      const attemptIndex = attempts.findIndex(item => item.id === delivery.turnId);
      record(delivery.participantId, delivery, attemptIndex >= 0 ? attempts[attemptIndex] : undefined, Math.max(0, attemptIndex));
    }
    const recipients = [...new Set([...(message.effectiveParticipantIds ?? []), ...(message.addressedParticipantIds ?? [])])];
    if (recipients.length === 1) {
      for (const [attemptIndex, attempt] of attempts.entries()) {
        if (attempt.state !== "failed" || covered.has(attempt.id)) continue;
        record(recipients[0], undefined, attempt, attemptIndex);
      }
    }
  }
  return result;
}

export function roundMembers(
  round: ReplyRound,
  messages?: ReadonlyMap<string, TimelineMessage>,
  memberAttempts?: ReadonlyMap<string, MemberAttemptFact>,
) {
  const root = round.root;
  const coordinated = root?.routing?.mode === "coordinated";
  const coordinator = root?.routing?.mode === "coordinated" ? root.routing.coordinatorParticipantId : undefined;
  const ids = new Set<string>(coordinator ? [coordinator] : []);
  // A coordinated request's addressed list is a candidate pool, not a promise that everyone spoke.
  if (!coordinated) for (const id of (root?.disposition === "redirected" ? root.effectiveParticipantIds : root?.addressedParticipantIds) ?? []) ids.add(id);
  const failed = new Set<string>();
  for (const e of round.executions) {
    if (e.ownerParticipantId && (root || round.replies.some(reply => reply.senderParticipantId === e.ownerParticipantId))) ids.add(e.ownerParticipantId);
    if (e.state === "failed" && !e.delegations.some(step => step.state === "failed")) {
      failed.add(e.ownerParticipantId);
      if (!root) ids.add(e.ownerParticipantId);
    }
    for (const step of e.delegations) {
      if (root || step.state === "failed") ids.add(step.ownerParticipantId);
      if ((root || step.state === "failed") && step.reviewerParticipantId) ids.add(step.reviewerParticipantId);
      if (step.state === "failed") failed.add(step.ownerParticipantId);
    }
  }
  const replied = new Set<string>();
  for (const m of round.replies) if (m.senderParticipantId) { ids.add(m.senderParticipantId); replied.add(m.senderParticipantId); }
  if (messages) {
    const attemptsByMember = memberAttempts ?? roundMemberAttempts(round, messages);
    for (const [participantId, fact] of attemptsByMember) {
      if (replied.has(participantId)) { failed.delete(participantId); continue; }
      if (fact.failed) {
        ids.add(participantId);
        failed.add(participantId);
      } else {
        failed.delete(participantId);
      }
    }
  }
  if (coordinated && root) {
    const live = ["queued", "running"].includes(root.status)
      || round.executions.some(execution => execution.state === "active" || execution.state === "waiting");
    if (!live) for (const id of [...ids]) {
      const pausedOrClosedCoordinator = id === coordinator && round.executions.some(execution =>
        execution.ownerParticipantId === id && (execution.state === "paused" || !!execution.manualClose));
      if (!replied.has(id) && !failed.has(id) && !pausedOrClosedCoordinator) ids.delete(id);
    }
  }
  if (summaryOnlyFailure(round) && coordinator) ids.delete(coordinator);
  return { ids: [...ids], coordinator, failed };
}

export function roundPhase(round: ReplyRound, active: MessageExecution[], messages: ReadonlyMap<string, TimelineMessage>, member: (id: string) => string) {
  const phases = new Map<string, Set<string>>();
  const add = (phase: string, id: string) => {
    const ids = phases.get(phase) ?? new Set<string>();
    ids.add(id);
    phases.set(phase, ids);
  };
  const working = (message: TimelineMessage | undefined, id: string) => message?.deliveries?.some(d => d.participantId === id && (d.state === "starting" || d.state === "running"));
  if (round.root && round.root.routing?.mode === "direct" && ["queued", "running"].includes(round.root.status)) {
    for (const id of round.root.effectiveParticipantIds ?? round.root.addressedParticipantIds) {
      if (!round.root.deliveries?.some(d => d.participantId === id) && !round.executions.some(e => e.ownerParticipantId === id)) add("排队中", id);
    }
  }
  for (const e of active) {
    let assigned = false;
    for (const step of e.delegations) {
      if (step.state === "running") { add("处理中", step.ownerParticipantId); assigned = true; }
      if (step.state === "reviewing" && step.reviewerParticipantId) {
        const dispatch = step.dispatchMessageId ? messages.get(step.dispatchMessageId) : undefined;
        add(working(dispatch, step.reviewerParticipantId) ? "复核中" : "等待复核", step.reviewerParticipantId);
        assigned = true;
      }
      if (step.state === "queued") { add("排队中", step.ownerParticipantId); assigned = true; }
    }
    if (e.closingMessageId) {
      add(working(messages.get(e.closingMessageId), e.ownerParticipantId) ? "汇总中" : "等待汇总", e.ownerParticipantId);
    } else if (!assigned && working(round.root, e.ownerParticipantId)) {
      add(round.root?.routing?.mode === "coordinated" ? "协调中" : "处理中", e.ownerParticipantId);
    }
  }
  return [...phases].map(([phase, ids]) => `${[...ids].map(member).join("、")}${phase}`).join(" · ") || (active.length ? "处理中" : undefined);
}
