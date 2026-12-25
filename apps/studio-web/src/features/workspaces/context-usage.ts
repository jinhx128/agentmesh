import type { ConversationView } from "@agentmesh/sdk";

export type TurnUsage = { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextTokens?: number; contextWindow?: number; spentInputTokens?: number; spentOutputTokens?: number };
type TurnProfile = { toolId: string; model: string };
type TurnLike = { participantId: string; usage?: TurnUsage; state?: string; executionId?: string; profile?: TurnProfile };

/** Turns are part of the view the service returns; the SDK type leaves them out. */
export const conversationTurns = (conversation: ConversationView): TurnLike[] =>
  (conversation as ConversationView & { turns?: TurnLike[] }).turns ?? [];

export function latestUsage(conversation: ConversationView, participantId: string): TurnUsage | undefined {
  const turns = conversationTurns(conversation).filter(turn => turn.participantId === participantId && turn.usage);
  const latestTurn = turns.at(-1);
  const latest = latestTurn?.usage;
  if (!latest || !latestTurn) return undefined;
  if (latest.contextWindow) return latest;
  // A live report does not know the window. Only an earlier turn frozen with the same tool/model can supply it.
  const profile = latestTurn.profile;
  const window = profile
    ? [...turns.slice(0, -1)].reverse().find(turn => turn.usage?.contextWindow && turn.profile?.toolId === profile.toolId && turn.profile.model === profile.model)?.usage?.contextWindow
    : undefined;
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
  const largest = (entries: typeof all) => entries.reduce<typeof all[number] | undefined>((best, entry) => !best || (entry.usage.contextTokens ?? entry.usage.inputTokens) > (best.usage.contextTokens ?? best.usage.inputTokens) ? entry : best, undefined);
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

/** Only an explicitly measured single-call prompt may produce a current-context percentage. */
export function contextUsageState(usage: TurnUsage): { percent?: number; unavailable: boolean } {
  const current = usage.contextTokens;
  const window = usage.contextWindow;
  if (current === undefined) return { unavailable: true };
  if (!window || window <= 0) return { unavailable: false };
  if (current > window) return { unavailable: true };
  return { percent: Math.min(100, Math.round(current / window * 100)), unavailable: false };
}

/** "36.5K / 1M（4%）"; missing or impossible current context is shown as unreported, never replaced by aggregate input. */
export function contextLabel(usage: TurnUsage): string {
  const current = usage.contextTokens;
  const window = usage.contextWindow;
  if (current === undefined) return window && window > 0 ? `— / ${formatTokens(window)}（未上报）` : "—（未上报）";
  if (!window || window <= 0) return formatTokens(current);
  const state = contextUsageState(usage);
  return state.unavailable
    ? `— / ${formatTokens(window)}（未上报）`
    : `${formatTokens(current)} / ${formatTokens(window)}（${state.percent}%）`;
}

/** What a set of turns consumed. `missing` counts finished turns whose spend is unknown or only half known (input without output),
 * so a total built from old turns or from tools that do not report is shown as partial, not as a full figure. */
export type SpendTotal = { input: number; output: number; reported: number; missing: number };

export function spendTotal(turns: readonly TurnLike[]): SpendTotal {
  const total: SpendTotal = { input: 0, output: 0, reported: 0, missing: 0 };
  for (const turn of turns) {
    if (!turn.state || turn.state === "starting" || turn.state === "running") continue;
    const spent = turn.usage;
    // A turn is complete only when both figures are known; a known input with an unknown output still counts, flagged as partial.
    if (spent?.spentInputTokens === undefined || spent.spentOutputTokens === undefined) total.missing++;
    if (spent?.spentInputTokens === undefined) continue;
    total.reported++; total.input += spent.spentInputTokens; total.output += spent.spentOutputTokens ?? 0;
  }
  return total;
}

/** One member's consumption across the conversation, or one request's when `executionId` is given. */
export function memberSpend(conversation: ConversationView, participantId: string, executionId?: string): SpendTotal {
  return spendTotal(conversationTurns(conversation).filter(turn => turn.participantId === participantId && (!executionId || turn.executionId === executionId)));
}

/** "累计 1.2M 输入 / 3.4K 输出", with "（部分统计）" when some finished turns did not report; nothing when none did. */
export function spendLabel(total: SpendTotal): string | undefined {
  if (!total.reported) return undefined;
  return `累计 ${formatTokens(total.input)} 输入 / ${formatTokens(total.output)} 输出${total.missing ? "（部分统计）" : ""}`;
}
