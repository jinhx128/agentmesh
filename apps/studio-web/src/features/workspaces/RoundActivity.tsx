import { useId, type ReactNode } from "react";
import { ChevronIcon } from "./WorkspaceIcons.js";
import type { RoundActivityEntry } from "./round-activity.js";

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

export function RoundActivity({ open, onToggle, records, member, children, toggle = true }: {
  open: boolean; onToggle: () => void; records: () => RoundActivityEntry[]; member: (id: string) => string; children?: ReactNode;
  /** false: only the status (e.g. progress); the log itself is shown with its round. */
  toggle?: boolean;
}) {
  const id = useId();
  if (!toggle) return <div className="round-activity"><div className="round-activity-heading">{children}</div></div>;
  return <div className="round-activity">
    <div className="round-activity-heading"><button type="button" className="round-activity-toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
      详细记录<ChevronIcon size={13} open={open}/>
    </button>{children}</div>
    <div id={id} hidden={!open}>{open && <ol className="round-activity-list" aria-label="本轮运行记录">{records().map(entry => <li key={entry.id}>
      {entry.at ? <time dateTime={entry.at} title={new Date(entry.at).toLocaleString("zh-CN")}>{clock.format(new Date(entry.at))}</time> : <span className="round-activity-no-time" title="未记录时间">—</span>}
      <span>{entry.participantId && <strong>{member(entry.participantId)} </strong>}{entry.action}{entry.assignment && <span className="round-activity-assignment">{entry.assignment}</span>}</span>
    </li>)}</ol>}</div>
  </div>;
}
