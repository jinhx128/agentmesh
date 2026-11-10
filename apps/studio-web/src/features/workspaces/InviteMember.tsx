import { Button, Checkbox, Modal, SegmentedControl, Text } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { MemberEditor, MemberHistoryIsolation, type HistoryCapability } from "./NewConversation.js";
import { defaultConversationToolId, memberProfileErrorMessage, type MemberChoice, type ToolOption } from "./model.js";

type Messages = NonNullable<ConversationView["transport"]>["messages"];
const historyLimit = 30;
const historyBoundary = (snapshot: ConversationView) => snapshot.transport?.messageCount ?? Math.max(0, ...(snapshot.transport?.messages.map(message => message.sequence) ?? []));
type HistoryMode = "none" | "selected" | "all";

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

export function inviteHistoryBlockReason(snapshot: ConversationView | undefined, selected: string[], mode: HistoryMode, capability?: HistoryCapability): string | undefined {
  if (!snapshot) return undefined;
  const count = historyBoundary(snapshot);
  if (mode === "all") return count > 1000 ? "全部旧历史超过当前 1000 条授权上限，请选择支持历史隔离的工具并勾选记录。" : undefined;
  if (count === 0 || mode === "selected" && selected.length === count || capability?.state === "verified") return undefined;
  return capability?.code === "ISOLATION_PROBE_UNSUPPORTED"
    ? "此工具暂不支持隐藏旧历史，可选择“全部旧历史”或更换工具。"
    : "隐藏旧历史需先验证隔离，也可选择“全部旧历史”。";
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
  if (message.includes("INVITE_HISTORY_LIMIT")) return "全部旧历史超过当前 1000 条授权上限，请选择支持历史隔离的工具并勾选记录。";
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
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [notice, setNotice] = useState<string>(), [needsRefresh, setNeedsRefresh] = useState(false);
  const [historyMode, setHistoryMode] = useState<HistoryMode>("none"), [capability, setCapability] = useState<HistoryCapability>();
  const generation = useRef(0);
  const refresh = async (id: string, selection: string[]) => {
    const request = ++generation.current;
    setBusy(true); setError(undefined); setNotice(undefined); setNeedsRefresh(true);
    try {
      const result = await loadInviteHistory(client, workspaceId, id, selection);
      if (request !== generation.current) return;
      setSnapshot(result.snapshot); setMessages(result.messages); setSelected(result.selected); setNeedsRefresh(false);
      setNotice(result.removedSelections ? `${result.removedSelections} 条已选记录已移出最近 30 条，已取消勾选，请核对。` : undefined);
    } catch (failure) { if (request === generation.current) setError(inviteErrorMessage(failure, true)); }
    finally { if (request === generation.current) setBusy(false); }
  };
  useEffect(() => {
    let live = true; setSelected([]); setHistoryMode("none"); setCapability(undefined); setMessages([]); setSnapshot(undefined); setError(undefined); setNotice(undefined); setBusy(false); setNeedsRefresh(false);
    if (opened && conversation) {
      void refresh(conversation.id, []);
      void client.getJson<{ tools: ToolOption[] }>("/api/v1/agents/tools").then(value => { if (live) { setTools(value.tools); setMember({ name: "", toolId: defaultConversationToolId(value.tools), model: "", reasoningEffort: "none", nameCustomized: false }); } }).catch(() => { if (live) setError("工具列表加载失败，请关闭弹窗后重新打开。"); });
    }
    return () => { live = false; generation.current++; };
  }, [opened, conversation?.id, client, workspaceId]);
  const count = snapshot ? historyBoundary(snapshot) : 0;
  const needsIsolation = !!snapshot && count > 0 && historyMode !== "all" && !(historyMode === "selected" && selected.length === count);
  const historyBlockReason = inviteHistoryBlockReason(snapshot, selected, historyMode, capability);
  const submit = async () => {
    if (!snapshot || !inviteCanSubmit(snapshot, member, busy) || needsRefresh || historyBlockReason) return;
    const request = generation.current; setBusy(true); setError(undefined);
    try {
      const selectedMessageIds = historyMode === "all" ? await loadAllInviteHistory(client, snapshot) : historyMode === "none" ? [] : selected;
      if (request !== generation.current) return;
      await client.postJson(`/api/v1/conversations/${encodeURIComponent(snapshot.id)}/commands?workspaceId=${encodeURIComponent(workspaceId)}`, { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: snapshot.id, expectedRevision: snapshot.revision,
        command: { kind: "invite", participant: { profileId: "direct", name: member.name.trim(), profile: { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort } },
          grant: { selectedMessageIds, boundarySequence: historyBoundary(snapshot) } } });
      if (request === generation.current) onDone();
    } catch (failure) { if (request === generation.current) { setError(inviteErrorMessage(failure)); if (String(failure).includes("REVISION_CONFLICT")) setNeedsRefresh(true); } }
    finally { if (request === generation.current) setBusy(false); }
  };
  return <Modal opened={opened} onClose={onClose} centered title="邀请成员" size="min(900px, calc(100vw - 32px))" classNames={{ content: "invite-member-modal", header: "invite-member-header", body: "invite-member-body" }}>
    <div className="invite-member-scroll">
      <MemberEditor member={member} tools={tools} client={client} plain showHistoryIsolation={false} onChange={next => { if (next.toolId !== member.toolId || next.model !== member.model || next.reasoningEffort !== member.reasoningEffort) setCapability(undefined); setMember(next); }} />
      <section className="invite-history-section" aria-label="历史权限">
        <div className="invite-history-heading"><h3>加入前的聊天记录</h3>
          <Button size="compact-xs" variant="subtle" loading={busy} disabled={!conversation} leftSection={<RefreshHistoryIcon/>} onClick={() => { if (conversation && !busy) void refresh(conversation.id, selected); }}>刷新</Button>
        </div>
        <SegmentedControl aria-label="旧历史授权" value={historyMode} disabled={busy} data={[{ value: "none", label: "不看旧历史" }, { value: "selected", label: "选择记录" }, { value: "all", label: "全部旧历史" }]} onChange={mode => { setHistoryMode(mode as HistoryMode); if (mode !== "selected") setSelected([]); setError(undefined); }} />
        <p className="invite-history-description">{historyMode === "none" ? "仅接收加入后的新消息。" : historyMode === "all" ? `可见加入前的全部 ${snapshot ? count : "…"} 条聊天记录。` : `已选 ${selected.length} 条，仅展示最近 ${messages.length} 条（最多 30 条）。`}<span>旧附件需另行授权。</span></p>
        {historyMode === "selected" && <div className="invite-history-records" aria-label="可授权的历史记录">
          {!messages.length && <p className="invite-history-empty">{busy ? "正在读取记录…" : "暂无聊天记录"}</p>}
          {messages.map(message => <div className={`invite-history-record ${selected.includes(message.id) ? "is-selected" : ""}`} key={message.id}>
            <Checkbox disabled={busy} label={<span className="invite-history-record-label"><strong>{message.senderParticipantId ? snapshot?.participants.find(participant => participant.id === message.senderParticipantId)?.name ?? "成员" : "你"}<small>#{message.sequence}</small></strong><span>{message.text.slice(0, 200)}</span></span>} checked={selected.includes(message.id)} onChange={event => { const checked = event.currentTarget.checked; setSelected(value => checked ? [...value, message.id] : value.filter(id => id !== message.id)); }} />
            {message.text.length > 200 && <details><summary>查看完整原文</summary><Text size="sm" style={{ whiteSpace: "pre-wrap" }}>{message.text}</Text></details>}
          </div>)}
        </div>}
        <MemberHistoryIsolation member={member} client={client} onCapability={setCapability} compact needed={needsIsolation} reason={historyBlockReason}/>
        {!needsIsolation && historyBlockReason && <div className="invite-history-status" role="status"><span className="invite-status-icon" aria-hidden="true">i</span><span>{historyBlockReason}</span></div>}
        {(error || notice) && <div className={`invite-feedback ${error ? "is-error" : ""}`} role={error ? "alert" : "status"}><span className="invite-status-icon" aria-hidden="true">!</span><span>{error ?? notice}</span></div>}
      </section>
    </div>
    <footer className="invite-member-footer"><Button variant="default" onClick={onClose} disabled={busy}>取消</Button><Button loading={busy} disabled={needsRefresh || !inviteCanSubmit(snapshot, member, busy) || !!historyBlockReason} onClick={() => void submit()}>邀请成员</Button></footer>
  </Modal>;
}

function RefreshHistoryIcon() {
  return <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M16.3 8A6.5 6.5 0 1 0 16 13M16.5 3.5V8H12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>;
}
