import { Loader } from "@mantine/core";
import { ElapsedTimer, timeOf } from "./elapsed.js";

/** since: when the request was sent; waiting in the queue counts as part of the wait. */
export function MessageProgress({ label, executionId, showLabel, since }: { label: string; executionId?: string; showLabel?: boolean; since?: string | null }) {
  const start = timeOf(since);
  return <div className="timeline-message-progress" data-execution-id={executionId} role="status" aria-label={label} title={label}>
    <Loader type="oval" size={16} color="var(--mantine-color-dimmed)" aria-hidden="true"/>
    {showLabel && <span>{label}</span>}
    {start !== undefined && <ElapsedTimer since={start}/>}
  </div>;
}
