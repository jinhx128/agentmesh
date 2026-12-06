export type NativeUsage = { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextWindow?: number };

/** ACP reports a call's tokens but not the model's window; OpenCode's configured limit fills that in. */
export function withContextWindow(usage: NativeUsage, model: string, windows?: Record<string, number>): NativeUsage {
  if (usage.contextWindow || !windows) return usage;
  const window = windows[model];
  return Number.isSafeInteger(window) && window > 0 ? { ...usage, contextWindow: window } : usage;
}
