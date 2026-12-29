/** What one provider call reported.
 * `inputTokens` is the provider-reported input and may aggregate several internal or turn-level model calls.
 * `contextTokens`, when present, is a provider measurement of one actual prompt and is the only value that may
 * be shown as current-context occupancy. `spentInputTokens` and `spentOutputTokens` are what the turn consumed.
 * A spend field that is absent is unknown, never zero. Cache reads and writes are part of input totals and never added again. */
export type NativeUsage = { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextTokens?: number; contextWindow?: number; spentInputTokens?: number; spentOutputTokens?: number };

/** ACP reports a call's tokens but not always the model's window; the agent's own `usage_update`
 * supplies it when sent, and OpenCode's configured limit fills it in otherwise. */
export function withContextWindow(usage: NativeUsage, model: string, windows?: Record<string, number>): NativeUsage {
  if (usage.contextWindow || !windows) return usage;
  const window = windows[model];
  return Number.isSafeInteger(window) && window > 0 ? { ...usage, contextWindow: window } : usage;
}

const record = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): number | undefined => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
};
const stripSpend = (usage: NativeUsage): NativeUsage => { const { spentInputTokens: _input, spentOutputTokens: _output, ...held } = usage; return held; };
/** The same usage with its spend dropped: the context is still known, what the call consumed is not. */
export const unknownSpend = stripSpend;

/* ---------------- Codex ---------------- */

type Totals = { input: number; output?: number };
/** One usage report to publish. `spendUnknown` says that the turn's spend can no longer be measured, which also withdraws whatever was published before. */
export type CodexUpdate = { usage: NativeUsage; spendUnknown: boolean };

const above = (a: Totals, b: Totals) => a.input > b.input || (a.output !== undefined && b.output !== undefined && a.output > b.output);
const below = (a: Totals, b: Totals) => a.input < b.input || (a.output !== undefined && b.output !== undefined && a.output < b.output);
/** The later of two snapshots of one thread's totals: the one that has counted more input. A snapshot that omits the output total
 * does not borrow one from the other, so a baseline that leaves it out leaves the turn's output spend unknown. At equal input the
 * two are one snapshot, and either may supply what the other omitted. */
const later = (a: Totals | undefined, b: Totals): Totals => {
  if (!a || b.input > a.input) return b;
  if (b.input < a.input) return a;
  const output = a.output !== undefined && b.output !== undefined ? Math.max(a.output, b.output) : a.output ?? b.output;
  return { input: a.input, ...(output !== undefined ? { output } : {}) };
};
/** The lowest figure each total has shown: every report of a turn sits at or above its baseline, so a baseline above this one was never a snapshot from before the turn. */
const lowest = (a: Totals | undefined, b: Totals): Totals => {
  const output = a?.output === undefined ? b.output : b.output === undefined ? a.output : Math.min(a.output, b.output);
  return { input: Math.min(a?.input ?? b.input, b.input), ...(output !== undefined ? { output } : {}) };
};
/** The highest figure each total has shown, for spotting a total that went backwards. A report that omits the output keeps the highest earlier one. */
const peaked = (a: Totals | undefined, b: Totals): Totals => ({ input: Math.max(a?.input ?? 0, b.input), ...(a?.output !== undefined || b.output !== undefined ? { output: Math.max(a?.output ?? 0, b.output ?? 0) } : {}) });

function codexReport(info: Record<string, unknown> | undefined): { held?: NativeUsage; seen?: Totals } {
  if (!info) return {};
  const last = record(info.last) ? info.last : record(info.last_token_usage) ? info.last_token_usage : undefined;
  const total = record(info.total) ? info.total : record(info.total_token_usage) ? info.total_token_usage : undefined;
  const input = finite(last?.input_tokens ?? last?.inputTokens), cached = finite(last?.cached_input_tokens ?? last?.cachedInputTokens);
  const output = finite(last?.output_tokens ?? last?.outputTokens), window = finite(info.model_context_window ?? info.modelContextWindow);
  const totalInput = finite(total?.input_tokens ?? total?.inputTokens), totalOutput = finite(total?.output_tokens ?? total?.outputTokens);
  return {
    held: input === undefined ? undefined : { inputTokens: input, ...(cached ? { cachedTokens: cached } : {}), ...(output !== undefined ? { outputTokens: output } : {}), ...(window ? { contextWindow: window } : {}) },
    seen: totalInput !== undefined ? { input: totalInput, ...(totalOutput !== undefined ? { output: totalOutput } : {}) } : undefined,
  };
}

