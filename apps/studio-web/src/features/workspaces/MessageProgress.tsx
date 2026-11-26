import { Loader } from "@mantine/core";

export function MessageProgress({ label, executionId }: { label: string; executionId?: string }) {
  return <div className="timeline-message-progress" data-execution-id={executionId} role="status" aria-label={label} title={label}>
    <Loader type="oval" size={16} color="var(--mantine-color-dimmed)" aria-hidden="true"/>
  </div>;
}
