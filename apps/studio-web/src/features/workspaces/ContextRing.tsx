import { Tooltip } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import { contextLabel, contextUsageState, type MemberContextUsage } from "./context-usage.js";

const tone = (percent?: number) => {
  return percent === undefined ? "var(--studio-n-5)" : percent >= 85 ? "var(--studio-danger-6)" : percent >= 60 ? "var(--studio-warn-6)" : "var(--studio-ok-7)";
};

/** A small ring for the current member's context use; clicking it lists every member's numbers. */
export function ContextRing({ entries, currentId, label }: {
  entries: ReadonlyArray<MemberContextUsage>;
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
  const currentState = current ? contextUsageState(current.usage) : undefined;
  const percent = currentState?.percent;
  const size = 13, stroke = 2, radius = (size - stroke) / 2, circumference = 2 * Math.PI * radius;
  const color = tone(percent);
  return <div className="composer-context-meter" ref={root}>
    <Tooltip label={<span style={{ whiteSpace: "nowrap" }}>{label}</span>} position="top" withArrow disabled={open}>
      <button type="button" className="composer-context-ring" aria-label={label} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--studio-n-3)" strokeWidth={stroke}/>
        {currentState?.overWindow
          ? <path d="M6.5 3.8v3.1m0 2v.2" fill="none" stroke="var(--studio-danger-7)" strokeWidth="1.5" strokeLinecap="round"/>
          : percent === undefined
          ? <circle cx={size / 2} cy={size / 2} r={1.6} fill={color}/>
          : <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round"
              strokeDasharray={`${circumference * percent / 100} ${circumference}`} transform={`rotate(-90 ${size / 2} ${size / 2})`}/>}
      </svg>
      </button>
    </Tooltip>
    {open && <div className="context-usage-panel" role="dialog" aria-label="上下文占用">
      <p className="context-usage-title">成员上下文</p>
      <ul>
        {entries.map(entry => {
          const { percent: used, overWindow, unavailable } = contextUsageState(entry.usage);
          const detail = unavailable && !overWindow
            ? "Provider 没有上报可靠的当前上下文占用；累计 token 不会用于计算百分比"
            : overWindow
              ? "当前值超过已报告的上下文窗口，请核对 provider 的统计"
              : used === undefined
                ? "这个工具没有上报上下文窗口，只显示当前上下文 token"
                : undefined;
          const label = contextLabel(entry.usage);
          const suffix = used === undefined ? undefined : `${used}%`;
          const text = suffix ? label.slice(0, -(suffix.length + 1)) : label;
          return <li key={entry.participantId} className={entry.participantId === currentId ? "is-current" : undefined} data-over-window={overWindow}>
            <div className="context-usage-line">
              <span className="context-usage-name" title={entry.name}>{entry.name ?? "成员"}</span>
              <span className="context-usage-value" title={detail}>{text}{suffix && <span className="context-usage-percent">{suffix}</span>}</span>
            </div>
            {!overWindow && <span className={`context-usage-bar${used === undefined ? " is-unknown" : ""}`}>{used !== undefined && <i style={{ width: `${used}%`, background: tone(used) }}/>}</span>}
          </li>;
        })}
      </ul>
      {!entries.length && <p className="context-usage-empty">还没有成员上报用量。</p>}
    </div>}
  </div>;
}
