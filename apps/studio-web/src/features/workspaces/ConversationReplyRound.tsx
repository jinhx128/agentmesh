import { useEffect, useState, type ReactNode } from "react";
import { Tabs, Tooltip } from "@mantine/core";
import { attemptCliReason, memberInitial } from "./model.js";
import { formatElapsed } from "./elapsed.js";
import { PendingReply } from "./PendingReply.js";
import { useReplyFocus } from "./ReplyFocus.js";
import { memberRole, roundMembers, unfinishedResults, type HistoricalRoles, type ReplyRound, type TimelineMessage } from "./reply-rounds.js";

export function ConversationReplyRound({ round, member, renderMessage, statuses, activity, duration, superseded, folded, roles, messages }: {
  round: ReplyRound; member: (id: string) => string; renderMessage: (m: TimelineMessage, compact: boolean, duration?: number) => ReactNode;
  messages: ReadonlyMap<string, TimelineMessage>; folded: boolean; roles: HistoricalRoles; statuses: ReactNode; superseded: boolean;
  /** The round's activity log, shown right below the replies and above their status. */
  activity?: ReactNode;
  /** Total time of a finished round, shown after its replies. */
  duration?: number;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const { ids, coordinator, failed } = roundMembers(round);
  const selected = choice && ids.includes(choice) ? choice : coordinator ?? ids[0];
  const multiple = ids.length > 1;
  // The context pill follows the member whose reply this round is showing; the newest round wins on mount.
  const { setFocus } = useReplyFocus();
  useEffect(() => { setFocus?.(selected); }, [selected, setFocus]);
  const final = round.final;
  // Without the coordinator's summary, its column says what each member handed back.
  const results = folded && multiple && coordinator ? unfinishedResults(round, messages) : undefined;
  const opening = final && round.root?.deliveries?.find(d => d.participantId === final.execution.ownerParticipantId)?.outputMessageId;
  // Once the coordinator has given its final answer, its earlier progress updates (opening plan,
  // later re-plans after reading history) live in 详细记录 instead of the reply list.
  const progress = (m: TimelineMessage) => !!final && m.id !== final.messageId && m.senderParticipantId === final.execution.ownerParticipantId
    && (m.id === opening || m.executionId === final.execution.id);
  const replies = round.replies.filter(m => m.senderParticipantId === selected && !progress(m));
  // The round's total time sits in the footer of the reply that finished it.
  const finishing = round.final?.messageId ?? round.replies.at(-1)?.id;
  const timedInline = duration !== undefined && replies.some(m => m.id === finishing);
  const renderBody = () => replies.map(m => renderMessage(m, multiple, m.id === finishing ? duration : undefined));
  const body = <section className="timeline-round" data-round-id={round.id} aria-label="本轮成员回复">
    {folded && (multiple ? <Tabs className="reply-tabs" value={selected} onChange={setChoice} keepMounted={false}>
      <Tabs.List aria-label="切换本轮成员回复">{ids.map(id => {
        const name = member(id), isPrimary = id === roles.primary;
        const label = [name, memberRole(id, roles), failed.has(id) && "执行未完成"].filter(Boolean).join(" · ");
        return <Tooltip key={id} label={label} position="top" withArrow multiline classNames={{ tooltip: "member-name-tooltip" }} events={{ hover: true, focus: true, touch: false }}>
          <Tabs.Tab value={id} aria-label={label} className={isPrimary ? "is-primary" : undefined}>
            <span className="reply-tab-name">{memberInitial(name)}</span>
            {id === roles.roundLead && <span className="reply-tab-coordinator" aria-hidden="true">协</span>}
            {failed.has(id) && <span className="reply-tab-failure" aria-hidden="true">!</span>}
          </Tabs.Tab>
        </Tooltip>;
      })}</Tabs.List>
      {ids.map(id => <Tabs.Panel value={id} key={id}>
        {id === selected && <>
          <p className="reply-member-name">{member(id)}{id === roles.roundLead && <small> · 本轮协调者</small>}</p>
          {/* The round's log and status head the replies: what happened comes before the answer. */}
          {activity}{statuses}
          {replies.length ? renderBody() : (() => { const label = emptyLabel(id, failed, round, messages); return label && <p className="reply-placeholder">{label}</p>; })()}
          {id === coordinator && results && <div className="round-results" role="note">
            <p className="round-results-title">汇总没有完成，下面是各成员已经交回的结果：</p>
            <ul>{results.map(result => <li key={result.participantId} className={result.done ? undefined : "is-missing"}>
              <button type="button" className="text-action" onClick={() => setChoice(result.participantId)}>{member(result.participantId)}</button>
              <span>{result.excerpt ? `「${result.excerpt}」` : result.done ? "已交回结果" : emptyLabel(result.participantId, failed, round, messages) ?? "没有交回结果。"}</span>
            </li>)}</ul>
          </div>}
        </>}
      </Tabs.Panel>)}
    </Tabs> : replies.length || !selected ? <>{activity}{statuses}{renderBody()}</>
      // No reply yet: the member's avatar and name, with what it is doing now.
      : <><PendingReply name={member(selected)} role={memberRole(selected, roles) || "会话成员"} primary={selected === roles.primary}>{activity}</PendingReply>{statuses}</>)}
    {!folded && statuses}
    {duration !== undefined && !timedInline && <p className="round-duration" title="从发送到最后一条回复的总耗时">用时 {formatElapsed(duration)}</p>}
  </section>;
  return superseded ? <details className="timeline-message-version"><summary>旧版本 · 成员回复</summary>{body}</details> : body;
}

/** A reason to show where a member has no reply yet; undefined when there is nothing to explain. */
function emptyLabel(id: string, failed: ReadonlySet<string>, round: ReplyRound, messages: ReadonlyMap<string, TimelineMessage>): string | undefined {
  const dispatches = [round.root, ...round.executions.flatMap(e => [...e.delegations.map(d => d.dispatchMessageId), e.closingMessageId].map(key => key ? messages.get(key) : undefined))];
  for (const msg of dispatches.reverse()) {
    const delivery = msg?.deliveries?.find(d => d.participantId === id);
    const attempt = msg?.attempts?.find(a => a.id === delivery?.turnId);
    if (!attempt) continue;
    const reason = attemptCliReason(attempt);
    if (reason) return reason;
    break;
  }
  if (failed.has(id)) return "该成员的执行未完成。";
  const skipped = round.executions.flatMap(e => e.nonParticipation ?? []).find(p => p.participantId === id);
  if (skipped) return `本轮未参与：${skipped.reason}`;
  if (!round.root) return "当前记录中没有该成员的回复，可向上滚动查看更早记录。";
  return undefined;
}
