import { AsyncLocalStorage } from "node:async_hooks";

interface InvocationScope {
  signal?: AbortSignal;
  beforeInvocation?: () => Promise<void>;
  admissionRejected?: boolean;
}

// In-memory only: signals and callbacks never cross provider argv, prompts or packets.
const invocationScope = new AsyncLocalStorage<InvocationScope>();

export function invocationSignal(signal?: AbortSignal): AbortSignal | undefined {
  const inherited = invocationScope.getStore()?.signal;
  return signal && inherited && signal !== inherited ? AbortSignal.any([signal, inherited]) : signal ?? inherited;
}

export function invocationInterrupted(): boolean {
  const scope = invocationScope.getStore();
  return Boolean(scope?.signal?.aborted || scope?.admissionRejected);
}

export function assertInvocationActive(signal = invocationSignal()): void {
  if (signal?.aborted) {
    // Abort reasons can contain caller secrets. Never expose or persist them.
    throw Object.assign(new Error("agent invocation cancelled"), { name: "AbortError" });
  }
  if (invocationScope.getStore()?.admissionRejected) {
    throw new Error("agent invocation admission rejected");
  }
}

export async function admitInvocation(): Promise<void> {
  assertInvocationActive();
  const scope = invocationScope.getStore();
  try {
    await scope?.beforeInvocation?.();
  } catch {
    // A budget/scope rejection terminates this dispatch, including all fallbacks.
    if (scope) scope.admissionRejected = true;
    assertInvocationActive();
    throw new Error("agent invocation admission rejected");
  }
  assertInvocationActive();
}

export function withInvocationScope<T>(options: Pick<InvocationScope, "signal" | "beforeInvocation">, action: () => T): T {
  const signal = invocationSignal(options.signal);
  assertInvocationActive(signal);
  return invocationScope.run({ signal, beforeInvocation: options.beforeInvocation ?? invocationScope.getStore()?.beforeInvocation }, action);
}
