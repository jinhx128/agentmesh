import { useEffect, useState, type ReactNode } from "react";
import { Popover, Tabs, Tooltip } from "@mantine/core";
import { attemptCliReason, memberInitial } from "./model.js";
import { formatElapsed } from "./elapsed.js";
import { PendingReply } from "./PendingReply.js";
import { useReplyFocus } from "./ReplyFocus.js";
import { memberRole, roundMembers, summaryOnlyFailure, unfinishedResults, type HistoricalRoles, type ReplyRound, type TimelineMessage } from "./reply-rounds.js";

export function ConversationReplyRound({ round, member, renderMessage, statuses, followUp, activity, duration, superseded, folded, roles, singleMember, messages }: {
  round: ReplyRound; member: (id: string) => string; renderMessage: (m: TimelineMessage, compact: boolean, duration?: number, slots?: { beforeContent?: ReactNode; afterContent?: ReactNode }) => ReactNode;
  messages: ReadonlyMap<string, TimelineMessage>; folded: boolean; roles: HistoricalRoles; statuses: ReactNode; superseded: boolean;
  /** A single-member conversation shows only its member name, without a role label. */
  singleMember?: boolean;
  /** The round's activity log and terminal status, shown directly below the member name. */
  activity?: ReactNode;
  /** Waiting controls, shown after the reply at the bottom of the round. */
  followUp?: ReactNode;
  /** Total time of a finished round, shown after its replies. */
  duration?: number;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const { ids, coordinator, failed } = roundMembers(round);
  const selected = choice && ids.includes(choice) ? choice : coordinator && ids.includes(coordinator) ? coordinator : ids[0];
  const multiple = ids.length > 1;
  const participationOpen = round.executions.length === 0 || round.executions.some(execution => !["completed", "failed", "cancelled"].includes(execution.state));
  const candidateIds = round.root?.routing?.mode === "coordinated" && participationOpen
    ? round.root.addressedParticipantIds.filter(id => !ids.includes(id)) : [];
  // The context pill follows the member whose reply this round is showing; the newest round wins on mount.
  const { setFocus } = useReplyFocus();
  useEffect(() => { setFocus?.(selected); }, [selected, setFocus]);
  const final = round.final, summaryFailure = summaryOnlyFailure(round);
  // Without the coordinator's summary, its column says what each member handed back.
  const results = folded && multiple && coordinator && !summaryFailure ? unfinishedResults(round, messages) : undefined;
  const summaryCode = summaryFailure?.closingMessageId ? messages.get(summaryFailure.closingMessageId)?.attempts?.at(-1)?.code : undefined;
  const opening = final && round.root?.deliveries?.find(d => d.participantId === final.execution.ownerParticipantId)?.outputMessageId;
  // Progress updates belong in 详细记录. Once a round is final, hide all earlier coordinator updates;
  // while paused before any answer, hide the opening plan that led to the interrupted delegations.
  const progress = (m: TimelineMessage) => {
    if (final) return m.id !== final.messageId && m.senderParticipantId === final.execution.ownerParticipantId
      && (m.id === opening || m.executionId === final.execution.id);
    const execution = round.executions.find(item => item.id === m.executionId && item.ownerParticipantId === m.senderParticipantId);
    return !!execution && execution.state === "paused" && execution.delegations.length > 0;
  };
  if (!ids.length) return null;
  const replies = round.replies.filter(m => m.senderParticipantId === selected && !progress(m));
  // The round's total time sits in the footer of the reply that finished it. A failed
  // summary only expands the preserved member replies, so it does not add round time.
  const displayDuration = summaryFailure ? undefined : duration;
  const finishing = round.final?.messageId ?? round.replies.at(-1)?.id;
  const timedInline = displayDuration !== undefined && replies.some(m => m.id === finishing);
  const leading = activity || statuses ? <>{activity}{statuses}</> : undefined;
  const renderBody = () => replies.map((m, index) => renderMessage(m, multiple, m.id === finishing ? displayDuration : undefined, {
    beforeContent: index === 0 ? leading : undefined,
    afterContent: index === replies.length - 1 ? followUp : undefined,
  }));
  const body = <section className="timeline-round" data-round-id={round.id} aria-label="本轮成员回复">
    {!folded ? <>{activity}{statuses}</> : ((multiple || candidateIds.length > 0) ? <Tabs className="reply-tabs" value={selected} onChange={setChoice} keepMounted={false}>
      <div className="reply-tabs-header">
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
        })}{candidateIds.map(id => {
          const name = member(id), label = `${name} · 等待分配`;
          return <Tooltip key={`candidate:${id}`} label={label} position="top" withArrow multiline classNames={{ tooltip: "member-name-tooltip" }} events={{ hover: true, focus: true, touch: false }}>
            <Tabs.Tab value={`candidate:${id}`} disabled aria-label={label}><span className="reply-tab-name">{memberInitial(name)}</span></Tabs.Tab>
          </Tooltip>;
        })}</Tabs.List>
        {candidateIds.length === 0 && round.root?.routing?.mode === "coordinated" && round.root.routing.coordinatorAutoParticipation === true
          && <span className="reply-participants-summary" title={`实际由 ${ids.map(member).join("、")} 参与`}>实际由 {ids.map(member).join("、")} 参与</span>}
      </div>
      {ids.map(id => <Tabs.Panel value={id} key={id}>
        {id === selected && <>
          <p className="reply-member-name">{member(id)}{id === roles.roundLead && <small> · 本轮协调者</small>}</p>
          {replies.length ? renderBody() : <>{leading}{(() => { const label = emptyLabel(id, failed, round, messages); return label && <p className="reply-placeholder">{label}</p>; })()}{followUp}</>}
          {id === coordinator && results && <div className="round-results" role="note">
            <p className="round-results-title">汇总没有完成，下面是各成员已经交回的结果：</p>
            <ul>{results.map(result => <li key={result.participantId} className={result.done ? undefined : "is-missing"}>
              <button type="button" className="text-action" onClick={() => setChoice(result.participantId)}>{member(result.participantId)}</button>
              <span>{result.excerpt ? `「${result.excerpt}」` : result.done ? "已交回结果" : emptyLabel(result.participantId, failed, round, messages) ?? "没有交回结果。"}</span>
            </li>)}</ul>
          </div>}
        </>}
      </Tabs.Panel>)}
    </Tabs> : replies.length || !selected ? <>{renderBody()}</>
      // No reply yet: the member's avatar and name, with what it is doing now.
      : <><PendingReply name={member(selected)} role={singleMember && !multiple ? undefined : memberRole(selected, roles) || "会话成员"} primary={selected === roles.primary}>{activity}</PendingReply>{statuses}{followUp}</>)}
    {displayDuration !== undefined && !timedInline && <p className="round-duration" title="从发送到最后一条回复的总耗时">用时 {formatElapsed(displayDuration)}</p>}
  </section>;
  if (summaryFailure) return <div className="summary-failure-entry">
    <div className="timeline-system summary-only-failure">
      <Popover opened={summaryOpen} onChange={setSummaryOpen} position="top" width={360} shadow="md" radius="md" withinPortal returnFocus keepMounted>
        <Popover.Target>
          <button type="button" className="timeline-system-trigger" aria-label="查看详情：汇总未启动" title="汇总未启动" aria-expanded={summaryOpen}
            onClick={() => setSummaryOpen(value => !value)} onKeyDown={event => { if (event.key === "Escape") setSummaryOpen(false); }}>
            <span className="timeline-system-icon" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="9"/><path d="M12 10v6m0-10v1"/></svg></span>
            <span className="timeline-system-title">汇总未启动</span>
          </button>
        </Popover.Target>
        <Popover.Dropdown className="timeline-system-details summary-only-failure-details" aria-label="汇总未启动详情">
          <strong>汇总未启动</strong>
          <p className="summary-only-failure-code">成员回复已保留，但汇总调用未启动。</p>
          {summaryCode && <p className="summary-only-failure-code">原因代码：{summaryCode}</p>}
        </Popover.Dropdown>
      </Popover>
      <button type="button" className="text-action summary-only-failure-expand" aria-label={summaryExpanded ? "收起成员回复" : "展开成员回复"} aria-expanded={summaryExpanded}
        onClick={() => { setSummaryOpen(false); setSummaryExpanded(value => !value); }}>{summaryExpanded ? "收起" : "展开"}</button>
    </div>
    {summaryExpanded && <div className="summary-only-failure-expanded">{body}</div>}
  </div>;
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
