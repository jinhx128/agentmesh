import { Loader } from "@mantine/core";
import { useEffect, useState } from "react";
import { ElapsedTimer, timeOf } from "./elapsed.js";

/** since: when the request was sent; waiting in the queue counts as part of the wait. */
export function MessageProgress({ label, executionId, showLabel, since, lastActivity }: {
  label: string; executionId?: string; showLabel?: boolean; since?: string | null; lastActivity?: string | null;
}) {
  const start = timeOf(since), last = timeOf(lastActivity);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (last === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, [last]);
  const quietMinutes = last === undefined ? 0 : Math.floor((now - last) / 60_000);
  return <div className="timeline-message-progress" data-execution-id={executionId} role="status" aria-label={label} title={label}>
    <Loader type="oval" size={16} color="var(--mantine-color-dimmed)" aria-hidden="true"/>
    {showLabel && <span>{label}</span>}
    {quietMinutes >= 3 && <span className="timeline-message-quiet">已 {quietMinutes} 分钟无输出</span>}
    {start !== undefined && <ElapsedTimer since={start}/>}
  </div>;
}
