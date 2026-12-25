import type { ConversationToolCall } from "@agentmesh/core";

/** What a finished native turn produced, read from the CLI's structured output. */
export interface NativeTurnOutcome {
  sessionId?: string;
  text: string;
  tools: ConversationToolCall[];
  /** Tokens the provider reported for this call, and its context window when the tool knows it. */
  usage?: { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextTokens?: number; contextWindow?: number; spentInputTokens?: number; spentOutputTokens?: number };
  /** Set when the CLI ended the turn with an error of its own. */
  failure?: string;
  /** Whether the worker got far enough to hand the member request to the provider. */
  promptSent?: boolean;
  /** Native turn identifier used by providers that support exact history rewind. */
  nativeTurnId?: string;
  historyRecoveryId?: string;
  historyFallback?: "rebuild"; historyRecoveryApplied?: boolean;
}

const MAX_TOOLS = 200;
const short = (value: unknown, limit = 300) => {
  const text = (typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value)).replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
};
const DENIED = /permission (?:for this tool use )?(?:was )?denied|permission denied|requires approval|not permitted|operation not permitted|blocked by (?:the )?sandbox/i;

function records(stdout: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try { const value = JSON.parse(trimmed); if (value && typeof value === "object" && !Array.isArray(value)) out.push(value); } catch { /* A partial line is not an event. */ }
  }
  return out;
}

function push(tools: ConversationToolCall[], call: ConversationToolCall) {
  if (tools.length >= MAX_TOOLS) return;
  tools.push({ ...call, title: short(call.title) || call.kind, ...(call.detail ? { detail: short(call.detail) } : {}) });
}

const CLAUDE_KIND: Record<string, ConversationToolCall["kind"]> = { Bash: "command", BashOutput: "command", Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit",
  Read: "read", Glob: "search", Grep: "search", LS: "read", WebFetch: "web", WebSearch: "web" };

/** Claude `-p --output-format stream-json`: system/init, assistant (tool_use, text), user (tool_result), result. */
export function claudeOutcome(stdout: string): NativeTurnOutcome {
  const rows = records(stdout), tools: ConversationToolCall[] = [], pending = new Map<string, ConversationToolCall>();
  let sessionId: string | undefined, text = "", failure: string | undefined, result = false;
  let usage: NativeTurnOutcome["usage"], lastModel: string | undefined;
  for (const row of rows) {
    if (row.type === "system" && row.subtype === "init" && typeof row.session_id === "string") sessionId = row.session_id;
    const content = Array.isArray(row.message?.content) ? row.message.content : [];
    if (row.type === "assistant") {
      // Each assistant message carries the usage of the API call that produced it: the prompt size
      // (input plus cache reads/writes) is exactly the context this member is holding.
      if (typeof row.message?.model === "string") lastModel = row.message.model;
      const call = row.message?.usage;
      if (call && Number.isSafeInteger(call.input_tokens)) {
        const cached = Number.isSafeInteger(call.cache_read_input_tokens) ? call.cache_read_input_tokens : 0;
        const created = Number.isSafeInteger(call.cache_creation_input_tokens) ? call.cache_creation_input_tokens : 0;
        const total = call.input_tokens + cached + created;
        // The latest non-empty API call is the context the member holds, including a smaller post-compaction prompt.
        if (total > 0) usage = { inputTokens: total, contextTokens: total, ...(cached ? { cachedTokens: cached } : {}),
          ...(Number.isSafeInteger(call.output_tokens) ? { outputTokens: call.output_tokens } : {}), ...(usage?.contextWindow ? { contextWindow: usage.contextWindow } : {}) };
      }
    }
    if (row.type === "assistant") for (const part of content) {
      if (part?.type !== "tool_use") continue;
      const input = part.input ?? {};
      const title = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? part.name;
      pending.set(String(part.id), { kind: CLAUDE_KIND[part.name] ?? "other", title: String(title), status: "succeeded" });
    }
    if (row.type === "user") for (const part of content) {
      if (part?.type !== "tool_result") continue;
      const call = pending.get(String(part.tool_use_id)); if (!call) continue;
      pending.delete(String(part.tool_use_id));
      const body = typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? "");
      push(tools, { ...call, status: part.is_error ? DENIED.test(body) ? "denied" : "failed" : "succeeded", ...(part.is_error ? { detail: body } : {}) });
    }
    if (row.type === "result") {
      result = true;
      if (typeof row.session_id === "string") sessionId ??= row.session_id;
      const reported = row.usage && typeof row.usage === "object" ? row.usage : undefined;
      if (!usage && reported && Number.isSafeInteger(reported.input_tokens)) {
        const cached = Number.isSafeInteger(reported.cache_read_input_tokens) ? reported.cache_read_input_tokens : 0;
        const created = Number.isSafeInteger(reported.cache_creation_input_tokens) ? reported.cache_creation_input_tokens : 0;
        const total = reported.input_tokens + cached + created;
        if (total > 0) usage = { inputTokens: total, ...(cached ? { cachedTokens: cached } : {}),
          ...(Number.isSafeInteger(reported.output_tokens) ? { outputTokens: reported.output_tokens } : {}) };
      }
      // The window comes from the per-model usage report, keyed by the model that served the call.
      const perModel = row.modelUsage && typeof row.modelUsage === "object" ? row.modelUsage as Record<string, Record<string, unknown>> : undefined;
      const entry = perModel ? (lastModel && perModel[lastModel]) || Object.values(perModel)
        .sort((a, b) => (Number(b?.inputTokens ?? 0) + Number(b?.cacheReadInputTokens ?? 0)) - (Number(a?.inputTokens ?? 0) + Number(a?.cacheReadInputTokens ?? 0)))[0] : undefined;
      const window = Number(entry?.contextWindow);
      if (usage && Number.isSafeInteger(window) && window > 0) usage = { ...usage, contextWindow: window };
      if (row.subtype === "success" && !row.is_error) text = typeof row.result === "string" ? row.result : "";
      else failure = short(row.result ?? row.subtype ?? "error", 200);
    }
  }
  for (const call of pending.values()) push(tools, { ...call, status: "failed", detail: "没有返回结果" });
  if (!result && !failure) failure = "no result";
  return { sessionId, text, tools, ...(usage ? { usage } : {}), ...(failure ? { failure } : {}) };
}

