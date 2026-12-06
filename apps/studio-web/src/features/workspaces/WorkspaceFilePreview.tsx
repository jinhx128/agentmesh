import { Alert, Button, Group, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import { ImageZoom } from "./ImageZoom.js";

export interface WorkspaceFilePreviewData {
  path: string;
  size: number;
  hash: string;
  version: string;
  mimeType: string;
  text: string | null;
  data?: string;
  reason?: string;
  truncated: boolean;
  binary: boolean;
}

export interface WorkspaceFilePreviewTab {
  key: string;
  title: string;
  preview: WorkspaceFilePreviewData;
  reference?: () => Promise<void>;
  openExternal?: () => Promise<void>;
}

export function WorkspaceFilePreview({ tabs, activeKey, onActivate, onClose, onCollapse }: {
  tabs: WorkspaceFilePreviewTab[];
  activeKey?: string;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onCollapse: () => void;
}) {
  const active = tabs.find(tab => tab.key === activeKey) ?? tabs[0];
  const [busy, setBusy] = useState<"reference" | "external">(), [referenced, setReferenced] = useState(false), [error, setError] = useState<string>();
  useEffect(() => { setError(undefined); setReferenced(false); }, [active?.key]);
  if (!active)
    return null;
  const run = async (kind: "reference" | "external") => {
    const action = kind === "reference" ? active.reference : active.openExternal;
    if (!action)
      return;
    setBusy(kind); setError(undefined);
    try {
      await action();
      if (kind === "reference")
        setReferenced(true);
    }
    catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    finally {
      setBusy(undefined);
    }
  };
  return <section className="workspace-file-preview" aria-label="文件预览">
    <header className="workspace-file-preview-header">
      <div className="workspace-file-tabs" role="tablist" aria-label="已打开文件">
        {tabs.map(tab => <div key={tab.key} className={`workspace-file-tab ${tab.key === active.key ? "is-active" : ""}`}>
          <button role="tab" aria-selected={tab.key === active.key} title={tab.preview.path} onClick={() => onActivate(tab.key)}>{tab.title}</button>
          <button className="workspace-file-tab-close" aria-label={`关闭 ${tab.title}`} title="关闭标签" onClick={() => onClose(tab.key)}>×</button>
        </div>)}
      </div>
      <Button size="compact-xs" variant="subtle" aria-label="收起文件预览" title="收起文件预览" onClick={onCollapse}>收起</Button>
    </header>
    <div className="workspace-file-preview-meta"><Text size="xs" truncate title={active.preview.path}>{active.preview.path}</Text><Text size="xs">{active.preview.size.toLocaleString()} 字节{active.preview.truncated ? " · 已截断" : ""}</Text></div>
    <div className="workspace-file-preview-body">
      {active.preview.data ? <ImageZoom src={`data:${active.preview.mimeType};base64,${active.preview.data}`} alt={active.preview.path} buttonClassName="workspace-file-image-zoom" className="workspace-file-image-zoom-img"/> : active.preview.text !== null ? <pre tabIndex={0}>{active.preview.text}</pre> : <Text size="sm" c="dimmed">{active.preview.reason ?? '暂不支持预览此文件格式。'}</Text>}
    </div>
    {error && <Alert color="red">{error}</Alert>}
    <Group className="workspace-file-preview-actions" gap="xs"><Button size="xs" variant="light" loading={busy === "reference"} disabled={!active.reference || !!busy || referenced} onClick={() => void run("reference")}>{referenced ? "已引用" : "引用到消息"}</Button><Button size="xs" variant="subtle" loading={busy === "external"} disabled={!active.openExternal || !!busy} onClick={() => void run("external")}>外部打开</Button></Group>
  </section>;
}
