import type { ReactNode } from "react";
import type { TimelineMessage } from "./reply-rounds.js";

/**
 * Where a member's reply will appear: the same avatar and name as the reply, with what the member is
 * doing right now (children: the log toggle and progress) in place of the reply text.
 */
export function PendingReply({ name, role, primary, meta, children }: { name: string; role?: string; primary?: boolean; meta?: ReactNode; children?: ReactNode }) {
  return <div className="timeline-message is-agent is-pending" aria-label={`${name} 的回复`}>
    <span className={`timeline-avatar${primary ? " is-primary" : ""}`} aria-hidden="true">{name.slice(0, 1)}</span>
    <div className="timeline-message-header"><strong title={name}>{name}</strong>{role && <span className="timeline-message-role">{role}</span>}{meta && <span className="timeline-message-header-meta">{meta}</span>}</div>
    <div className="timeline-message-content">{children}</div>
  </div>;
}

/** Members a request is waiting on before any of them has replied: the coordinator alone, or each recipient. */
export function pendingMembers(message: TimelineMessage): string[] {
  if (message.routing?.mode === "coordinated") return [message.routing.coordinatorParticipantId];
  return message.effectiveParticipantIds ?? message.addressedParticipantIds;
}

/** What one member is doing for a request that has no reply round yet. */
export function pendingPhase(message: TimelineMessage, participantId: string, turns: ReadonlyArray<{ id: string; waitingFor?: string }> = []): string {
  const action = message.routing?.mode === "coordinated" && message.routing.coordinatorParticipantId === participantId ? "协调" : "处理";
  const delivery = message.deliveries?.find(d => d.participantId === participantId);
  // Waiting for another writer in the same workspace: say who, instead of a silent "准备".
  const waitingFor = delivery && turns.find(turn => turn.id === delivery.turnId)?.waitingFor;
  if (waitingFor && delivery?.state === "starting") return `排队中：${waitingFor}`;
  if (delivery?.state === "starting") return `准备${action}`;
  if (delivery?.state === "running") return `${action}中`;
  return "排队中";
}