/** Measures what one Codex turn consumed. Codex reports `last` (one model call) and `total` (the whole thread so far, which only
 * grows), so a turn's spend is how far `total` moved past the baseline: the total the thread stood at before the turn began.
 * Resuming a thread replays its previous snapshot before the turn starts, and that replay is the baseline.
 *
 * Reports arrive in whatever order Codex chooses, so each one is placed by what it names: one that names this turn counts,
 * one that names another turn is a snapshot from before it and feeds the baseline, and one that names a turn we cannot place
 * yet waits until the id is known. A report that names nothing waits with them, because an unnamed report and a named one of the
 * same turn must be counted in the order they arrived; one that came before the turn started is a snapshot from before it.
 *
 * The spend is never a guess: a total that falls (below the baseline or below what this turn already reported), a baseline that
 * never arrived, a baseline that contradicts what this turn already reported or that its latest report has not moved past, and two
 * different ids for one turn all make the spend unknown for the whole turn, and whatever was published before is withdrawn at once,
 * even if no further report comes. A report that merely leaves the thread totals out is a gap, not a verdict: the context goes out
 * without a spend, and the next report that carries the totals measures the whole turn again. */
export class CodexMeter {
  private baseline: Totals | undefined;
  /** The ids this turn has been called. More than one means the attribution is in doubt, and a report naming any of them may be this turn's. */
  private ids = new Set<string>();
  private started = false;
  /** Reports held back until the turn's id is known. An empty `turnId` is a report that named nothing; `early` says it came before the turn started, which makes it a snapshot from before the turn. */
  private waiting: { turnId: string; early: boolean; held?: NativeUsage; seen?: Totals }[] = [];
  /** The most each total showed in any snapshot from before this turn. Totals only grow, so a snapshot that is smaller in one total and larger in the other cannot be told apart from the baseline
   * by its input alone, and the turn's own reports must clear this bound whichever order the snapshots arrived in. */
  private bound: Totals | undefined;
  /** The highest and the lowest totals this turn has shown, to spot one that went backwards and a baseline that contradicts the turn, and the totals of its latest report. */
  private peak: Totals | undefined;
  private floor: Totals | undefined;
  private latest: Totals | undefined;
  /** The context this turn last held, which is also what a withdrawal carries. */
  private held: NativeUsage | undefined;
  private broken = false;
  private withdrawn = false;

  /** A new thread starts at zero; a resumed one has no baseline until Codex replays its previous snapshot. */
  constructor(fresh: boolean) { if (fresh) { this.baseline = { input: 0, output: 0 }; this.bound = { input: 0, output: 0 }; } }

  /** This turn's id, from the answer to `turn/start` or from `turn/started`. Two different ids put the attribution in doubt. */
  identify(id: string): CodexUpdate[] {
    if (!id || this.ids.has(id)) return [];
    const known = this.ids.size > 0;
    this.ids.add(id);
    if (known) return this.doubt();
    const waiting = this.waiting; this.waiting = [];
    // Whatever names another turn, or names nothing before the turn started, is a snapshot from before it, whichever order it came in; the rest is this turn's, in arrival order.
    const snapshot = (item: (typeof waiting)[number]) => item.turnId ? item.turnId !== id : item.early;
    return [...waiting.filter(snapshot).flatMap(item => this.before(item.seen)), ...waiting.filter(item => !snapshot(item)).flatMap(item => this.apply(item.held, item.seen))];
  }

  /** `turn/started`: a report that names nothing is this turn's from here on. A notification without an id leaves the named reports waiting for the answer to `turn/start`. */
  begin(id: string): CodexUpdate[] {
    const updates = this.identify(id);
    this.started = true;
    return updates;
  }

  report(turnId: string | undefined, info: Record<string, unknown> | undefined): CodexUpdate[] {
    const { held, seen } = codexReport(info);
    if (turnId && this.ids.size && !this.ids.has(turnId)) return this.before(seen);
    // Nothing can be placed until the turn's id is known: an unnamed report and one that names the turn must keep their order.
    if (!this.ids.size) { this.waiting.push({ turnId: turnId ?? "", early: !this.started, held, seen }); return []; }
    if (!turnId && !this.started) return this.before(seen);
    return this.apply(held, seen);
  }

  /** The spend can no longer be measured. */
  private doubt(): CodexUpdate[] {
    this.broken = true;
    return this.withdraw(false);
  }

