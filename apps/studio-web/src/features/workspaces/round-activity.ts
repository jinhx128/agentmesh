import { deliveryExplanation } from "./model.js";
import { formatElapsed, timeOf } from "./elapsed.js";
import type { ConversationToolCall, MessageExecution } from "@agentmesh/sdk";
import type { TimelineMessage } from "./reply-rounds.js";

export type RoundActivityTool = Pick<ConversationToolCall, "kind" | "title"> & { status?: ConversationToolCall["status"]; detail?: string };

export interface RoundActivityEntry {
  id: string;
  at?: string;
  participantId?: string;
  action: string;
  assignment?: string;
  /** How long this step waited or ran, e.g. "排队 00:00:03" or "用时 00:00:12". */
  timing?: string;
  /** Tools the member used in this call, as its CLI reported them. */
  tools?: RoundActivityTool[];
}

/** Live turn fields persisted while a provider call is still running. */
export interface RoundActivityTurn {
  id: string;
  messageId?: string;
  participantId?: string;
  state?: string;
  waitingFor?: string;
  lastActivityAt?: string;
  toolStarts?: ReadonlyArray<Pick<ConversationToolCall, "kind" | "title"> & { startedAt?: string }>;
}

/** The span between two recorded times, or undefined when either is missing or out of order. */
function span(label: string, from?: string | null, to?: string | null) {
  const start = timeOf(from), end = timeOf(to);
  return start !== undefined && end !== undefined && end >= start ? `${label} ${formatElapsed(end - start)}` : undefined;
}

const stepStates = { queued: "分工排队中", running: "正在处理分工", waiting: "等待补充", reviewing: "正在复核", changes_requested: "分工待修改", done: "已完成分工", failed: "分工未完成", cancelled: "分工已取消" } as const;

type Attempt = NonNullable<TimelineMessage["attempts"]>[number] & { claimedAt?: string };
function outcome(state: Attempt["state"], code?: string | null, replied = false, cliError?: string) {
  if (cliError && (state === "failed" || state === "unknown")) return deliveryExplanation(state, code, cliError);
  switch (state) {
    case "succeeded": return replied ? "已提交回复" : "处理完成";
    case "failed":
      if (code === "PROVIDER_QUOTA_EXHAUSTED") return "模型服务的本周期配额已用完";
      if (code === "PROVIDER_ACCESS_DENIED") return "模型服务拒绝访问";
      return code === "timeout" ? "调用超时，未提交回复" : "处理失败";
    case "cancelled": return "已取消";
    case "unknown": return "结果待核对";
    default: return undefined;
  }
}

/** Rebuild a round from persisted dispatches and turn receipts, even after reopening the app. */
/** A requeue of the round's request, shown in the round log instead of the chat. */
export interface RoundRequeue { id: string; at?: string; title: string }