/** A member worker writes its result as one `agentmesh.outcome` line; `agentmesh.session` comes earlier. */
export function workerOutcome(stdout: string): NativeTurnOutcome {
  const rows = records(stdout), row = rows.filter(r => r.event === "agentmesh.outcome").at(-1);
  // The worker reports the session as soon as ACP opens it, so a cancelled call still names it.
  const opened = rows.filter(r => r.event === "agentmesh.session" && typeof r.sessionId === "string").at(-1)?.sessionId as string | undefined;
  if (!row) return { sessionId: opened, text: "", tools: [], failure: "no outcome" };
  const tools: ConversationToolCall[] = [];
  for (const call of Array.isArray(row.tools) ? row.tools : []) if (call && typeof call === "object") push(tools, call);
  const reported = row.usage && typeof row.usage === "object" ? row.usage as Record<string, unknown> : undefined;
  const usage = reported && Number.isSafeInteger(reported.inputTokens) && (reported.inputTokens as number) >= 0
    ? { inputTokens: reported.inputTokens as number,
      ...(Number.isSafeInteger(reported.cachedTokens) ? { cachedTokens: reported.cachedTokens as number } : {}),
      ...(Number.isSafeInteger(reported.outputTokens) ? { outputTokens: reported.outputTokens as number } : {}),
      ...(Number.isSafeInteger(reported.contextTokens) && (reported.contextTokens as number) >= 0 ? { contextTokens: reported.contextTokens as number } : {}),
      ...(Number.isSafeInteger(reported.contextWindow) ? { contextWindow: reported.contextWindow as number } : {}),
      ...(Number.isSafeInteger(reported.spentInputTokens) && (reported.spentInputTokens as number) >= 0 ? { spentInputTokens: reported.spentInputTokens as number } : {}),
      ...(Number.isSafeInteger(reported.spentOutputTokens) && (reported.spentOutputTokens as number) >= 0 ? { spentOutputTokens: reported.spentOutputTokens as number } : {}) } : undefined;
  return { sessionId: typeof row.sessionId === "string" ? row.sessionId : opened, text: typeof row.text === "string" ? row.text : "", tools,
    ...(usage ? { usage } : {}), ...(typeof row.failure === "string" ? { failure: short(row.failure, 200) } : {}),
    ...(row.promptSent === true ? { promptSent: true } : {}), ...(typeof row.nativeTurnId === "string" && row.nativeTurnId ? { nativeTurnId: row.nativeTurnId } : {}),
    ...(typeof row.historyRecoveryId === "string" && row.historyRecoveryId ? { historyRecoveryId: row.historyRecoveryId } : {}),
    ...(row.historyFallback === "rebuild" ? { historyFallback: "rebuild" as const } : {}),
    ...(row.historyRecoveryApplied === true ? { historyRecoveryApplied: true } : {}) };
}

/** Every tool now reports through its worker in the same format. */
export function nativeOutcome(_toolId: string, stdout: string): NativeTurnOutcome { return workerOutcome(stdout); }