  /** Publishes the turn's last context with its spend marked unknown. A report that brought its own context always goes out, so the context keeps moving; otherwise the withdrawal goes out once. */
  private withdraw(fresh: boolean): CodexUpdate[] {
    if (!this.held || (!fresh && this.withdrawn)) return [];
    this.withdrawn = true;
    return [{ usage: this.held, spendUnknown: true }];
  }

  /** What this turn consumed so far, from its latest report and the baseline. A report that left out the thread totals is a gap, not a measurement, so nothing is published from it. */
  private figure(): CodexUpdate[] {
    const { held, latest: seen, baseline } = this;
    if (!held || !seen || !baseline) return [];
    if (seen.input < baseline.input || seen.output !== undefined && baseline.output !== undefined && seen.output < baseline.output) return this.doubt();
    return [{ spendUnknown: false, usage: { ...held, spentInputTokens: seen.input - baseline.input,
      ...(seen.output !== undefined && baseline.output !== undefined ? { spentOutputTokens: seen.output - baseline.output } : {}) } }];
  }

  /** A snapshot taken before this turn. The thread's total only grows, so the baseline is the latest one seen, and `bound` keeps the most each total showed. If this turn
   * had already reported against an earlier baseline, its figure is worked out again from the later one. A snapshot the turn's own reports do not all clear, or one that
   * the turn's latest report has not moved past, was never a snapshot from before the turn, and nothing was measured. */
  private before(seen: Totals | undefined): CodexUpdate[] {
    if (!seen) return [];
    const next = later(this.baseline, seen), bound = peaked(this.bound, seen);
    const changed = !this.baseline || !this.bound || next.input !== this.baseline.input || next.output !== this.baseline.output || bound.input !== this.bound.input || bound.output !== this.bound.output;
    this.baseline = next; this.bound = bound;
    if (!changed || this.broken || !this.floor) return [];
    if (above(bound, this.floor)) return this.doubt();
    if (!this.latest) return [];
    return this.latest.input > next.input ? this.figure() : this.doubt();
  }

  private apply(held: NativeUsage | undefined, seen: Totals | undefined): CodexUpdate[] {
    if (held) this.held = held;
    if (!seen) {
      // A report without the thread totals measures nothing, and the figure published before it is already behind. Publish the context alone for now,
      // and let no baseline that arrives later make the gap look complete; the next report that carries the totals measures the whole turn again.
      if (!held) return [];
      if (this.broken) return this.withdraw(true);
      this.latest = undefined;
      return [{ usage: held, spendUnknown: false }];
    }
    // A total that has nothing to be measured from, or that fell below a snapshot from before the turn or below what this turn already reported, is not a measurement.
    const { baseline, bound } = this;
    if (!baseline || !bound || below(seen, bound) || (this.peak && below(seen, this.peak))) this.broken = true;
    // Every model call adds to the thread's input total. A total whose input has not moved past the baseline is the previous turn's snapshot again,
    // unless its output moved, which no model call can do alone: that report contradicts itself.
    else if (seen.input === baseline.input) {
      if (seen.output !== undefined && baseline.output !== undefined && seen.output !== baseline.output) this.broken = true;
      else return [];
    }
    if (this.broken) return this.withdraw(!!held);
    this.peak = peaked(this.peak, seen);
    this.floor = lowest(this.floor, seen);
    this.latest = seen;
    return this.figure();
  }
}

/* ---------------- Claude ---------------- */

/** One Claude API call. A streaming reply repeats the same usage on every content block, so calls are
 * keyed by message id. Cache reads and writes are part of the prompt, so they are never added again. */
export function claudeCallUsage(call: Record<string, any> | undefined): NativeUsage | undefined {
  if (!call || !Number.isSafeInteger(call.input_tokens)) return undefined;
  const cached = finite(call.cache_read_input_tokens) ?? 0, created = finite(call.cache_creation_input_tokens) ?? 0;
  const total = call.input_tokens + cached + created;
  if (total <= 0) return undefined;
  const output = finite(call.output_tokens);
  return { inputTokens: total, contextTokens: total, ...(cached ? { cachedTokens: cached } : {}), ...(output !== undefined ? { outputTokens: output } : {}) };
}

