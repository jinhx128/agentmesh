import { ActionIcon } from "@mantine/core";
import { SendMessageIcon } from "./WorkspaceIcons.js";

type MessageAction = "edit" | "pause" | "send";
const labels = { edit: "修改消息", pause: "暂停", send: "发送" };

export function MessageActionButton({ action, label = labels[action], primary = false, disabled, loading, onClick }: {
  action: MessageAction; label?: string; primary?: boolean; disabled?: boolean; loading?: boolean; onClick: () => void;
}) {
  const size = action === "edit" ? 13 : primary ? 19 : 17;
  return <ActionIcon type="button" size={action === "edit" ? 24 : primary ? 34 : 28} color={action === "edit" ? "gray" : undefined} radius="md" variant={primary ? "filled" : "subtle"}
    aria-label={label} title={label} disabled={disabled} loading={loading} onClick={onClick}>
    {action === "send" ? <SendMessageIcon size={size}/> :
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {action === "edit" ? <path d="m14.5 5.5 4 4M4 20l4.5-1L20 7.5a2.8 2.8 0 0 0-4-4L4.9 15.1 4 20Z"/> : <path d="M8.5 5.5v13m7-13v13" strokeWidth="3"/>}
      </svg>}
  </ActionIcon>;
}
