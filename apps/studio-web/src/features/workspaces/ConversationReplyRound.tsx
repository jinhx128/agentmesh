import { useState, type ReactNode } from "react";
import { Tabs } from "@mantine/core";
import { MessageProgress } from "./MessageProgress.js";
import { roundMembers, type ReplyRound, type TimelineMessage } from "./reply-rounds.js";

export function ConversationReplyRound({ round, member, renderMessage, phase, statuses, superseded }: {
  round: ReplyRound; member: (id: string) => string; renderMessage: (m: TimelineMessage, compact: boolean, primaryId: string | null) => ReactNode;
  phase?: string; statuses: ReactNode; superseded: boolean;
}) {
  const [choice, setChoice] = useState<string | null>(null);
  const { ids, primary, failed } = roundMembers(round);
  const selected = choice && ids.includes(choice) ? choice : primary ?? ids[0];
  const multiple = ids.length > 1;
  const replies = round.replies.filter(m => m.senderParticipantId === selected);
  const progress = phase && <MessageProgress label={phase} showLabel/>;
  const renderBody = () => replies.map(m => renderMessage(m, multiple, primary ?? null));
  const body = <section className="timeline-round" data-round-id={round.id} aria-label="本轮成员回复">
    {progress}
    {multiple ? <Tabs className="reply-tabs" value={selected} onChange={setChoice} keepMounted={false}>
      <Tabs.List aria-label="切换本轮成员回复">{ids.map(id => <Tabs.Tab key={id} value={id} title={member(id)}>
        <span className="reply-tab-name">{member(id)}</span>{primary === id && <span className="reply-primary">主</span>}
        {failed.has(id) && <span className="reply-tab-failure" aria-label="执行失败">!</span>}
      </Tabs.Tab>)}</Tabs.List>
      {ids.map(id => <Tabs.Panel value={id} key={id}>{id === selected && (replies.length ? renderBody() : <p className="reply-placeholder">{emptyLabel(id, failed, round)}</p>)}</Tabs.Panel>)}
    </Tabs> : renderBody()}
    {statuses}
  </section>;
  return superseded ? <details className="timeline-message-version"><summary>旧版本 · 成员回复</summary>{body}</details> : body;
}

function emptyLabel(id: string, failed: ReadonlySet<string>, round: ReplyRound) {
  if (failed.has(id)) return "该成员的执行未完成。";
  const skipped = round.executions.flatMap(e => e.nonParticipation ?? []).find(p => p.participantId === id);
  if (skipped) return `本轮未参与：${skipped.reason}`;
  if (!round.root) return "当前记录中没有该成员的回复，可向上滚动查看更早记录。";
  return "暂无回复";
}