/** Keep the fullest report seen for one message id. */
export function noteClaudeCall(calls: Map<string, NativeUsage>, id: string, call: NativeUsage) {
  const before = calls.get(id);
  calls.set(id, !before ? call : { ...call, inputTokens: Math.max(before.inputTokens, call.inputTokens),
    ...(call.contextTokens !== undefined || before.contextTokens !== undefined ? { contextTokens: Math.max(before.contextTokens ?? 0, call.contextTokens ?? 0) } : {}),
    ...(call.outputTokens !== undefined || before.outputTokens !== undefined ? { outputTokens: Math.max(before.outputTokens ?? 0, call.outputTokens ?? 0) } : {}) });
}

/** What `result.usage` of one native Claude turn reported: the prompts of all its calls and, when it says so, its real output. */
export type ClaudeResult = { input: number; output?: number };
export function claudeResultUsage(usage: Record<string, any> | undefined): ClaudeResult | undefined {
  if (!usage || !Number.isSafeInteger(usage.input_tokens)) return undefined;
  const output = finite(usage.output_tokens);
  return { input: usage.input_tokens + (finite(usage.cache_read_input_tokens) ?? 0) + (finite(usage.cache_creation_input_tokens) ?? 0), ...(output !== undefined ? { output } : {}) };
}

/** What one native Claude turn held and consumed. The latest actual API call supplies the current context, so a lower
 * prompt after compaction replaces the earlier larger reading. The spend is every call's prompt added up. A streamed
 * message's own output is a partial snapshot, so the output spend comes from the turn's final `result.usage` and is
 * unknown without one. With no assistant message at all the result only measures spend, not a current prompt. */
export function claudeSpend(calls: Map<string, NativeUsage>, result?: ClaudeResult): NativeUsage | undefined {
  let latest: NativeUsage | undefined, input = 0, output = 0;
  for (const call of calls.values()) { input += call.inputTokens; output += call.outputTokens ?? 0; latest = call; }
  if (!latest && !result) return undefined;
  return { ...(latest ? stripSpend(latest) : { inputTokens: result!.input, ...(result!.output !== undefined ? { outputTokens: result!.output } : {}) }),
    spentInputTokens: Math.max(input, result?.input ?? 0), ...(result?.output !== undefined ? { spentOutputTokens: Math.max(output, result.output) } : {}) };
}

/** One native turn of a member's call. The empty-reply retry starts a second one inside the same call. */
export type ClaudeAttempt = { calls: Map<string, NativeUsage>; result?: ClaudeResult };

/** What the whole call consumed: every attempt was paid for, and each is measured by its own `result`. The input is the sum of
 * what is known; the output is known only when every attempt ended with its own result, or the sum would look complete while short. */
export function claudeTurnSpend(attempts: readonly ClaudeAttempt[]): NativeUsage | undefined {
  let latest: NativeUsage | undefined, context: NativeUsage | undefined, input = 0, output = 0, outputKnown = true, any = false;
  for (const attempt of attempts) {
    const spent = claudeSpend(attempt.calls, attempt.result);
    if (!spent) { outputKnown = false; continue; }
    any = true; input += spent.spentInputTokens ?? 0;
    if (spent.spentOutputTokens === undefined) outputKnown = false; else output += spent.spentOutputTokens;
    latest = spent;
    if (spent.contextTokens !== undefined) context = spent;
  }
  if (!any || !latest) return undefined;
  const held = { ...stripSpend(latest), ...(context?.contextTokens !== undefined ? { contextTokens: context.contextTokens } : {}) };
  return { ...held, spentInputTokens: input, ...(outputKnown ? { spentOutputTokens: output } : {}) };
}

/* ---------------- OpenCode and Antigravity (ACP) ---------------- */

/** OpenCode and Antigravity report one prompt's usage already summed over its model calls. That is useful spend,
 * but it cannot identify the current single-call prompt. Their `usage_update` notification does: `used` is the
 * total tokens (prompt plus reply) of the latest model step, and `size` the window the agent measured it against. */
export type AcpContext = { used?: number; size?: number };

/** One `session/update` `usage_update` notification: the last model step's token total and the context window. */
export function acpContextUsage(update: Record<string, unknown> | undefined): AcpContext | undefined {
  if (!update) return undefined;
  const used = finite(update.used), size = finite(update.size);
  const context: AcpContext = { ...(used && used > 0 ? { used } : {}), ...(size && size > 0 ? { size } : {}) };
  return context.used !== undefined || context.size !== undefined ? context : undefined;
}

