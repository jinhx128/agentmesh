import { useEffect, useState, type ReactNode } from "react";
import { Tabs, Tooltip } from "@mantine/core";
import { attemptCliReason, deliveryExplanation, memberInitial } from "./model.js";
import { formatDurationMs } from "./elapsed.js";
import { PendingReply } from "./PendingReply.js";
import { useReplyFocus } from "./ReplyFocus.js";
import { memberRole, roundMemberAttempts, roundMembers, summaryOnlyFailure, unfinishedResults, type HistoricalRoles, type ReplyRound, type TimelineMessage } from "./reply-rounds.js";

export function ConversationReplyRound({ round, member, renderMessage, statuses, followUp, retry, activity, duration, superseded, folded, roles, singleMember, messages }: {
  round: ReplyRound; member: (id: string) => string; renderMessage: (m: TimelineMessage, compact: boolean, duration?: number, slots?: { beforeContent?: ReactNode; afterContent?: ReactNode; insideContent?: ReactNode }) => ReactNode;
  messages: ReadonlyMap<string, TimelineMessage>; folded: boolean; roles: HistoricalRoles; statuses: ReactNode; superseded: boolean;
  /** A single-member conversation shows only its member name, without a role label. */
  singleMember?: boolean;
  /** The round's activity log and terminal status, shown directly below the member name. */
  activity?: ReactNode;
  /** Retry controls, shown below the reply content. */
  retry?: ReactNode;
  /** Waiting controls, shown after the reply at the bottom of the round. */
  followUp?: ReactNode;
  /** Total time of a finished round, shown after its replies. */
  duration?: number;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const memberAttempts = roundMemberAttempts(round, messages);
  const { ids, coordinator, failed } = roundMembers(round, messages, memberAttempts);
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
  const opening = final && round.root?.deliveries?.find(d => d.participantId === final.execution.ownerParticipantId)?.outputMessageId;
  // Progress updates belong in 详细记录. Once a round is final, hide all earlier coordinator updates.
  // While paused or unfinished they stay visible with the rest of the round's content.
  const progress = (m: TimelineMessage) => {
    if (!final) return false;
    return m.id !== final.messageId && m.senderParticipantId === final.execution.ownerParticipantId
      && (m.id === opening || m.executionId === final.execution.id);
  };
  if (!ids.length) return null;
  const replies = round.replies.filter(m => m.senderParticipantId === selected && !progress(m));
  // The round's total time sits in the footer meta row of the reply that finished it.
  // A failed summary only expands the preserved member replies, so it does not add round time.
  const displayDuration = summaryFailure ? undefined : duration;
  const finishing = round.final?.messageId ?? round.replies.at(-1)?.id;
  // The total time stays in the reply's meta row even when another member's tab is selected.
  const durationTarget = finishing && replies.some(m => m.id === finishing) ? finishing : replies.at(-1)?.id;
  const timedInline = displayDuration !== undefined && durationTarget !== undefined;
  const roundDurationLabel = displayDuration === undefined ? "" : `耗时 ${formatDurationMs(displayDuration)}`;
  const headerDuration = displayDuration !== undefined && !timedInline && roundDurationLabel
    ? <span className="round-duration" title="从发送到最后一条回复的总耗时">{roundDurationLabel}</span> : null;
  const leadingDuration = displayDuration !== undefined && !timedInline && roundDurationLabel
    ? <p className="round-duration" title="从发送到最后一条回复的总耗时">{roundDurationLabel}</p> : null;
  const tabbed = folded && (multiple || candidateIds.length > 0);
  const leading = activity || statuses ? <>{activity}{statuses}</> : undefined;
  const bodyLeading = leadingDuration || leading ? <>{leadingDuration}{leading}</> : undefined;
  const bodyRetry = summaryFailure ? undefined : retry;
  const resultsNote = results && selected === coordinator ? <div className="round-results" role="note">
    <p className="round-results-title">汇总没有完成，下面是各成员已经交回的结果：</p>
    <ul>{results.map(result => <li key={result.participantId} className={result.done ? undefined : "is-missing"}>
      <button type="button" className="text-action" onClick={() => setChoice(result.participantId)}>{member(result.participantId)}</button>
      <span>{result.excerpt ? `「${result.excerpt}」` : result.done ? "已交回结果" : emptyLabel(result.participantId, failed, round, messages) ?? "没有交回结果。"}</span>
    </li>)}</ul>
  </div> : undefined;
  const renderBody = (start?: ReactNode, end?: ReactNode) => replies.map((m, index) => renderMessage(m, multiple, m.id === durationTarget && timedInline ? displayDuration : undefined, {
    beforeContent: index === 0 ? start : undefined,
    insideContent: index === replies.length - 1 ? resultsNote : undefined,
    afterContent: index === replies.length - 1 ? <>{end}{followUp}</> : undefined,
  }));
  const renderNoReply = (id: string) => {
    const latestAttempt = memberAttempts.get(id);
    const failure = latestAttempt?.failed ? latestAttempt.attempt : undefined;
    const label = failure ? undefined : emptyLabel(id, failed, round, messages);
    if (!failure && !label) return null;
    const attemptedReason = failure ? attemptCliReason(failure) ?? deliveryExplanation(failure.state, failure.code) : undefined;
    const reason = attemptedReason && attemptedReason !== "该成员的执行未完成。" ? attemptedReason
      : label && label !== "该成员的执行未完成。" ? label
        : "本轮没有交回回复，可展开详细记录查看执行过程。";
    const isFailure = failed.has(id) || !!failure;
    const facts = failedAttemptFacts(failure);
    const failedTools = (failure?.tools ?? []).filter(tool => tool.status === "failed" || tool.status === "denied");
    const shownFailedTools = failedTools.slice(0, 5);
    const hiddenFailedTools = failedTools.length - shownFailedTools.length;
    return <div className={`timeline-message-text reply-placeholder${isFailure ? " is-failure" : ""}`}>
      {isFailure && <p className="reply-failure-title">该成员未完成本轮回复</p>}
      <p className="reply-failure-reason">{reason}</p>
      {facts && <p className="reply-failure-meta">{facts}</p>}
      {shownFailedTools.length > 0 && <div className="reply-failure-tools" aria-label="失败的工具调用">
        <p className="reply-failure-tools-title">失败的工具调用</p>
        <ul>{shownFailedTools.map((tool, index) => <li key={`${tool.kind}:${tool.title}:${index}`}>
          <div className="reply-failure-tool-head">
            <span className="reply-failure-tool-kind">{failureToolKinds[tool.kind] ?? "工具"}</span>
            <code className="reply-failure-tool-name" title={tool.title}>{tool.title}</code>
            {tool.status === "denied" && <span className="reply-failure-tool-status">被拒绝</span>}
          </div>
          <p className="reply-failure-tool-reason">{tool.detail?.trim() || "未返回具体错误信息。"}</p>
        </li>)}</ul>
        {hiddenFailedTools > 0 && <p className="reply-failure-tools-more">还有 {hiddenFailedTools} 项失败工具，可在详细记录中查看。</p>}
      </div>}
    </div>;
  };
  const body = <section className="timeline-round" data-round-id={round.id} aria-label="本轮成员回复">
    {!folded ? <>{leadingDuration}{activity}{statuses}{bodyRetry}{followUp}</> : (tabbed ? <Tabs className="reply-tabs" value={selected} onChange={setChoice} keepMounted={false}>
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
          <p className="reply-member-name"><span className="reply-member-name-text">{member(id)}{id === roles.roundLead && <small> · 本轮协调者</small>}</span>{headerDuration}</p>
          {replies.length ? renderBody(leading, bodyRetry) : <>{leading}{renderNoReply(id)}{resultsNote}{bodyRetry}{followUp}</>}
        </>}
      </Tabs.Panel>)}
    </Tabs> : replies.length || !selected ? <>{renderBody(bodyLeading, bodyRetry)}</>
      // No reply yet: the member's avatar and name, with what it is doing now.
      : <><PendingReply name={member(selected)} role={singleMember && !multiple ? undefined : memberRole(selected, roles) || "会话成员"} primary={selected === roles.primary} meta={headerDuration}>{activity}</PendingReply>{statuses}{bodyRetry}{followUp}</>)}
  </section>;
  if (summaryFailure) return <div className="summary-failure-entry">
    {retry}
    <div className="summary-only-failure-controls">
      <button type="button" className="text-action summary-only-failure-expand" aria-label={summaryExpanded ? "收起成员回复" : "展开成员回复"} aria-expanded={summaryExpanded}
        onClick={() => setSummaryExpanded(value => !value)}>{summaryExpanded ? "收起成员回复" : "展开成员回复"}</button>
    </div>
    {summaryExpanded && <div className="summary-only-failure-expanded">{body}</div>}
  </div>;
  return superseded ? <details className="timeline-message-version"><summary>旧版本 · 成员回复</summary>{body}</details> : body;
}

type TimelineAttempt = NonNullable<TimelineMessage["attempts"]>[number];
const failureToolKinds: Record<string, string> = { command: "命令", edit: "修改", read: "读取", search: "搜索", web: "联网", other: "工具" };

function failedAttemptFacts(attempt: TimelineAttempt | undefined): string {
  if (!attempt) return "";
  const facts: string[] = [];
  const started = attempt.startedAt ? Date.parse(attempt.startedAt) : NaN;
  const ended = attempt.endedAt ? Date.parse(attempt.endedAt) : NaN;
  if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) facts.push(`耗时 ${formatDurationMs(ended - started)}`);
  const tools = attempt.tools ?? [];
  if (tools.length) {
    const failedTools = tools.filter(tool => tool.status === "failed" || tool.status === "denied").length;
    facts.push(`调用工具 ${tools.length} 项${failedTools ? `（${failedTools} 项失败）` : ""}`);
  }
  return facts.join(" · ");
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
