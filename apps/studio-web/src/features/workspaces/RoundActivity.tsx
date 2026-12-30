import { useId, type ReactNode } from "react";
import { ChevronIcon } from "./WorkspaceIcons.js";
import type { ConversationToolCall } from "@agentmesh/sdk";
import type { RoundActivityEntry, RoundActivityTool } from "./round-activity.js";

const toolKinds: Record<ConversationToolCall["kind"], string> = { command: "命令", edit: "修改", read: "读取", search: "搜索", web: "联网", other: "工具" };
const toolStates: Partial<Record<NonNullable<ConversationToolCall["status"]>, string>> = { failed: "失败", denied: "被拒绝" };
const TOOLS_SHOWN = 12;

/** The tools a member used in one call; long runs show the first few and a count. */
function ToolCalls({ tools }: { tools: RoundActivityTool[] }) {
  const shown = tools.slice(0, TOOLS_SHOWN);
  return <ul className="round-activity-tools" aria-label="使用的工具">{shown.map((tool, index) => <li key={index} data-status={tool.status}>
    <span className="round-activity-tool-kind">{toolKinds[tool.kind]}</span><code title={tool.detail ? `${tool.title}\n${tool.detail}` : tool.title}>{tool.title}</code>
    {tool.status && toolStates[tool.status] && <span className="round-activity-tool-state">{toolStates[tool.status]}</span>}
  </li>)}{tools.length > shown.length && <li className="round-activity-tools-more">还有 {tools.length - shown.length} 项</li>}</ul>;
}

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function RoundActivity({ open, onToggle, records, member, children, toggle = true }: {
  open: boolean; onToggle: () => void; records: () => RoundActivityEntry[]; member: (id: string) => string; children?: ReactNode;
  /** false: only the status (e.g. progress); the log itself is shown with its round. */
  toggle?: boolean;
}) {
  const id = useId();
  if (!toggle) return <div className="round-activity"><div className="round-activity-heading">{children}</div></div>;
  return <div className="round-activity">
    <div className="round-activity-heading"><button type="button" className="text-action round-activity-toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
      详细记录<ChevronIcon size={13} open={open}/>
    </button>{children}</div>
    <div id={id} hidden={!open}>{open && <RoundActivityList records={records} member={member}/>}</div>
  </div>;
}

/** The round's step log: who did what, when, and how long it waited or ran. */
export function RoundActivityList({ records, member }: { records: () => RoundActivityEntry[]; member: (id: string) => string }) {
  return <ol className="round-activity-list" aria-label="本轮运行记录">{records().map(entry => <li key={entry.id}>
    {entry.at ? <time dateTime={entry.at} title={new Date(entry.at).toLocaleString("zh-CN")}>{clock.format(new Date(entry.at))}</time> : <span className="round-activity-no-time" title="未记录时间">—</span>}
    <span>{entry.participantId && <strong>{member(entry.participantId)} </strong>}{entry.action}{entry.timing && <span className="round-activity-timing"> · {entry.timing}</span>}{entry.assignment && <span className="round-activity-assignment">{entry.assignment}</span>}{entry.tools && <ToolCalls tools={entry.tools}/>}</span>
  </li>)}</ol>;
}

/** What a finished request shares with its status line instead of a second toggle. */
export interface RoundLog { open: boolean; onToggle: () => void; records: () => RoundActivityEntry[]; member: (id: string) => string }
