import { useEffect, useState } from "react";

/** Human duration matching run records: 19秒, 9分00秒, 1小时01分01秒. */
export function formatDurationMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "未记录";
  const totalSeconds = Math.floor(value / 1000);
  if (totalSeconds < 60) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}秒`;
  const seconds = totalSeconds % 60, totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}分${String(seconds).padStart(2, "0")}秒`;
  const minutes = totalMinutes % 60, hours = Math.floor(totalMinutes / 60);
  return `${hours}小时${String(minutes).padStart(2, "0")}分${String(seconds).padStart(2, "0")}秒`;
}

/** HH:MM:SS; hours keep counting past 99. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

export function timeOf(value?: string | null): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Ticks once a second while mounted. */
export function ElapsedTimer({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <time className="timeline-elapsed" aria-label={`已用时 ${formatElapsed(now - since)}`}>{formatElapsed(now - since)}</time>;
}
