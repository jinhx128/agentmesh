import { Button, Group, Text } from "@mantine/core";
import type { RoomSourceRef } from "@agentmesh/core";

export type RoomFocus = RoomSourceRef | { kind: "turn" | "task" | "member" | "material_version" | "context_version"; id: string };
export type RoomNavigate = (target: RoomFocus) => void;
export function SourceLinks({ sources, onOpen }: { sources: RoomSourceRef[]; onOpen: RoomNavigate }) {
  return <Group gap={5} aria-label="来源引用">{sources.length ? sources.map((source, i) => {
    const label = { context_entry: "资料版本", material: "已读取来源", artifact: "成果版本", decision: "已采纳决定", message: "原始消息", trace: "工具记录", self_reported: "成员自报" }[source.kind];
    return source.kind === "self_reported" || source.kind === "trace" ? <Text key={i} size="xs" c="orange">{label}（未完整捕获）：{source.kind === "self_reported" ? source.locator : source.traceId}</Text> : <Button key={i} variant="subtle" size="compact-xs" onClick={() => onOpen(source)}>{label} {i + 1}</Button>;
  }) : <Text size="xs" c="dimmed">未附来源引用</Text>}</Group>;
}
