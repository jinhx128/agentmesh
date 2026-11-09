import { Alert, Button, Checkbox, Modal, Stack, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import type { ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { MemberEditor } from "./NewConversation.js";
import { defaultConversationToolId, type MemberChoice, type ToolOption } from "./model.js";

type Messages = NonNullable<ConversationView["transport"]>["messages"];
interface Page { messages: Messages; hasMore: boolean; nextBefore: number }
export function inviteCanSubmit(snapshot: ConversationView | undefined, member: MemberChoice, busy: boolean): boolean {
  return Boolean(snapshot && !busy && member.name.trim() && member.responsibility.trim() && member.model && member.toolId);
}
export function InviteMember({ opened, client, workspaceId, conversation, onClose, onDone }: { opened: boolean; client: StudioApiClient; workspaceId: string; conversation?: ConversationView; onClose: () => void; onDone: () => void }) {
  const [snapshot, setSnapshot] = useState<ConversationView>(), [page, setPage] = useState<Page>(), [selected, setSelected] = useState<string[]>([]);
  const [tools, setTools] = useState<ToolOption[]>([]), [member, setMember] = useState<MemberChoice>({ name: "", responsibility: "复核", toolId: "", model: "", reasoningEffort: "none", nameCustomized: false });
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  useEffect(() => {
    let live = true; setSelected([]); setPage(undefined); setError(undefined);
    if (opened && conversation) {
      setSnapshot(conversation);
      void client.getJson<Page>(`/api/v1/conversations/${encodeURIComponent(conversation.id)}/messages?workspaceId=${encodeURIComponent(workspaceId)}&limit=50`).then(value => { if (live) setPage(value); }).catch(failure => { if (live) setError(String(failure)); });
      void client.getJson<{ tools: ToolOption[] }>("/api/v1/agents/tools").then(value => { if (live) { setTools(value.tools); setMember({ name: "", responsibility: "复核", toolId: defaultConversationToolId(value.tools), model: "", reasoningEffort: "none", nameCustomized: false }); } }).catch(failure => { if (live) setError(String(failure)); });
    }
    return () => { live = false; };
  }, [opened, conversation?.id, client, workspaceId]);
  const bytes = (page?.messages ?? []).filter(message => selected.includes(message.id)).reduce((total, message) => total + new TextEncoder().encode(message.text).length, 0);
  const submit = async () => {
    if (!snapshot) return; setBusy(true); setError(undefined);
    try {
      await client.postJson(`/api/v1/conversations/${encodeURIComponent(snapshot.id)}/commands?workspaceId=${encodeURIComponent(workspaceId)}`, { schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(), workspaceId, conversationId: snapshot.id, expectedRevision: snapshot.revision,
        command: { kind: "invite", participant: { profileId: "direct", name: member.name.trim(), responsibility: member.responsibility.trim(), profile: { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort } },
          grant: { selectedMessageIds: selected, boundarySequence: snapshot.transport?.messageCount ?? Math.max(0, ...(snapshot.transport?.messages.map(message => message.sequence) ?? [])) } } }); onDone();
    } catch (failure) { setError(String(failure)); } finally { setBusy(false); }
  };
  return <Modal opened={opened} onClose={onClose} title="邀请成员并授权历史" size="min(980px, calc(100vw - 48px))"><Stack>
    <MemberEditor member={member} tools={tools} client={client} onChange={setMember} />
    <Text size="sm">已选择 {selected.length} 条原文，{bytes} 字节。未选择的加入前历史不会授权，旧附件权限需单独授予。</Text>
    <Text size="xs" c="dimmed">部分历史邀请需要此工具通过自动记忆隔离验证；新成员使用独立绑定。</Text>
    {page?.messages.map(message => <Stack key={message.id} gap={4}><Checkbox label={message.text.slice(0, 200)} checked={selected.includes(message.id)} onChange={event => { const checked = event.currentTarget.checked; setSelected(value => checked ? [...value, message.id] : value.filter(id => id !== message.id)); }} />
      {message.text.length > 200 && <details><summary>查看完整原文</summary><Text size="sm" style={{ whiteSpace: "pre-wrap" }}>{message.text}</Text></details>}</Stack>)}
    {page?.hasMore && <Button variant="subtle" disabled={busy || page.messages.length >= 1000} onClick={() => {
      setBusy(true); const id = snapshot?.id;
      void client.getJson<Page>(`/api/v1/conversations/${encodeURIComponent(id ?? "")}/messages?workspaceId=${encodeURIComponent(workspaceId)}&before=${page.nextBefore}&limit=50`).then(older => setPage(value => ({ ...older, messages: [...older.messages, ...(value?.messages ?? [])] }))).catch(failure => setError(String(failure))).finally(() => setBusy(false));
    }}>加载更早历史（尚有省略，最多展示1000条）</Button>}
    {error && <Alert color="red">{error}</Alert>}
    <Button loading={busy} disabled={!inviteCanSubmit(snapshot, member, busy)} onClick={() => void submit()}>仅授予所选历史并邀请</Button>
  </Stack></Modal>;
}
