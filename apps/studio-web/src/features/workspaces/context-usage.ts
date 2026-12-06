import type { ConversationView } from "@agentmesh/sdk";

export type TurnUsage = { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextWindow?: number };
type TurnLike = { participantId: string; usage?: TurnUsage };

/** Turns are part of the view the service returns; the SDK type leaves them out. */
export const conversationTurns = (conversation: ConversationView): TurnLike[] =>
  (conversation as ConversationView & { turns?: TurnLike[] }).turns ?? [];

export function latestUsage(conversation: ConversationView, participantId: string): TurnUsage | undefined {
  const usages = conversationTurns(conversation).filter(turn => turn.participantId === participantId && turn.usage).map(turn => turn.usage!);
  const latest = usages.at(-1);
  if (!latest) return undefined;
  if (latest.contextWindow) return latest;
  // A live report does not know the window; the member's model has not changed, so keep the last one seen.
  const window = [...usages].reverse().find(usage => usage.contextWindow)?.contextWindow;
  return window ? { ...latest, contextWindow: window } : latest;
}

/** Every enabled member's latest context use, for a tooltip or a per-member list. */
export function allContextUsages(conversation: ConversationView): Array<{ participantId: string; name?: string; usage: TurnUsage }> {
  return conversation.participants.flatMap(member => {
    const usage = member.enabled ? latestUsage(conversation, member.id) : undefined;
    return usage ? [{ participantId: member.id, name: member.name, usage }] : [];
  });
}

/** The context use of the member(s) this message is addressed to, else the primary, else the largest. */
export function contextUsage(conversation: ConversationView, preferredIds: readonly string[] = []): { participantId: string; name?: string; usage: TurnUsage } | undefined {
  const all = allContextUsages(conversation);
  const name = (participantId: string) => conversation.participants.find(p => p.id === participantId)?.name;
  const largest = (entries: typeof all) => entries.reduce<typeof all[number] | undefined>((best, entry) => !best || entry.usage.inputTokens > best.usage.inputTokens ? entry : best, undefined);
  const preferred = all.filter(entry => preferredIds.includes(entry.participantId));
  const chosen = largest(preferred) ?? all.find(entry => entry.participantId === conversation.primaryParticipantId) ?? largest(all);
  return chosen ? { ...chosen, name: chosen.name ?? name(chosen.participantId) } : undefined;
}

type TurnSnapshot = { participantId: string; state?: string; usage?: TurnUsage };

/** Who is using context right now, or who spoke last: the member the visible round belongs to. */
export function activeContextUsage(conversation: ConversationView, preferredIds: readonly string[] = [], focusId?: string): { participantId: string; name?: string; usage: TurnUsage } | undefined {
  const all = allContextUsages(conversation);
  const turns = conversationTurns(conversation) as TurnSnapshot[];
  const name = (participantId: string) => conversation.participants.find(p => p.id === participantId)?.name;
  const preferred = preferredIds.length ? all.filter(entry => preferredIds.includes(entry.participantId)) : all;
  const described = (entry: typeof all[number]) => ({ ...entry, name: entry.name ?? name(entry.participantId) });
  // One member selected in the member picker is unambiguous: that is the current member.
  if (preferredIds.length === 1 && preferred.length === 1) return described(preferred[0]);
  // The reply tab the person opened wins; then the running call, the newest finished turn,
  // and finally the largest use among the addressed members.
  const focused = focusId ? all.find(entry => entry.participantId === focusId) : undefined;
  if (focused) return described(focused);
  for (const state of ["running", "starting"] as const) {
    const turn = [...turns].reverse().find(item => item.state === state && item.usage && preferred.some(entry => entry.participantId === item.participantId));
    const entry = turn && all.find(item => item.participantId === turn.participantId);
    if (entry) return described(entry);
  }
  const last = [...turns].reverse().find(item => item.usage && preferred.some(entry => entry.participantId === item.participantId));
  const entry = last && all.find(item => item.participantId === last.participantId);
  if (entry) return described(entry);
  return contextUsage(conversation, preferredIds);
}

export const formatTokens = (value: number) => value < 1000 ? String(value) : value < 1_000_000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, "")}K` : `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;

/** "36.5K / 1M（4%）" when the tool reports its window, else just the token count. */
export function contextLabel(usage: TurnUsage): string {
  const window = usage.contextWindow;
  return window && window > 0 ? `${formatTokens(usage.inputTokens)} / ${formatTokens(window)}（${Math.min(100, Math.round(usage.inputTokens / window * 100))}%）` : formatTokens(usage.inputTokens);
}
