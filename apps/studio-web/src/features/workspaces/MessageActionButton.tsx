import { ActionIcon } from "@mantine/core";
import { SendMessageIcon } from "./WorkspaceIcons.js";

type MessageAction = "edit" | "pause" | "send" | "copy" | "copied";
const labels = { copy: "复制消息", copied: "已复制", edit: "修改消息", pause: "暂停", send: "发送" };

export function MessageActionButton({ action, label = labels[action], primary = false, disabled, loading, onClick, size: requested }: {
  action: MessageAction; label?: string; primary?: boolean; disabled?: boolean; loading?: boolean; onClick: () => void; size?: number;
}) {
  const compact = action === "edit" || action === "copy" || action === "copied";
  const size = requested ?? (compact ? 24 : 28);
  const iconSize = requested ? Math.round(requested * 0.56) : compact ? 13 : action === "send" ? 16 : 15;
  return <ActionIcon type="button" className={primary ? "message-action-primary" : undefined} size={size} color={compact ? "gray" : undefined} radius={primary ? "xl" : "md"} variant={primary ? "filled" : "subtle"}
    aria-label={label} title={label} disabled={disabled} loading={loading} onClick={onClick}>
    {action === "send" ? <SendMessageIcon size={iconSize}/> :
      <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {action === "copy" && <><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></>}
        {action === "copied" && <path d="m4 12 5 5L20 6"/>}
        {action === "edit" && <path d="m14.5 5.5 4 4M4 20l4.5-1L20 7.5a2.8 2.8 0 0 0-4-4L4.9 15.1 4 20Z"/>}
        {action === "pause" && <path d="M8.5 5.5v13m7-13v13" strokeWidth="3"/>}
      </svg>}
  </ActionIcon>;
}
