import { Button, Checkbox, Radio, Textarea, TextInput } from "@mantine/core";
import { useState } from "react";
import type { ConversationApproval, ConversationCommand, ConversationQuestion, ConversationView } from "@agentmesh/sdk";
import { conversationErrorMessage } from "./errors.js";

const verbs: Record<ConversationApproval["kind"], string> = { command: "想运行命令", edit: "想修改", other: "想执行操作" };

/** Pending confirmations, newest last; members still running are waiting on these. */
export function pendingApprovals(conversation: Pick<ConversationView, "approvals">) {
  return (conversation.approvals ?? []).filter(approval => approval.state === "pending");
}

/** Questions members are waiting for you to answer. */
export function pendingQuestions(conversation: Pick<ConversationView, "questions">) {
  return (conversation.questions ?? []).filter(question => question.state === "pending");
}

/**
 * What members are waiting on, above the input box so it stays in view while the conversation
 * scrolls: their questions first, then confirmations. Each answer goes to the exact call that asked.
 */
export function ApprovalPanel({ conversation, onCommand, disabled }: {
  conversation: ConversationView; disabled?: boolean;
  onCommand: (command: ConversationCommand) => Promise<void>;
}) {
  const approvals = pendingApprovals(conversation), questions = pendingQuestions(conversation);
  if (!approvals.length && !questions.length) return null;
  const member = (id: string) => conversation.participants.find(p => p.id === id)?.name ?? "成员";
  return <>
    {!!questions.length && <section className="approval-panel is-question" aria-label="等你回答">
      <header className="approval-panel-header"><span className="approval-panel-count">{questions.length}</span> 个提问待回答</header>
      {questions.map(question => <QuestionCard key={question.id} question={question} disabled={disabled} member={member(question.participantId)} onCommand={onCommand}/>)}
    </section>}
    {!!approvals.length && <section className="approval-panel" aria-label="等你确认">
      <header className="approval-panel-header"><span className="approval-panel-count">{approvals.length}</span> 项操作待确认</header>
      {approvals.map(approval => <ApprovalCard key={approval.id} approval={approval} disabled={disabled} member={member(approval.participantId)} onCommand={onCommand}/>)}
    </section>}
  </>;
}

/** The answers a card would submit: chosen options plus typed text, secret questions left out. */
export function questionAnswers(question: Pick<ConversationQuestion, "questions">, chosen: Record<string, string[]>, typed: Record<string, string>) {
  const answers: Record<string, string[]> = {};
  for (const item of question.questions) {
    if (item.secret) continue;
    const values = [...(chosen[item.id] ?? []), ...(typed[item.id]?.trim() ? [typed[item.id].trim()] : [])];
    if (values.length) answers[item.id] = values;
  }
  return answers;
}