export function roundActivity(rootId: string, executions: MessageExecution[], messages: ReadonlyMap<string, TimelineMessage>, requeues: readonly RoundRequeue[] = [], turns: readonly RoundActivityTurn[] = []): RoundActivityEntry[] {
  const byExecution = new Map(executions.map(e => [e.id, e]));
  const inputs = [...messages.values()].filter(m => !m.senderParticipantId && (m.id === rootId || byExecution.has(m.executionId ?? ""))).sort((a, b) => a.sequence - b.sequence);
  const entries: RoundActivityEntry[] = [], coveredReplies = new Set<string>(), coveredSteps = new Set<string>();
  /** A coordinator update that is folded out of the replies once its final answer exists. */
  const progressText = (reply: TimelineMessage) => {
    const e = executions.find(x => x.id === reply.executionId) ?? executions.find(x => x.rootMessageId === rootId && x.ownerParticipantId === reply.senderParticipantId);
    return e?.resultMessageId && reply.id !== e.resultMessageId && reply.senderParticipantId === e.ownerParticipantId && reply.text.trim() ? reply.text.trim() : undefined;
  };
  for (const msg of inputs) {
    const execution = byExecution.get(msg.executionId ?? "");
    const step = execution?.delegations.find(d => d.id === msg.delegationId || d.dispatchMessageId === msg.id);
    const closing = execution?.closingMessageId === msg.id;
    if (step && execution) coveredSteps.add(`${execution.id}:${step.id}`);
    const recipients = msg.effectiveParticipantIds ?? msg.addressedParticipantIds;
    const actionFor = (id: string) => {
      if (closing) return "汇总";
      if (step?.reviewerParticipantId === id) return "复核";
      if (msg.routing?.mode === "coordinated" && msg.routing.coordinatorParticipantId === id) return "协调";
      return "处理";
    };
    if (msg.id === rootId) entries.push({ id: msg.id, at: msg.createdAt, action: "消息已发送" });
    else for (const id of recipients) {
      const action = actionFor(id);
      entries.push({ id: `${msg.id}:${id}`, at: msg.createdAt, participantId: id, action: action === "复核" ? "复核已排队" : closing ? "汇总已排队" : step ? "分工已排队" : "后续请求已排队", assignment: step?.request });
    }
    for (const d of msg.deliveries ?? []) {
      const a: Attempt | undefined = msg.attempts?.find(a => a.id === d.turnId), reply = d.outputMessageId && messages.get(d.outputMessageId);
      if (reply) coveredReplies.add(reply.id);
      const action = actionFor(d.participantId);
      const result = outcome(d.state, a?.code, !!d.outputMessageId, a?.cliError);
      const liveTurn = result ? undefined : turns.find(turn => turn.id === d.turnId);
      // Live tool starts arrive before the attempt's final tool list; show them while the call runs.
      const liveTools = (liveTurn?.toolStarts ?? []).map(tool => ({ kind: tool.kind, title: tool.title }));
      const liveStarted = !!liveTurn && !liveTurn.waitingFor && (liveTools.length > 0 || !!liveTurn.lastActivityAt);
      const startedAt = a?.startedAt ?? undefined;
      const startAt = startedAt ?? (liveStarted ? a?.claimedAt ?? liveTurn?.toolStarts?.[0]?.startedAt : undefined);
      if (startedAt || d.state === "starting" || d.state === "running") entries.push({ id: `${d.turnId}:start`, at: startAt, participantId: d.participantId,
        action: startedAt || liveStarted ? `开始${action}` : d.state === "starting" ? `准备${action}` : `正在${action}`, timing: span("排队", msg.createdAt, startAt),
        ...(liveStarted && liveTools.length ? { tools: liveTools } : {}) });
      if (result) entries.push({ id: `${d.turnId}:end`, at: a?.endedAt ?? (reply ? reply.createdAt : undefined), participantId: d.participantId, action: result,
        timing: span("用时", a?.startedAt, a?.endedAt ?? (reply ? reply.createdAt : undefined)), ...(reply && progressText(reply) ? { assignment: progressText(reply) } : {}), ...(a?.tools?.length ? { tools: a.tools } : {}) });
    }
    // Retrying clears the deliveries, but earlier attempt receipts remain on the message.
    const currentTurns = new Set(msg.deliveries?.map(d => d.turnId));
    for (const attempt of msg.attempts ?? []) {
      const result = outcome(attempt.state, attempt.code, false, attempt.cliError);
      if (result && !currentTurns.has(attempt.id)) entries.push({ id: `${attempt.id}:end`, at: attempt.endedAt ?? undefined,
        participantId: recipients.length === 1 ? recipients[0] : undefined, action: result, ...(attempt.tools?.length ? { tools: attempt.tools } : {}) });
    }
  }
  // Older pages may contain a reply or a delegation snapshot without its original dispatch.
  for (const msg of messages.values()) if (msg.senderParticipantId && byExecution.has(msg.executionId ?? "") && !coveredReplies.has(msg.id)) {
    entries.push({ id: msg.id, at: msg.createdAt, participantId: msg.senderParticipantId, action: "已提交回复" });
  }
  for (const e of executions) for (const step of e.delegations) if (!coveredSteps.has(`${e.id}:${step.id}`)) {
    entries.push({ id: `${e.id}:${step.id}`, participantId: (step.state === "reviewing" && step.reviewerParticipantId) || step.ownerParticipantId, action: stepStates[step.state], assignment: step.request });
  }
  for (const requeue of requeues) entries.push({ id: `requeue:${requeue.id}`, at: requeue.at, action: requeue.title.replace(/第 \d+ 条消息/, "消息") });
  const timestamp = (entry: RoundActivityEntry) => entry.at ? Date.parse(entry.at) : Infinity;
  return entries.sort((a, b) => timestamp(a) - timestamp(b));
}
