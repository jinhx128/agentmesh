import { useState, type ReactNode } from "react";
import { Tabs, Tooltip } from "@mantine/core";
import { attemptCliReason, memberInitial } from "./model.js";
import { memberRole, roundMembers, type HistoricalRoles, type ReplyRound, type TimelineMessage } from "./reply-rounds.js";

export function ConversationReplyRound({ round, member, renderMessage, statuses, superseded, folded, roles, messages }: {
  round: ReplyRound; member: (id: string) => string; renderMessage: (m: TimelineMessage, compact: boolean) => ReactNode;
  messages: ReadonlyMap<string, TimelineMessage>; folded: boolean; roles: HistoricalRoles; statuses: ReactNode; superseded: boolean;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const { ids, coordinator, failed } = roundMembers(round);
  const selected = choice && ids.includes(choice) ? choice : coordinator ?? ids[0];
  const multiple = ids.length > 1;
  const final = round.final;
  const opening = final && round.root?.deliveries?.find(d => d.participantId === final.execution.ownerParticipantId)?.outputMessageId;
  const replies = round.replies.filter(m => m.senderParticipantId === selected && (m.id !== opening || m.id === round.final?.messageId));
  const renderBody = () => replies.map(m => renderMessage(m, multiple));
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
          {replies.length ? renderBody() : <p className="reply-placeholder">{emptyLabel(id, failed, round, messages)}</p>}
        </>}
      </Tabs.Panel>)}
    </Tabs> : renderBody())}
    {statuses}
  </section>;
  return superseded ? <details className="timeline-message-version"><summary>旧版本 · 成员回复</summary>{body}</details> : body;
}

function emptyLabel(id: string, failed: ReadonlySet<string>, round: ReplyRound, messages: ReadonlyMap<string, TimelineMessage>) {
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
  return "暂无回复";
}