function QuestionCard({ question, member, disabled, onCommand }: { question: ConversationQuestion; member: string; disabled?: boolean; onCommand: (command: ConversationCommand) => Promise<void> }) {
  const [chosen, setChosen] = useState<Record<string, string[]>>({}), [typed, setTyped] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<string>(), [error, setError] = useState<string>();
  const answers = questionAnswers(question, chosen, typed);
  const send = async (action: "submit" | "skip") => {
    setPending(action); setError(undefined);
    try { await onCommand({ kind: "question.answer", questionId: question.id, action, ...(action === "submit" ? { answers } : {}) }); }
    catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setPending(undefined); }
  };
  const busy = disabled || !!pending;
  return <article className="approval-card question-card">
    <div className="approval-card-head">
      <span className="timeline-avatar" aria-hidden="true">{member.slice(0, 1)}</span>
      <span><strong>{member}</strong> 问你{question.questions.length > 1 ? ` ${question.questions.length} 个问题` : ""}</span>
    </div>
    {question.questions.map(item => <fieldset key={item.id} className="question-item" disabled={busy}>
      <legend>{item.header && <span className="question-item-header">{item.header}</span>}{item.question}</legend>
      {item.secret ? <p className="question-item-note">这个问题需要输入私密内容（如密码），AgentMesh 暂不经由会话传递，可以跳过。</p> : <>
        {!!item.options.length && (item.multiple
          ? <Checkbox.Group value={chosen[item.id] ?? []} onChange={value => setChosen(current => ({ ...current, [item.id]: value }))}>
              <div className="question-options">{item.options.map(option => <Checkbox key={option.label} value={option.label} label={option.label} description={option.description}/>)}</div>
            </Checkbox.Group>
          : <Radio.Group value={chosen[item.id]?.[0] ?? null} onChange={value => setChosen(current => ({ ...current, [item.id]: [value] }))}>
              <div className="question-options">{item.options.map(option => <Radio key={option.label} value={option.label} label={option.label} description={option.description}/>)}</div>
            </Radio.Group>)}
        {item.other && <TextInput size="xs" placeholder={item.options.length ? "其他（自己填写）" : "你的回答"} value={typed[item.id] ?? ""}
          onChange={event => { const value = event.currentTarget.value; setTyped(current => ({ ...current, [item.id]: value })); }}/>}
      </>}
    </fieldset>)}
    <div className="approval-card-actions">
      <Button size="compact-sm" loading={pending === "submit"} disabled={busy || !Object.keys(answers).length} onClick={() => void send("submit")}>提交回答</Button>
      <Button size="compact-sm" variant="subtle" disabled={busy} title={`不回答，让${member}按自己的判断继续`} onClick={() => void send("skip")}>跳过</Button>
    </div>
    {error && <small role="alert" className="approval-card-error">{error}</small>}
  </article>;
}

function ApprovalCard({ approval, member, disabled, onCommand }: { approval: ConversationApproval; member: string; disabled?: boolean; onCommand: (command: ConversationCommand) => Promise<void> }) {
  const [pending, setPending] = useState<string>(), [error, setError] = useState<string>();
  const [declining, setDeclining] = useState(false), [reason, setReason] = useState("");
  const answer = async (decision: "allow" | "allow_request" | "deny") => {
    setPending(decision); setError(undefined);
    try { await onCommand({ kind: "approval.answer", approvalId: approval.id, decision, ...(decision === "deny" && reason.trim() ? { message: reason.trim() } : {}) }); }
    catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setPending(undefined); }
  };
  const busy = disabled || !!pending;
  return <article className="approval-card" data-kind={approval.kind}>
    <div className="approval-card-head">
      <span className="timeline-avatar" aria-hidden="true">{member.slice(0, 1)}</span>
      <span><strong>{member}</strong> {verbs[approval.kind]}</span>
    </div>
    <code className="approval-card-title">{approval.title}</code>
    {approval.detail && <p className="approval-card-detail">{approval.detail}</p>}
    {declining && <Textarea size="xs" autosize minRows={1} maxRows={4} placeholder="拒绝理由（可选），成员会看到" value={reason} onChange={event => setReason(event.currentTarget.value)}/>}
    <div className="approval-card-actions">
      {declining ? <>
        <Button size="compact-sm" color="red" variant="light" loading={pending === "deny"} disabled={busy} onClick={() => void answer("deny")}>确认拒绝</Button>
        <Button size="compact-sm" variant="subtle" disabled={busy} onClick={() => setDeclining(false)}>返回</Button>
      </> : <>
        <Button size="compact-sm" loading={pending === "allow"} disabled={busy} onClick={() => void answer("allow")}>允许</Button>
        <Button size="compact-sm" variant="light" loading={pending === "allow_request"} disabled={busy} title={`这次请求结束前，${member}同类的操作不再问你`} onClick={() => void answer("allow_request")}>本次请求内都允许</Button>
        <Button size="compact-sm" variant="subtle" color="red" disabled={busy} onClick={() => setDeclining(true)}>拒绝</Button>
      </>}
    </div>
    {error && <small role="alert" className="approval-card-error">{error}</small>}
  </article>;
}
