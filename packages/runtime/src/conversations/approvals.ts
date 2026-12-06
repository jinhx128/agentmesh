/**
 * Pending confirmations of running member calls. The runner waits here; the conversation API delivers
 * the person's answer. Both live in the runtime process, so a decision reaches the exact call that
 * asked, and a call that already ended has no waiter left to resume.
 */
export interface ApprovalDecision { allow: boolean; scope: "once" | "request"; message?: string; reason?: "answered" | "expired" | "cancelled" }

const waiting = new Map<string, (decision: ApprovalDecision) => void>();

/** Waits for the person's decision; refuses after `expireMs`, or when the call is cancelled. */
export function awaitApproval(id: string, expireMs: number, signal?: AbortSignal): Promise<ApprovalDecision> {
  return new Promise(resolve => {
    const finish = (decision: ApprovalDecision) => { if (waiting.get(id) !== finish) return; waiting.delete(id); clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(decision); };
    const timer = setTimeout(() => finish({ allow: false, scope: "once", reason: "expired" }), expireMs);
    const abort = () => finish({ allow: false, scope: "once", reason: "cancelled" });
    waiting.set(id, finish);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Waits for the person's answer to a question; expiry and cancellation answer it themselves. */
const asking = new Map<string, (answer: { action: "submit" | "skip" | "expire" | "cancel"; answers: Record<string, string[]> }) => void>();
export type QuestionDecision = { action: "submit" | "skip" | "expire" | "cancel"; answers: Record<string, string[]> };
export function awaitQuestion(id: string, expireMs: number, signal?: AbortSignal): Promise<QuestionDecision> {
  return new Promise(resolve => {
    const finish = (answer: QuestionDecision) => { if (asking.get(id) !== finish) return; asking.delete(id); clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(answer); };
    const timer = setTimeout(() => finish({ action: "expire", answers: {} }), expireMs);
    const abort = () => finish({ action: "cancel", answers: {} });
    asking.set(id, finish);
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  });
}
export const questionWaiting = (id: string) => asking.has(id);
/** Delivers an answer; false when the call that asked has already ended. */
export function deliverQuestion(id: string, answer: QuestionDecision): boolean {
  const finish = asking.get(id); if (!finish) return false; finish(answer); return true;
}

/** Delivers a decision; false when no running call is waiting for this confirmation. */
export function deliverApproval(id: string, decision: ApprovalDecision): boolean {
  const finish = waiting.get(id);
  if (!finish) return false;
  finish(decision); return true;
}

export const approvalWaiting = (id: string) => waiting.has(id);

/** How long a confirmation waits before it is refused. */
export const APPROVAL_EXPIRE_MS = 30 * 60 * 1000;

/** How long a question waits before the member is told nobody answered; longer, since answering takes thought. */
export const QUESTION_EXPIRE_MS = 2 * 60 * 60 * 1000;
