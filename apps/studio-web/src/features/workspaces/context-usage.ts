import type { ConversationView } from "@agentmesh/sdk";

export type TurnUsage = { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextTokens?: number; contextWindow?: number; spentInputTokens?: number; spentOutputTokens?: number };
type TurnProfile = { toolId: string; model: string };
type TurnLike = { participantId: string; usage?: TurnUsage; state?: string; executionId?: string; profile?: TurnProfile };

/** Turns are part of the view the service returns; the SDK type leaves them out. */
export const conversationTurns = (conversation: ConversationView): TurnLike[] =>
  (conversation as ConversationView & { turns?: TurnLike[] }).turns ?? [];

export function latestUsage(conversation: ConversationView, participantId: string): TurnUsage | undefined {
  const turns = conversationTurns(conversation).filter(turn => turn.participantId === participantId);
  if (!turns.length) return undefined;
  let index = turns.length - 1;
  const last = turns[index];
  // While a turn runs without its own context reading, keep the last measured one; the finished turn replaces it.
  if ((last.state === "starting" || last.state === "running") && !validTokenCount(last.usage?.contextTokens)) {
    for (let i = index - 1; i >= 0; i--) {
      if (validTokenCount(turns[i].usage?.contextTokens)) { index = i; break; }
    }
  }
  const latestTurn = turns[index], latest = latestTurn?.usage;
  if (!latest || !latestTurn) return undefined;
  if (validTokenCount(latest.contextWindow) && latest.contextWindow > 0) return latest;
  // A live report does not know the window. Only an earlier turn frozen with the same tool/model can supply it.
  const profile = latestTurn.profile;
  const window = profile
    ? turns.slice(0, index).reverse().find(turn => {
      const count = turn.usage?.contextWindow;
      return validTokenCount(count) && count > 0 && turn.profile?.toolId === profile.toolId && turn.profile.model === profile.model;
    })?.usage?.contextWindow
    : undefined;
  return window ? { ...latest, contextWindow: window } : latest;
}

/** Every enabled member's latest context use, for a tooltip or a per-member list. */
export type MemberContextUsage = { participantId: string; name?: string; usage?: TurnUsage };

export function allContextUsages(conversation: ConversationView): MemberContextUsage[] {
  return conversation.participants.filter(member => member.enabled).map(member => ({
    participantId: member.id, name: member.name, usage: latestUsage(conversation, member.id),
  }));
}

/** The context use of the member(s) this message is addressed to, else the primary, else the largest. */
export function contextUsage(conversation: ConversationView, preferredIds: readonly string[] = []): MemberContextUsage | undefined {
  const all = allContextUsages(conversation);
  const measured = (entry: MemberContextUsage) => validTokenCount(entry.usage?.contextTokens) ? entry.usage.contextTokens : -1;
  const largest = (entries: typeof all) => entries.reduce<MemberContextUsage | undefined>((best, entry) => !best || measured(entry) > measured(best) ? entry : best, undefined);
  const preferred = all.filter(entry => preferredIds.includes(entry.participantId));
  return largest(preferred) ?? all.find(entry => entry.participantId === conversation.primaryParticipantId) ?? largest(all);
}

/** Who is using context right now, or who spoke last: the member the visible round belongs to. */
export function activeContextUsage(conversation: ConversationView, preferredIds: readonly string[] = [], focusId?: string): MemberContextUsage | undefined {
  const all = allContextUsages(conversation);
  const turns = [...conversationTurns(conversation)].reverse();
  const preferred = preferredIds.length ? all.filter(entry => preferredIds.includes(entry.participantId)) : all;
  // One member selected in the member picker is unambiguous: that is the current member.
  if (preferredIds.length === 1 && preferred.length === 1) return preferred[0];
  // The reply tab the person opened wins; then the running call, the newest finished turn,
  // and finally the largest use among the addressed members.
  const focused = focusId ? all.find(entry => entry.participantId === focusId) : undefined;
  if (focused) return focused;
  for (const state of ["running", "starting"] as const) {
    const turn = turns.find(item => item.state === state && preferred.some(entry => entry.participantId === item.participantId));
    const entry = turn && all.find(item => item.participantId === turn.participantId);
    if (entry) return entry;
  }
  const last = turns.find(item => preferred.some(entry => entry.participantId === item.participantId));
  const entry = last && all.find(item => item.participantId === last.participantId);
  return entry ?? contextUsage(conversation, preferredIds);
}

export const formatTokens = (value: number) => value < 1000 ? String(value) : value < 1_000_000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, "")}K` : `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
const validTokenCount = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Only an explicitly measured single-call prompt may produce a current-context percentage. */
export function contextUsageState(usage: TurnUsage | undefined): { percent?: number; unavailable: boolean; overWindow?: true } {
  const current = usage?.contextTokens;
  const window = usage?.contextWindow;
  if (!validTokenCount(current)) return { unavailable: true };
  if (!validTokenCount(window) || window === 0) return { unavailable: false };
  if (current > window) return { unavailable: true, overWindow: true };
  return { percent: Math.round(current / window * 100), unavailable: false };
}

/** Shows measured current context separately from aggregate spend and keeps missing provider data explicit. */
export function contextLabel(usage: TurnUsage | undefined): string {
  const current = usage?.contextTokens;
  const window = usage?.contextWindow;
  const hasWindow = validTokenCount(window) && window > 0;
  if (!validTokenCount(current)) return hasWindow ? `未上报 / ${formatTokens(window)}` : "未上报";
  if (!hasWindow) return `${formatTokens(current)} / 未上报`;
  const state = contextUsageState(usage);
  return `${formatTokens(current)} / ${formatTokens(window)} ${state.overWindow ? "超出窗口" : `${state.percent}%`}`;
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
