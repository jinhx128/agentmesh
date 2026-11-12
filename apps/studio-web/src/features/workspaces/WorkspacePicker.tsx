import { Button, Group, Loader, Menu, Modal, Stack, Text, TextInput } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { WorkspaceMeta } from "./model.js";
import { ChevronIcon, FolderIcon } from "./WorkspaceIcons.js";

export function WorkspacePicker({ workspaces, workspaceId, busy, onWorkspace, onOpenWorkspace, onError }: {
  workspaces: WorkspaceMeta[];
  workspaceId?: string;
  busy: boolean;
  onWorkspace: (id: string) => void;
  onOpenWorkspace: (path: string) => Promise<WorkspaceMeta>;
  onError: (error?: string) => void;
}) {
  const [picking, setPicking] = useState(false), [manual, setManual] = useState(false), [path, setPath] = useState("");
  const [error, setError] = useState<string>();
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const selected = workspaces.find(workspace => workspace.id === workspaceId);
  const open = async (choose: () => Promise<string | null>) => {
    const generation = ++request.current;
    setPicking(true); setError(undefined); onError(undefined);
    try {
      const directory = await choose();
      if (!directory || generation !== request.current) return;
      const workspace = await onOpenWorkspace(directory);
      if (generation !== request.current) return;
      onWorkspace(workspace.id);
      setManual(false); setPath("");
    } catch (failure) {
      if (generation === request.current) {
        const message = `打开工作空间失败：${failure instanceof Error ? failure.message : String(failure)}`;
        setError(message); onError(message);
      }
    } finally {
      if (generation === request.current) setPicking(false);
    }
  };
  const browse = () => {
    if (!("__TAURI_INTERNALS__" in window)) { setManual(true); return; }
    void open(async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<string | null>("desktop_choose_workspace_directory");
    });
  };
  return <>
    <Menu position="top-start" width="min(260px, calc(100vw - 32px))" shadow="md" offset={8}>
      <Menu.Target><button type="button" className="workspace-picker-trigger" aria-label="工作空间" title={selected?.path ?? "选择工作空间"} disabled={busy || picking}>
        {picking ? <Loader size={15}/> : <FolderIcon size={17}/>}<span>{picking ? "正在打开…" : selected?.label ?? "选择工作空间"}</span><ChevronIcon size={15} open/>
      </button></Menu.Target>
      <Menu.Dropdown className="workspace-picker-menu">
        <Menu.Label>工作空间</Menu.Label>
        <div className="workspace-picker-options">{workspaces.filter(workspace => workspace.enabled !== false).map(workspace => <Menu.Item key={workspace.id} leftSection={<FolderIcon size={17}/>} rightSection={workspace.id === workspaceId ? "✓" : undefined} title={workspace.path} onClick={() => { onError(undefined); onWorkspace(workspace.id); }}>
          <Text size="sm" truncate>{workspace.label}</Text><Text size="xs" c="dimmed" truncate>{workspace.path}</Text>
        </Menu.Item>)}</div>
        {!!workspaces.length && <Menu.Divider/>}
        <Menu.Item leftSection={<FolderIcon size={17} open/>} onClick={browse}>选择电脑上的文件夹…</Menu.Item>
      </Menu.Dropdown>
    </Menu>
    <Modal centered opened={manual} onClose={() => { if (!picking) { request.current++; setManual(false); } }} title="打开工作空间" size="var(--studio-dialog-form)" closeOnClickOutside={!picking} closeOnEscape={!picking} withCloseButton={!picking}>
      <Stack><Text size="sm" c="dimmed">浏览器中请输入本机目录的完整路径。桌面客户端可直接选择文件夹。</Text><TextInput label="本地目录路径" placeholder="/Users/…/project" value={path} disabled={picking} onChange={event => setPath(event.currentTarget.value)}/>
        {error && <Text size="sm" c="red" role="alert">{error}</Text>}
        <Group justify="flex-end"><Button variant="default" disabled={picking} onClick={() => setManual(false)}>取消</Button><Button disabled={!path.trim() || busy} loading={picking} onClick={() => void open(async () => path.trim())}>打开</Button></Group></Stack>
    </Modal>
  </>;
}
