import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useEffect, useMemo, useState } from "react";
import { createStudioApiClient } from "../../api/client.js";

export interface BusyConversation { workspaceId: string; id: string; title: string }

export function conversationQuitPrompt(busy: BusyConversation[]) {
  if (busy.length === 1) return { title: `退出“${busy[0]!.title || "未命名会话"}”？`, description: "退出会停止这个会话里正在执行的成员，会话变为已暂停，之后可以继续。CLI 的 call / run 不受影响。", showList: false };
  return { title: busy.length > 1 ? `退出并暂停 ${busy.length} 个进行中的会话？` : "退出并暂停进行中的会话？", description: "退出会停止这些会话里正在执行的成员，会话变为已暂停，之后可以继续。CLI 的 call / run 不受影响。", showList: true };
}

/**
 * Cmd+Q, closing the window and Dock or system quits ask here first. Only running conversations
 * need an answer: quitting pauses them, while CLI calls and runs keep running on their own.
 */
export function ConversationQuitDialog() {
  const client = useMemo(() => createStudioApiClient(), []);
  const [ask, setAsk] = useState<number>();
  const [busy, setBusy] = useState<BusyConversation[]>([]);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let disposed = false, unlisten: (() => void) | undefined;
    void Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core")]).then(async ([{ listen }, { invoke }]) => {
      const release = await listen<number>("agentmesh:quit-requested", async ({ payload }) => {
        let rows: BusyConversation[] | undefined;
        // An older background service has no such list; its reply lacks `busy` and the app quits as before.
        try { const reply = await client.getJson<{ busy?: BusyConversation[] }>("/api/v1/conversations?view=busy"); rows = Array.isArray(reply.busy) ? reply.busy : undefined; }
        catch { rows = undefined; }
        // Nothing running, or the local service cannot say: the app quits as before.
        if (disposed || !rows?.length) { await invoke("desktop_quit_answer", { ask: payload, quit: true }).catch(() => {}); return; }
        if (!await invoke<boolean>("desktop_quit_hold", { ask: payload }).catch(() => false)) return;
        setBusy(rows); setError(undefined); setAsk(payload);
      });
      if (disposed) release(); else unlisten = release;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [client]);
  const answer = async (quit: boolean) => {
    if (ask === undefined) return;
    setWorking(true); setError(undefined);
    try {
      if (quit) {
        const result = await client.postJson<{ paused: number; failed: BusyConversation[] }>("/api/v1/conversations/pause-busy", {});
        if (result.failed.length) {
          setBusy(result.failed);
          setError("以下会话未能停止，可重试，或直接退出（它们会在后台继续执行）。");
          return;
        }
      }
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("desktop_quit_answer", { ask, quit });
      setAsk(undefined);
    } catch {
      setError(quit ? "未能停止会话，可重试，或直接退出（会话会在后台继续执行）。" : "取消未生效，请重试。");
    } finally { setWorking(false); }
  };
  const exitAnyway = async () => {
    if (ask === undefined) return;
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("desktop_quit_answer", { ask, quit: true }).catch(() => {});
    setAsk(undefined);
  };
  const prompt = conversationQuitPrompt(busy);
  return <Modal opened={ask !== undefined} onClose={() => { if (!working) void answer(false); }} title={prompt.title} size="var(--studio-dialog-confirm)" closeOnClickOutside={!working} closeOnEscape={!working} withCloseButton={!working}>
    <Stack>
      <Text size="sm">{prompt.description}</Text>
      {prompt.showList && <Stack gap={4}>{busy.slice(0, 8).map(row => <Text key={`${row.workspaceId}:${row.id}`} size="sm" fw={500} truncate>· {row.title || "未命名会话"}</Text>)}
        {busy.length > 8 && <Text size="xs" c="dimmed">另有 {busy.length - 8} 个会话</Text>}</Stack>}
      {error && <Alert color="red">{error}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" disabled={working} onClick={() => void answer(false)}>取消</Button>
        {error && <Button variant="default" disabled={working} onClick={() => void exitAnyway()}>直接退出</Button>}
        <Button color="red" loading={working} onClick={() => void answer(true)}>{error ? "重试停止并退出" : "停止会话并退出"}</Button>
      </Group>
    </Stack>
  </Modal>;
}
