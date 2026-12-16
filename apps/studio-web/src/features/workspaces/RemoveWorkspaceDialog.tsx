import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";

export interface WorkspaceRemovalTarget { id: string; label: string; path: string }

export function RemoveWorkspaceDialog({ client, target, onClose, onRemoved }: {
  client: StudioApiClient;
  target: WorkspaceRemovalTarget;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string>();

  const handleRemove = async () => {
    setSubmitting(true);
    setFailure(undefined);
    try {
      // This call reports HTTP failures in its result instead of throwing.
      const result = await client.deleteJsonWithStatus<{ removed?: boolean; code?: string }>(`/api/v1/workspaces/${encodeURIComponent(target.id)}`);
      if (result.ok && result.payload?.removed) { onRemoved(); onClose(); return; }
      setFailure(removalFailure(result.status, result.payload?.code));
    } catch (error) {
      setFailure(removalFailure(error instanceof StudioApiError ? error.status : undefined, error instanceof Error ? error.message : undefined));
    }
    setSubmitting(false);
  };

  return <Modal opened onClose={onClose} title={`移除 ${target.label}`} size="md" closeOnClickOutside={!submitting}>
    <Stack gap="md">
      <Text size="sm">
        这会把 <strong>{target.label}</strong> 从侧栏移除。工作区目录本身和它的会话记录都会留在磁盘上，不会删除任何文件。
      </Text>
      {failure && <Alert color="red" title="移除失败">{failure}</Alert>}
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose} disabled={submitting}>取消</Button>
        <Button color="red" onClick={handleRemove} loading={submitting}>移除项目</Button>
      </Group>
    </Stack>
  </Modal>;
}

export function removalFailure(status?: number, code?: string): string {
  if (code === "WORKSPACE_HAS_CONVERSATIONS") return "这个工作区里还有会话，不能移除。请先删除它的会话。";
  if (status === 404 || code === "WORKSPACE_NOT_FOUND") return "工作区已经不在了，侧栏稍后会自动刷新。";
  return "没有移除成功，请检查连接后重试。";
}
