import { Button, Checkbox, Modal, Popover } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { formatLocalDateTime } from "../../app/time.js";
import { MemberEditor, MemberHistoryIsolation, type HistoryCapability } from "./NewConversation.js";
import { defaultConversationToolId, memberProfileErrorMessage, type MemberChoice, type ToolOption } from "./model.js";

type Messages = NonNullable<ConversationView["transport"]>["messages"];
const historyLimit = 30;
const historyBoundary = (snapshot: ConversationView) => snapshot.transport?.messageCount ?? Math.max(0, ...(snapshot.transport?.messages.map(message => message.sequence) ?? []));

export async function loadAllInviteHistory(client: StudioApiClient, snapshot: ConversationView): Promise<string[]> {
  const boundary = historyBoundary(snapshot);
  if (boundary > 1000) throw new Error("INVITE_HISTORY_LIMIT");
  const ids: string[] = [];
  for (let before = boundary + 1; before > 1;) {
    const limit = Math.min(50, before - 1);
    const page = await client.getJson<{ messages: Messages }>(`/api/v1/conversations/${encodeURIComponent(snapshot.id)}/messages?workspaceId=${encodeURIComponent(snapshot.workspaceId)}&before=${before}&limit=${limit}`);
    if (page.messages.length !== limit || page.messages.some((message, i) => message.sequence !== before - limit + i)) throw new Error("INVITE_HISTORY_INCOMPLETE");
    ids.unshift(...page.messages.map(message => message.id));
    before -= limit;
  }
  if (new Set(ids).size !== boundary) throw new Error("INVITE_HISTORY_INCOMPLETE");
  return ids;
}

export function inviteHistoryBlockReason(snapshot: ConversationView | undefined, selected: string[], capability?: HistoryCapability): string | undefined {
  if (!snapshot) return undefined;
  const count = historyBoundary(snapshot);
  if (selected.length > 1000) return "一次最多授权 1000 条记录，请只勾选需要的记录。";
  if (count === 0 || selected.length === count && new Set(selected).size === count || capability?.state === "verified") return undefined;
  if (count > 1000) return capability?.code === "ISOLATION_PROBE_UNSUPPORTED"
    ? "旧历史超过 1000 条授权上限，且此工具暂不支持隐藏旧历史，请更换支持历史隔离的工具。"
    : "旧历史超过 1000 条，无法全选；请先验证历史隔离，再勾选需要的记录。";
  return capability?.code === "ISOLATION_PROBE_UNSUPPORTED"
    ? "此工具暂不支持隐藏旧历史，请勾选表头“全选”后邀请，或更换工具。"
    : "未勾选的旧记录将隐藏，需先验证隔离；也可勾选表头“全选”。";
}

