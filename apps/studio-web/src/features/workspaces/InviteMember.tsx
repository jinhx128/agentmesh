import { Alert, Button, Checkbox, Group, Modal, SegmentedControl, Stack, Text } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { MemberEditor, type HistoryCapability } from "./NewConversation.js";
import { defaultConversationToolId, memberProfileErrorMessage, type MemberChoice, type ToolOption } from "./model.js";

type Messages = NonNullable<ConversationView["transport"]>["messages"];
const historyLimit = 30;
const historyBoundary = (snapshot: ConversationView) => snapshot.transport?.messageCount ?? Math.max(0, ...(snapshot.transport?.messages.map(message => message.sequence) ?? []));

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
  const [historyMode, setHistoryMode] = useState("none"), [capability, setCapability] = useState<HistoryCapability>();
  const generation = useRef(0);
  const refresh = async (id: string, selection: string[]) => {
    const request = ++generation.current;
    setBusy(true); setError(undefined); setNotice(undefined); setNeedsRefresh(true);
    try {
      const result = await loadInviteHistory(client, workspaceId, id, selection);
      if (request !== generation.current) return;
      setSnapshot(result.snapshot); setMessages(result.messages); setSelected(result.selected); setNeedsRefresh(false);
      setNotice(result.removedSelections ? `已刷新，${result.removedSelections} 条已勾选记录不在最近 30 条内，已取消勾选。请核对后再邀请。` : "已刷新，请核对历史后再邀请。");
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
  const bytes = messages.filter(message => selected.includes(message.id)).reduce((total, message) => total + new TextEncoder().encode(message.text).length, 0);
  const submit = async () => {
    if (!snapshot || busy || needsRefresh) return;
    const request = generation.current; setBusy(true); setError(undefined);
    try {
      await client.postJson(`/api/v1/conversations/${encodeURIComponent(snapshot.id)}/commands?workspaceId=${encodeURIComponent(workspaceId)}`, { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: snapshot.id, expectedRevision: snapshot.revision,
        command: { kind: "invite", participant: { profileId: "direct", name: member.name.trim(), profile: { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort } },
          grant: { selectedMessageIds: selected, boundarySequence: historyBoundary(snapshot) } } });
      if (request === generation.current) onDone();
    } catch (failure) { if (request === generation.current) { setError(inviteErrorMessage(failure)); if (String(failure).includes("REVISION_CONFLICT")) setNeedsRefresh(true); } }
    finally { if (request === generation.current) setBusy(false); }
  };
  return <Modal opened={opened} onClose={onClose} title="邀请成员并授权历史" size="min(980px, calc(100vw - 48px))"><Stack>
    <MemberEditor member={member} tools={tools} client={client} onChange={next => { if (next.toolId !== member.toolId || next.model !== member.model || next.reasoningEffort !== member.reasoningEffort) setCapability(undefined); setMember(next); }} onCapability={setCapability} />
    <SegmentedControl aria-label="旧历史授权" value={historyMode} disabled={busy} data={[{ value: "none", label: "不看旧历史" }, { value: "selected", label: "选择旧历史" }]} onChange={mode => { setHistoryMode(mode); if (mode === "none") setSelected([]); setError(undefined); }} />
    <Text size="sm">{historyMode === "none" ? "新成员从加入后的消息开始，不授权加入前的任何聊天记录。" : `已选择 ${selected.length} 条原文，${bytes} 字节。未选择的加入前历史不会授权。`}旧附件权限需单独授予。</Text>
    <Alert color={error ? "red" : "blue"}><Group justify="space-between" wrap="nowrap" align="center">
      <Text size="sm" style={{ flex: 1 }}>{error ?? notice ?? "仅展示最近 30 条记录，请勾选要授权给新成员的历史。"}</Text>
      <Button size="xs" variant="light" loading={busy} disabled={!conversation} onClick={() => { if (conversation && !busy) void refresh(conversation.id, selected); }}>刷新</Button>
    </Group></Alert>
    {historyMode === "selected" && <><Text size="xs" c="dimmed">最近 {messages.length} 条记录（最多 30 条）</Text>
    {messages.map(message => <Stack key={message.id} gap={4}><Checkbox disabled={busy} label={message.text.slice(0, 200)} checked={selected.includes(message.id)} onChange={event => { const checked = event.currentTarget.checked; setSelected(value => checked ? [...value, message.id] : value.filter(id => id !== message.id)); }} />
      {message.text.length > 200 && <details><summary>查看完整原文</summary><Text size="sm" style={{ whiteSpace: "pre-wrap" }}>{message.text}</Text></details>}</Stack>)}</>}
    <Button loading={busy} disabled={needsRefresh || !inviteCanSubmit(snapshot, member, busy) || !!snapshot && selected.length < historyBoundary(snapshot) && capability?.state !== "verified"} onClick={() => void submit()}>{historyMode === "none" ? "不看旧历史并邀请" : "仅授予所选历史并邀请"}</Button>
  </Stack></Modal>;
}