export function acpUsage(reported: Record<string, unknown> | undefined, context?: AcpContext): NativeUsage | undefined {
  if (!reported) return undefined;
  const fresh = finite(reported.inputTokens ?? reported.input_tokens), total = finite(reported.totalTokens ?? reported.total_tokens);
  const held = fresh ?? total;
  if (held === undefined) return undefined;
  const read = finite(reported.cachedReadTokens ?? reported.cached_read_tokens ?? reported.cachedInputTokens);
  const written = finite(reported.cachedWriteTokens ?? reported.cached_write_tokens);
  const output = finite(reported.outputTokens ?? reported.output_tokens), window = finite(reported.contextWindow ?? reported.context_window ?? reported.modelContextWindow) ?? context?.size;
  const spent = finite(reported.cachedReadTokens ?? reported.cached_read_tokens) ?? 0;
  return { inputTokens: held, ...(read !== undefined ? { cachedTokens: read } : {}), ...(output !== undefined ? { outputTokens: output } : {}), ...(window ? { contextWindow: window } : {}),
    ...(context?.used ? { contextTokens: context.used } : {}),
    ...(fresh !== undefined ? { spentInputTokens: fresh + spent + (written ?? 0), ...(output !== undefined ? { spentOutputTokens: output } : {}) } : {}) };
}

/** A later prompt in the same turn (a declined step is answered with another prompt) adds its spend.
 * A prompt that reported nothing, or one side that has no output figure, leaves that part of the sum unknown for good,
 * so a short sum never looks complete. Current context remains absent because every ACP report is turn-aggregated. */
export function addAcpPrompt(total: NativeUsage | undefined, next: NativeUsage | undefined): NativeUsage | undefined {
  const base = next ?? total;
  if (!base) return undefined;
  const input = total?.spentInputTokens !== undefined && next?.spentInputTokens !== undefined ? total.spentInputTokens + next.spentInputTokens : undefined;
  const output = total?.spentOutputTokens !== undefined && next?.spentOutputTokens !== undefined ? total.spentOutputTokens + next.spentOutputTokens : undefined;
  return { ...stripSpend(base), ...(input !== undefined ? { spentInputTokens: input } : {}), ...(output !== undefined ? { spentOutputTokens: output } : {}) };
}

/* ---------------- the runner's running view ---------------- */

/** The runner's running view of one call. Current context, provider input and consumed spend are separate:
 * an aggregate input report never becomes current context, and a report without `contextTokens` clears any earlier reading.
 * A report that says the spend is unknown withdraws it for good. */
export class LiveUsage {
  private held: NativeUsage | undefined;
  private input: number | undefined;
  private output: number | undefined;
  private revoked = false;

  accept(report: NativeUsage & { spendUnknown?: boolean }) {
    const { spendUnknown, ...rest } = report, held = stripSpend(rest);
    const inputTokens = this.held && this.held.inputTokens > held.inputTokens ? this.held.inputTokens : held.inputTokens;
    this.held = { ...this.held, ...held, inputTokens };
    if (held.contextTokens === undefined) delete this.held.contextTokens;
    if (spendUnknown) { this.revoked = true; this.input = this.output = undefined; return; }
    if (this.revoked) return;
    // Each report carries the whole turn's spend so far, so a later one replaces the earlier, even when a corrected baseline makes it smaller.
    // A report that leaves a side out withdraws that side: the correction is what made it unknown.
    this.input = rest.spentInputTokens;
    this.output = rest.spentOutputTokens;
  }
  /** The context alone, for a call that ended without reporting its own result: what it consumed is not known. */
  get context(): NativeUsage | undefined { return this.held; }
  get value(): NativeUsage | undefined {
    return this.held && { ...this.held, ...(this.input !== undefined ? { spentInputTokens: this.input } : {}), ...(this.output !== undefined ? { spentOutputTokens: this.output } : {}) };
  }
}

/** What to store while the call runs: the latest authoritative context signal, the larger provider input snapshot,
 * and the spend exactly as the live view has it. A live report without context clears a previously stored reading. */
export function storedUsage(current: NativeUsage | undefined, live: NativeUsage): NativeUsage {
  const held = stripSpend(live), kept = current ? stripSpend(current) : undefined;
  const merged = { ...(kept && kept.inputTokens > held.inputTokens ? { ...held, ...kept } : { ...kept, ...held }) };
  if (held.contextTokens === undefined) delete merged.contextTokens; else merged.contextTokens = held.contextTokens;
  return { ...merged,
    ...(live.spentInputTokens !== undefined ? { spentInputTokens: live.spentInputTokens } : {}), ...(live.spentOutputTokens !== undefined ? { spentOutputTokens: live.spentOutputTokens } : {}) };
}