export async function loadInviteHistory(client: StudioApiClient, workspaceId: string, conversationId: string, selected: string[] = []) {
  const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}`;
  const scope = `workspaceId=${encodeURIComponent(workspaceId)}`;
  const snapshot = await client.getJson<ConversationView>(`${route}?${scope}`);
  const boundary = historyBoundary(snapshot);
  const page = await client.getJson<{ messages: Messages }>(`${route}/messages?${scope}&before=${boundary + 1}&limit=${historyLimit}`);
  const messages = page.messages.filter(message => message.sequence <= boundary).slice(-historyLimit);
  const retained = selected.filter(id => messages.some(message => message.id === id));
  return { snapshot, messages, selected: retained, removedSelections: selected.length - retained.length };
}

export function inviteErrorMessage(failure: unknown, refreshing = false): string {
  const message = failure instanceof Error ? failure.message : String(failure);
  if (message.includes("REVISION_CONFLICT")) return "会话内容或状态已更新，本次邀请未提交。请点击刷新，核对历史后再邀请。";
  if (message.includes("HISTORY_ISOLATION_UNVERIFIED")) return "本次邀请未提交：不看旧历史或只授权部分记录，需要先通过历史隔离验证。";
  if (message.includes("DUPLICATE_MEMBER_NAME")) return "已有同名成员，请修改成员名称后再邀请。";
  if (message.includes("INVITE_HISTORY_LIMIT")) return "一次最多授权 1000 条记录，请只勾选需要的记录。";
  if (message.includes("INVITE_HISTORY_INCOMPLETE")) return "旧历史未完整读取，本次邀请未提交。请刷新后再试。";
  const profileError = memberProfileErrorMessage(failure);
  if (profileError) return profileError;
  return refreshing ? "刷新失败，成员配置和原有勾选已保留，请稍后再刷新。" : "邀请未完成，请检查连接或工具配置后再试。";
}
export function inviteCanSubmit(snapshot: ConversationView | undefined, member: MemberChoice, busy: boolean): boolean {
  return Boolean(snapshot && !busy && member.name.trim() && member.model && member.toolId);
}
export function InviteMember({ opened, client, workspaceId, conversation, onClose, onDone }: { opened: boolean; client: StudioApiClient; workspaceId: string; conversation?: ConversationView; onClose: () => void; onDone: () => void }) {
  const [snapshot, setSnapshot] = useState<ConversationView>(), [messages, setMessages] = useState<Messages>([]), [selected, setSelected] = useState<string[]>([]);
  const [tools, setTools] = useState<ToolOption[]>([]), [member, setMember] = useState<MemberChoice>({ name: "", toolId: "", model: "", reasoningEffort: "none", nameCustomized: false });
  const [operation, setOperation] = useState<"refresh" | "selectAll" | "invite">(), [error, setError] = useState<string>(), [notice, setNotice] = useState<string>(), [needsRefresh, setNeedsRefresh] = useState(false);
  const busy = operation !== undefined;
  const [capability, setCapability] = useState<HistoryCapability>();
  const generation = useRef(0);
  const refresh = async (id: string, selection: string[]) => {
    const request = ++generation.current;
    setOperation("refresh"); setError(undefined); setNotice(undefined);
    try {
      const result = await loadInviteHistory(client, workspaceId, id, selection);
      if (request !== generation.current) return;
      setSnapshot(result.snapshot); setMessages(result.messages); setSelected(result.selected); setNeedsRefresh(false);
      setNotice(result.removedSelections ? `${result.removedSelections} 条已选记录已移出最近 30 条，已取消勾选，请核对。` : undefined);
    } catch (failure) { if (request === generation.current) { setError(inviteErrorMessage(failure, true)); setNeedsRefresh(true); } }
    finally { if (request === generation.current) setOperation(undefined); }
  };
  useEffect(() => {
    let live = true; setSelected([]); setCapability(undefined); setMessages([]); setSnapshot(undefined); setError(undefined); setNotice(undefined); setOperation(undefined); setNeedsRefresh(false);
    if (opened && conversation) {
      void refresh(conversation.id, []);
      void client.getJson<{ tools: ToolOption[] }>("/api/v1/agents/tools").then(value => { if (live) { setTools(value.tools); setMember({ name: "", toolId: defaultConversationToolId(value.tools), model: "", reasoningEffort: "none", nameCustomized: false }); } }).catch(() => { if (live) setError("工具列表加载失败，请关闭弹窗后重新打开。"); });
    }
    return () => { live = false; generation.current++; };
  }, [opened, conversation?.id, client, workspaceId]);
  const count = snapshot ? historyBoundary(snapshot) : 0;
  const allSelected = count > 0 && selected.length === count && new Set(selected).size === count;
  const needsIsolation = !!snapshot && count > 0 && !allSelected;
  const historyBlockReason = inviteHistoryBlockReason(snapshot, selected, capability);
  const selectAll = async (checked: boolean) => {
    if (!snapshot || busy) return;
    setError(undefined); setNotice(undefined);
    if (!checked) { setSelected([]); return; }
    const request = generation.current;
    setOperation("selectAll");
    try {
      const ids = await loadAllInviteHistory(client, snapshot);
      if (request === generation.current) setSelected(ids);
    } catch (failure) { if (request === generation.current) setError(inviteErrorMessage(failure)); }
    finally { if (request === generation.current) setOperation(undefined); }
  };
  const submit = async () => {
    if (!snapshot || !inviteCanSubmit(snapshot, member, busy) || needsRefresh || historyBlockReason) return;
    const request = generation.current; setOperation("invite"); setError(undefined);
    try {
      await client.postJson(`/api/v1/conversations/${encodeURIComponent(snapshot.id)}/commands?workspaceId=${encodeURIComponent(workspaceId)}`, { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: snapshot.id, expectedRevision: snapshot.revision,
        command: { kind: "invite", participant: { profileId: "direct", name: member.name.trim(), profile: { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort } },
          grant: { selectedMessageIds: selected, boundarySequence: historyBoundary(snapshot) } } });
      if (request === generation.current) onDone();
    } catch (failure) { if (request === generation.current) { setError(inviteErrorMessage(failure)); if (String(failure).includes("REVISION_CONFLICT")) setNeedsRefresh(true); } }
    finally { if (request === generation.current) setOperation(undefined); }
  };
  return <Modal opened={opened} onClose={onClose} title="邀请成员" classNames={{ content: "invite-member-modal", header: "invite-member-header", body: "invite-member-body" }}>
    <div className="invite-member-scroll">
      <MemberEditor member={member} tools={tools} client={client} plain showHistoryIsolation={false} onChange={next => { if (next.toolId !== member.toolId || next.model !== member.model || next.reasoningEffort !== member.reasoningEffort) setCapability(undefined); setMember(next); }} />
      <section className="invite-history-section" aria-label="历史权限">
        <div className="invite-history-heading"><h3>加入前的聊天记录</h3>
          <Button size="compact-xs" variant="subtle" aria-busy={operation === "refresh"} aria-disabled={busy} disabled={!conversation} leftSection={<RefreshHistoryIcon/>} onClick={() => { if (conversation && !busy) void refresh(conversation.id, selected); }}>刷新</Button>
        </div>
        <p className="invite-history-description">共 {snapshot ? count : "…"} 条 · 已勾选 {selected.length} 条{count > historyLimit && ` · 展示最近 ${messages.length} 条（最多 30 条）`}<span>仅授权勾选的记录，旧附件需另行授权。</span></p>
        <div className="invite-history-table-wrap">
          <table className="invite-history-table" aria-label="可授权的历史记录">
            <thead><tr><th scope="col" className="invite-history-sequence">序号</th><th scope="col" className="invite-history-check"><Checkbox size="xs" aria-label={`全选全部 ${count} 条旧记录`} title={count > 1000 ? "单次最多授权 1000 条，无法全选" : `全选全部 ${count} 条旧记录`} aria-disabled={busy} disabled={needsRefresh || !snapshot || !count || count > 1000} checked={allSelected} indeterminate={!allSelected && selected.length > 0} onChange={event => void selectAll(event.currentTarget.checked)}/></th><th scope="col" className="invite-history-sender">发送者</th><th scope="col">消息内容</th><th scope="col" className="invite-history-time">发送时间</th></tr></thead>
            <tbody>{!messages.length && <tr><td colSpan={5} className="invite-history-empty">{busy ? "正在读取记录…" : "暂无聊天记录"}</td></tr>}
            {messages.map(message => {
              const sender = message.internal ? "系统" : message.senderParticipantId ? snapshot?.participants.find(participant => participant.id === message.senderParticipantId)?.name ?? "成员" : "你";
              return <tr className={selected.includes(message.id) ? "is-selected" : ""} key={message.id}>
              <td className="invite-history-sequence">{message.sequence}</td>
              <td className="invite-history-check"><Checkbox size="xs" aria-label={`授权第 ${message.sequence} 条记录`} aria-disabled={busy} disabled={needsRefresh} checked={selected.includes(message.id)} onChange={event => { if (busy) return; const checked = event.currentTarget.checked; setSelected(value => checked ? [...new Set([...value, message.id])] : value.filter(id => id !== message.id)); setError(undefined); setNotice(undefined); }}/></td>
              <td className="invite-history-sender"><span title={sender}>{sender}</span></td>
              <td className="invite-history-text"><InviteHistoryPreview message={message}/></td>
              <td className="invite-history-time"><time dateTime={message.createdAt} title={message.createdAt ? formatLocalDateTime(message.createdAt) : "发送时间未记录"}>{message.createdAt ? formatLocalDateTime(message.createdAt).slice(5, 16) : "未记录"}</time></td>
            </tr>; })}</tbody>
          </table>
        </div>
        <MemberHistoryIsolation member={member} client={client} onCapability={setCapability} compact needed={needsIsolation} reason={historyBlockReason}/>
        {!needsIsolation && historyBlockReason && <div className="invite-history-status" role="status"><span className="invite-status-icon" aria-hidden="true">i</span><span>{historyBlockReason}</span></div>}
        {(error || notice) && <div className={`invite-feedback ${error ? "is-error" : ""}`} role={error ? "alert" : "status"}><span className="invite-status-icon" aria-hidden="true">!</span><span>{error ?? notice}</span></div>}
      </section>
    </div>
    <footer className="invite-member-footer"><Button variant="default" onClick={onClose} disabled={operation === "invite"}>取消</Button><Button loading={operation === "invite"} aria-disabled={busy} disabled={needsRefresh || !inviteCanSubmit(snapshot, member, operation === "selectAll" || operation === "invite") || !!historyBlockReason} onClick={() => void submit()}>邀请成员</Button></footer>
  </Modal>;
}

function InviteHistoryPreview({ message }: { message: Messages[number] }) {
  return <Popover position="bottom-start" width={460} shadow="md" radius="md" withinPortal returnFocus>
    <Popover.Target><button type="button" className="invite-history-preview" aria-label={`查看第 ${message.sequence} 条完整消息`} title={message.text}>{message.text}</button></Popover.Target>
    <Popover.Dropdown className="invite-history-fulltext" aria-label={`第 ${message.sequence} 条完整消息`}><div className="invite-history-fulltext-heading">第 {message.sequence} 条记录<span>{message.createdAt ? formatLocalDateTime(message.createdAt) : "发送时间未记录"}</span></div><div className="invite-history-fulltext-content">{message.text}</div></Popover.Dropdown>
  </Popover>;
}

function RefreshHistoryIcon() {
  return <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M16.3 8A6.5 6.5 0 1 0 16 13M16.5 3.5V8H12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>;
}
