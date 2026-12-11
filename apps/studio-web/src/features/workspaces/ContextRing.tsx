import { Tooltip } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import { formatTokens, type TurnUsage } from "./context-usage.js";

const tone = (percent?: number) => percent === undefined ? "var(--studio-n-5)" : percent >= 85 ? "var(--studio-danger-6)" : percent >= 60 ? "var(--studio-warn-6)" : "var(--studio-p-6)";
const percentOf = (usage: TurnUsage) => usage.contextWindow && usage.contextWindow > 0
  ? Math.min(100, Math.round(usage.inputTokens / usage.contextWindow * 100)) : undefined;

/** A small ring for the current member's context use; clicking it lists every member's numbers. */
export function ContextRing({ entries, currentId, label }: {
  entries: ReadonlyArray<{ participantId: string; name?: string; usage: TurnUsage }>;
  currentId?: string;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", escape); };
  }, [open]);
  const current = entries.find(entry => entry.participantId === currentId);
  const percent = current ? percentOf(current.usage) : undefined;
  const size = 13, stroke = 2, radius = (size - stroke) / 2, circumference = 2 * Math.PI * radius;
  const color = tone(percent);
  return <div className="composer-context-meter" ref={root}>
    <Tooltip label={<span style={{ whiteSpace: "nowrap" }}>{label}</span>} position="top" withArrow disabled={open}>
      <button type="button" className="composer-context-ring" aria-label={label} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--studio-n-3)" strokeWidth={stroke}/>
        {percent === undefined
          ? <circle cx={size / 2} cy={size / 2} r={1.6} fill={color}/>
          : <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
              strokeDasharray={`${circumference * percent / 100} ${circumference}`} transform={`rotate(-90 ${size / 2} ${size / 2})`}/>}
      </svg>
      </button>
    </Tooltip>
    {open && <div className="context-usage-panel" role="dialog" aria-label="上下文占用">
      <p className="context-usage-title">上下文占用</p>
      <ul>
        {entries.map(entry => {
          const used = percentOf(entry.usage);
          return <li key={entry.participantId} className={entry.participantId === currentId ? "is-current" : undefined}>
            <div className="context-usage-line">
              <span className="context-usage-name" title={entry.name}>{entry.name ?? "成员"}</span>
              <span className="context-usage-value" title={used === undefined ? "这个工具没有上报上下文窗口，只显示已用 token" : undefined}>
                {formatTokens(entry.usage.inputTokens)}{entry.usage.contextWindow ? ` / ${formatTokens(entry.usage.contextWindow)}（${used}%）` : ""}
              </span>
            </div>
            <span className={`context-usage-bar${used === undefined ? " is-unknown" : ""}`}>{used !== undefined && <i style={{ width: `${used}%`, background: tone(used) }}/>}</span>
          </li>;
        })}
      </ul>
      {!entries.length && <p className="context-usage-empty">还没有成员上报用量。</p>}
    </div>}
  </div>;
}
