import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ConversationToolCall } from "@agentmesh/core";
import { replaceStorageFile, writeStorageFile, readStorageFile } from "../../fs/transactions.js";
import { AcpClient, missingResource } from "./acp-client.js";
import { claudeOutcome } from "./events.js";
import type { ApprovalRequest, QuestionItem, QuestionRequest, WorkerStart } from "./protocol.js";
import { codexAppServerArgs, short, WorkerChannel } from "./worker-io.js";
import { addAcpPrompt, claudeCallUsage, claudeResultUsage, claudeTurnSpend, CodexMeter, noteClaudeCall, unknownSpend, withContextWindow, type ClaudeAttempt, type CodexUpdate, type NativeUsage } from "./usage.js";

type RecordValue = Record<string, any>;
/** Resuming failed because the CLI no longer has the member's session. */
const SESSION_NOT_FOUND = "SESSION_NOT_FOUND";
const threadMissing = (message: string, expectedId?: string) => missingResource(message, ["thread", "conversation"], "error|agent error|resume failed|thread resume failed", expectedId);
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
interface Final { sessionId?: string; text: string; tools: ConversationToolCall[]; failure?: string; providerMessage?: string; promptSent?: boolean; nativeTurnId?: string; historyFallback?: "rebuild"; historyRecoveryApplied?: boolean;
  usage?: NativeUsage }

/** The member's process: drives the CLI's own embedding interface and reports in the runner's line protocol. */
const codexGoalsDisabled = (error: unknown) => error instanceof Error && "rpcMessage" in error
  && /goals?\s+feature\s+is\s+disabled|goal.*(?:not supported|unsupported|disabled)/i.test(String((error as { rpcMessage?: unknown }).rpcMessage ?? ""));

async function main() {
  const channel = await WorkerChannel.open();
  const start = channel.start;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel); process.on("SIGINT", cancel); channel.onCancel(cancel);
  /** Answers one permission question: the person decides in confirm mode, otherwise the level's rule does. */
  const decide = (request: ApprovalRequest, automatic: boolean) => start.confirm ? channel.ask(request, controller.signal) : Promise.resolve({ allow: automatic });
  let final: Final;
  try {
    if (start.spec.mode === "catalog") { await antigravityCatalog(start); return; }
    final = start.tool === "codex-cli" ? await runCodex(start, channel, decide, controller.signal)
      : start.tool === "claude-code-cli" ? await runClaude(start, channel, controller)
      : await runAcp(start, channel, decide, controller.signal);
  } catch (error) {
    final = { text: "", tools: [], failure: error instanceof Error ? error.message : "WORKER_FAILED",
      ...(error instanceof Error && "rpcMessage" in error && typeof error.rpcMessage === "string" ? { providerMessage: error.rpcMessage } : {}) };
  }
  if (start.historyRecovery && final.historyRecoveryApplied === undefined) final.historyRecoveryApplied = start.historyRecovery.strategy === "rebuild" && !!final.sessionId;
  if (final.providerMessage) channel.emit({ event: "rpc_error", message: final.providerMessage.slice(0, 65536) });
  channel.emit({ event: "agentmesh.outcome", ...(final.sessionId ? { sessionId: final.sessionId } : {}), text: final.text, tools: final.tools.slice(0, 200),
    ...(final.usage ? { usage: final.usage } : {}), ...(final.failure ? { failure: final.failure } : controller.signal.aborted ? { failure: "CANCELLED" } : {}),
    ...(final.promptSent ? { promptSent: true } : {}), ...(final.nativeTurnId ? { nativeTurnId: final.nativeTurnId } : {}),
    ...(start.historyRecovery ? { historyRecoveryId: start.historyRecovery.id, historyRecoveryApplied: final.historyRecoveryApplied === true } : {}), ...(final.historyFallback ? { historyFallback: final.historyFallback } : {}) });
  // stdin stays open for answers, which would keep the process alive; leave once the result is flushed.
  process.stdout.write("", () => process.exit(final.failure || controller.signal.aborted ? 1 : 0));
}

function noteToolStart(channel: WorkerChannel, tool: { kind: ConversationToolCall["kind"]; title: string }) {
  const title = short(tool.title, 300);
  if (title) channel.emit({ event: "agentmesh.tool.started", tool: { kind: tool.kind, title } });
}

/* ---------------- Codex: `codex app-server` (JSON-RPC over stdio) ---------------- */

async function runCodex(start: WorkerStart, channel: WorkerChannel, decide: (request: ApprovalRequest, automatic: boolean) => Promise<{ allow: boolean; message?: string }>, signal: AbortSignal): Promise<Final> {
  const spec = start.spec as { config: string[]; sandbox: string; approvalPolicy: string };
  const child = spawn(start.command, codexAppServerArgs(spec.config, start.args), { cwd: start.cwd, env: start.env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, { resolve: (value: RecordValue) => void; reject: (error: Error) => void }>();
  let serial = 0, threadId = "", turnId = "", turnRequest = 0, text = "", failure: string | undefined, providerMessage: string | undefined, usage: Final["usage"], promptSent = false, historyFallback: Final["historyFallback"], recoveryVerified = false;
  let serverToolSinceReport = false;
  // A new thread starts at zero; a resumed one replays its previous snapshot before this turn begins, which becomes the baseline.
  let meter = new CodexMeter(start.session.mode !== "resume");
  const resetForFreshThread = () => { text = ""; tools.splice(0); changes.clear(); open.clear(); openQuestions.clear(); usage = undefined; turnId = ""; completed = false; earlyCompletions.clear(); meter = new CodexMeter(true); serverToolSinceReport = false; };
  const tools: ConversationToolCall[] = [], changes = new Map<string, string[]>(), open = new Map<string, string>(), openQuestions = new Map<string, string>();
  let completed = false, finished!: () => void; const done = new Promise<void>(resolve => finished = resolve); const earlyCompletions = new Map<string, RecordValue>();
  const finishCodexTurn = (turn: RecordValue) => {
    if (turn.status === "failed") { failure = "CODEX_TURN_FAILED"; providerMessage = String(turn.error?.message ?? ""); }
    else if (turn.status === "interrupted" && !signal.aborted) failure = "CODEX_TURN_INTERRUPTED";
    if (serverToolSinceReport && usage) {
      const { contextTokens: _context, ...unknownContext } = usage;
      usage = unknownContext;
      channel.emit({ event: "agentmesh.usage", usage: unknownContext });
    }
    serverToolSinceReport = false;
    completed = true; finished();
  };
  const publish = (updates: CodexUpdate[], aggregateContext = false) => {
    for (const update of updates) {
      const { contextTokens: _context, ...reported } = update.usage;
      // Server-side tools can fold several model calls into one response usage. Only a standalone response may
      // supply the current context reading; an aggregate still supplies provider input and spend.
      const contextual = aggregateContext ? reported : { ...reported, contextTokens: update.usage.inputTokens };
      usage = update.spendUnknown ? unknownSpend(contextual) : contextual;
      channel.emit({ event: "agentmesh.usage", usage: update.spendUnknown ? { ...contextual, spendUnknown: true } : contextual });
    }
  };
  const send = (message: RecordValue) => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };
  const call = (method: string, params: RecordValue) => new Promise<RecordValue>((resolve, reject) => { const id = ++serial; pending.set(id, { resolve, reject }); send({ id, method, params }); });
async function ensureCodexGoalCleared(threadId: string, failureCode: string) {
  let clearFailure: unknown;
  try { await call("thread/goal/clear", { threadId }); }
  catch (error) {
    if (codexGoalsDisabled(error)) return;
    clearFailure = error;
  }
  let current: RecordValue;
  try { current = await call("thread/goal/get", { threadId }); }
  catch (error) {
    if (codexGoalsDisabled(error)) return;
    throw clearFailure ?? error;
  }
  if (current.goal) throw new Error(failureCode);
}

  const codexNextCursor = (value: unknown, code: string) => value === null || value === undefined ? null : typeof value === "string" && value ? value : (() => { throw new Error(code); })();
  const listCodexQueue = async () => {
    const items: RecordValue[] = [], cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const listed = await call("thread/queue/list", { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(listed.data)) throw new Error("CODEX_QUEUE_RESPONSE_INVALID");
      items.push(...listed.data.filter(record));
      if (listed.data.some(item => !record(item))) throw new Error("CODEX_QUEUE_ITEM_INVALID");
      const next = codexNextCursor(listed.nextCursor, "CODEX_PAGINATION_CURSOR_INVALID");
      if (!next) return items;
      if (cursors.has(next)) throw new Error("CODEX_QUEUE_PAGINATION_LOOP"); cursors.add(next); cursor = next;
    }
    throw new Error("CODEX_QUEUE_PAGINATION_LIMIT");
  };
  const clearCodexQueue = async () => {
    for (const item of await listCodexQueue()) {
      const id = typeof item.id === "string" ? item.id : ""; if (!id) throw new Error("CODEX_QUEUE_ITEM_INVALID");
      await call("thread/queue/delete", { threadId, queuedSubmissionId: id });
    }
    if ((await listCodexQueue()).length) throw new Error("CODEX_QUEUE_NOT_EMPTY");
  };
  const hasCodexBackgroundTerminals = async () => {
    const cursors = new Set<string>(); let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const listed = await call("thread/backgroundTerminals/list", { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(listed.data)) throw new Error("CODEX_BACKGROUND_RESPONSE_INVALID");
      if (listed.data.length) return true;
      const next = codexNextCursor(listed.nextCursor, "CODEX_PAGINATION_CURSOR_INVALID");
      if (!next) return false;
      if (cursors.has(next)) throw new Error("CODEX_BACKGROUND_PAGINATION_LOOP"); cursors.add(next); cursor = next;
    }
    throw new Error("CODEX_BACKGROUND_PAGINATION_LIMIT");
  };
  const listCodexTurns = async () => {
    const seen = new Set<string>(), cursors = new Set<string>(), ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const listed = await call("thread/turns/list", { threadId, sortDirection: "asc", limit: 100, itemsView: "notLoaded", ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(listed.data)) throw new Error("CODEX_HISTORY_RESPONSE_INVALID");
      const turns = listed.data;
      for (const turn of turns) { const id = record(turn) && typeof turn.id === "string" ? turn.id : ""; if (!id || seen.has(id)) throw new Error("CODEX_HISTORY_PAGINATION_INVALID"); seen.add(id); ids.push(id); }
      const next = codexNextCursor(listed.nextCursor, "CODEX_PAGINATION_CURSOR_INVALID");
      if (!next) return ids;
      if (cursors.has(next)) throw new Error("CODEX_HISTORY_PAGINATION_LOOP"); cursors.add(next); cursor = next;
    }
    throw new Error("CODEX_HISTORY_PAGINATION_LIMIT");
  };
  const codexItemFingerprints = async (turnIds: string[]) => {
    const result = new Map<string, string>();
    const fingerprint = async (turnId: string) => {
      const entries: RecordValue[] = [], cursors = new Set<string>(), seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 100; page++) {
        const listed = await call("thread/items/list", { threadId, turnId, sortDirection: "asc", limit: 100,
          deferOutput: { commandExecution: true, mcpToolCall: true }, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(listed.data)) throw new Error("CODEX_ITEM_RESPONSE_INVALID");
        for (const entry of listed.data) {
          if (!record(entry) || !record(entry.item)) throw new Error("CODEX_ITEM_RESPONSE_INVALID");
          const id = typeof entry.item.id === "string" ? entry.item.id : "";
          if (entry.outputDeferred !== undefined && typeof entry.outputDeferred !== "boolean") throw new Error("CODEX_ITEM_RESPONSE_INVALID");
          if (!id || seen.has(id)) throw new Error("CODEX_ITEM_PAGINATION_INVALID");
          seen.add(id); entries.push(entry);
        }
        const next = codexNextCursor(listed.nextCursor, "CODEX_PAGINATION_CURSOR_INVALID");
        if (!next) { cursor = undefined; break; }
        if (cursors.has(next)) throw new Error("CODEX_ITEM_PAGINATION_LOOP"); cursors.add(next); cursor = next;
        if (page === 99) throw new Error("CODEX_ITEM_PAGINATION_LIMIT");
      }
      const deferred = entries.filter(entry => entry.outputDeferred === true).map(entry => String((entry.item as RecordValue).id));
      for (let offset = 0; offset < deferred.length; offset += 100) {
        const chunk = deferred.slice(offset, offset + 100);
        const read = await call("thread/items/read", { threadId, turnId, itemIds: chunk });
        if (!Array.isArray(read.data) || read.data.some((entry: unknown) => !record(entry))) throw new Error("CODEX_ITEM_READ_INVALID");
        const full = new Map<string, RecordValue>();
        for (const entry of read.data as RecordValue[]) {
          const item = record(entry.item) ? entry.item : undefined, id = typeof item?.id === "string" ? item.id : "";
          if (!item || !id || entry.turnId !== turnId || !chunk.includes(id) || full.has(id) || entry.outputDeferred !== false) throw new Error("CODEX_ITEM_READ_INVALID");
          full.set(id, item);
        }
        for (const id of chunk) {
          if (!full.has(id)) throw new Error("CODEX_ITEM_OUTPUT_MISSING");
          const index = entries.findIndex(entry => String((entry.item as RecordValue)?.id) === id);
          entries[index] = { ...entries[index], item: full.get(id)!, outputDeferred: false };
        }
      }
      const canonical = entries.map(entry => ({ id: String((entry.item as RecordValue).id), item: entry.item }));
      result.set(turnId, createHash("sha256").update(JSON.stringify(canonical)).digest("hex"));
    };
    const queue = [...turnIds];
    let failed = false;
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length && !failed) {
        try { await fingerprint(queue.shift()!); }
        catch (error) { failed = true; throw error; }
      }
    });
    const outcomes = await Promise.allSettled(workers);
    const rejection = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (rejection) throw rejection.reason;
    return result;
  };
  const closed = new Promise<void>(resolve => child.once("close", () => {
    for (const request of pending.values()) request.reject(new Error("CODEX_APP_SERVER_CLOSED"));
    pending.clear(); if (!completed && !signal.aborted) failure ??= "CODEX_APP_SERVER_CLOSED"; finished(); resolve();
  }));
  child.on("error", () => { failure ??= "CODEX_APP_SERVER_SPAWN_FAILED"; });
  let stderr = ""; child.stderr.on("data", data => { if (stderr.length < 64 * 1024) stderr += data; });
  const answer = async (id: unknown, method: string, params: RecordValue) => {
    if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput", "item/permissions/requestApproval"].includes(method)) {
      const requestThread = typeof params.threadId === "string" ? params.threadId : "", requestTurn = typeof params.turnId === "string" ? params.turnId : "";
      if (!promptSent || !requestThread || requestThread !== threadId || !requestTurn || !turnId || requestTurn !== turnId) {
        send({ id, error: { code: -32001, message: "Stale request from an inactive turn" } }); return;
      }
    }
    // Codex asks before work its policy does not allow by itself; anything beyond the member's level is refused.
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const edit = method === "item/fileChange/requestApproval", itemId = String(params.itemId ?? "");
      const files = changes.get(itemId) ?? [];
      const request: ApprovalRequest = { id: `codex-${itemId || ++serial}`, kind: edit ? "edit" : "command",
        title: edit ? (files.join("、") || "修改文件") : String(params.command ?? "命令"),
        ...(!edit && typeof params.cwd === "string" ? { detail: `目录：${params.cwd}` } : {}),
        ...(typeof params.reason === "string" && params.reason ? { detail: short(params.reason, 600) } : {}) };
      open.set(String(id), request.id);
      const decision = await decide(request, false);
      if (open.delete(String(id))) send({ id, result: { decision: decision.allow ? "accept" : "decline" } });
      return;
    }
    // The member asks the person a question with its own tool; the answer goes back to this call.
    if (method === "item/tool/requestUserInput" && Array.isArray(params.questions)) {
      const items: QuestionItem[] = params.questions.slice(0, 10).map((q: RecordValue, index: number) => {
        const options = Array.isArray(q.options) ? q.options.map((o: RecordValue) => ({ label: String(o?.label ?? ""), ...(o?.description ? { description: String(o.description) } : {}) })).filter((o: { label: string }) => o.label) : [];
        return { id: String(q.id ?? `q${index}`), header: String(q.header ?? ""), question: String(q.question ?? ""), options, multiple: false, other: q.isOther === true || !options.length, secret: q.isSecret === true };
      });
      const request: QuestionRequest = { id: `codex-q-${String(params.itemId ?? ++serial)}`, questions: items };
      openQuestions.set(String(id), request.id);
      const result = await channel.askQuestions(request, signal);
      if (!openQuestions.delete(String(id))) return;
      // A skipped or expired question answers nothing; the model is told it got no answer.
      const answers = result.action === "submit"
        ? Object.fromEntries(items.filter(item => !item.secret && result.answers[item.id]?.length).map(item => [item.id, { answers: result.answers[item.id] }])) : {};
      send({ id, result: { answers } });
      return;
    }
    // Wider permissions and dynamic tools are never granted to a member.
    if (method === "item/permissions/requestApproval") return send({ id, result: { permissions: {}, scope: "turn" } });
    send({ id, error: { code: -32601, message: "Not supported by this client" } });
  };
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", line => {
    let message: RecordValue; try { message = JSON.parse(line); } catch { return; }
    if (!record(message)) return;
    if (message.id !== undefined && message.method === undefined) {
      const request = pending.get(message.id); if (!request) return; pending.delete(message.id);
      // The answer to `turn/start` names the turn this request started, so it is the id the meter and an interrupt both use.
      if (message.id === turnRequest && record(message.result) && record(message.result.turn)) {
        const answered = String(message.result.turn.id ?? ""); if (answered) turnId = answered; publish(meter.identify(answered));
        const completedEarly = turnId ? earlyCompletions.get(turnId) : undefined;
        if (completedEarly) { earlyCompletions.delete(turnId); finishCodexTurn(completedEarly); }
      }
      if (message.error) request.reject(Object.assign(new Error("CODEX_APP_SERVER_ERROR"), { rpcMessage: String(message.error.message ?? "") }));
      else request.resolve(record(message.result) ? message.result : {});
      return;
    }
    const params = record(message.params) ? message.params : {};
    if (message.id !== undefined) { void answer(message.id, String(message.method), params); return; }
    switch (message.method) {
      case "serverRequest/resolved": {
        const approval = open.get(String(params.requestId)); if (approval) { open.delete(String(params.requestId)); channel.emit({ event: "agentmesh.approval.closed", id: approval }); }
        const question = openQuestions.get(String(params.requestId)); if (question) { openQuestions.delete(String(params.requestId)); channel.emit({ event: "agentmesh.question.closed", id: question }); }
        break;
      }
      case "item/started": case "item/completed": {
        const eventThread = typeof params.threadId === "string" ? params.threadId : "", eventTurn = typeof params.turnId === "string" ? params.turnId : String(params.turn?.id ?? "");
        if (!promptSent || eventThread && eventThread !== threadId || !turnId || eventTurn !== turnId) break;
        const item = record(params.item) ? params.item : {};
        if (item.type === "webSearch" || item.type === "mcpToolCall") serverToolSinceReport = true;
        if (item.type === "fileChange" && Array.isArray(item.changes)) changes.set(String(item.id), item.changes.map((change: RecordValue) => String(change?.path ?? "")).filter(Boolean));
        if (message.method === "item/started") {
          if (item.type === "commandExecution") noteToolStart(channel, { kind: "command", title: String(item.command ?? "command") });
          else if (item.type === "fileChange") noteToolStart(channel, { kind: "edit", title: (changes.get(String(item.id)) ?? []).join("、") || "修改文件" });
          else if (item.type === "webSearch") noteToolStart(channel, { kind: "web", title: String(item.query ?? "web search") });
          else if (item.type === "mcpToolCall") noteToolStart(channel, { kind: "other", title: `${item.server ?? "mcp"}.${item.tool ?? "tool"}` });
        }
        if (message.method === "item/completed") collectCodexItem(item, tools, value => { text = value; });
        break;
      }
      case "turn/completed": {
        const eventThread = typeof params.threadId === "string" ? params.threadId : "", turn = record(params.turn) ? params.turn : {}, eventTurn = typeof turn.id === "string" ? turn.id : typeof params.turnId === "string" ? params.turnId : "";
        if (!promptSent || eventThread && eventThread !== threadId || !eventTurn) break;
        if (!turnId) { if (earlyCompletions.size < 8) earlyCompletions.set(eventTurn, { ...turn, id: eventTurn }); break; }
        if (eventTurn !== turnId) break;
        finishCodexTurn(turn); break;
      }
      case "turn/started": {
        // Replayed notifications from earlier turns are only meter baselines. Business output starts
        // after this worker has submitted its prompt and names the current target turn.
        const started = String(params.turn?.id ?? ""), eventThread = typeof params.threadId === "string" ? params.threadId : "";
        if (!promptSent || eventThread && eventThread !== threadId) break;
        publish(meter.begin(started));
        break;
      }
      case "thread/tokenUsage/updated": {
        if (typeof params.threadId === "string" && params.threadId !== threadId
          && !(start.session.mode === "resume" && !historyFallback && params.threadId === start.session.sessionId)) break;
        // Codex reports both the last call and a thread-wide total. Resuming a thread replays the previous
        // turn's snapshot before this turn starts, so the spend is how far the total moves past that snapshot.
        const info = record(params.tokenUsage) ? params.tokenUsage : record(params.token_usage) ? params.token_usage : undefined;
        const updates = meter.report(typeof params.turnId === "string" ? params.turnId : undefined, info);
        publish(updates, serverToolSinceReport);
        if (info) serverToolSinceReport = false;
        break;
      }
      case "error": if (params.willRetry !== true && typeof params.error?.message === "string") providerMessage = params.error.message; break;
    }
  });
  const abort = () => { if (threadId && turnId) send({ id: ++serial, method: "turn/interrupt", params: { threadId, turnId } }); setTimeout(() => child.kill("SIGTERM"), 1500).unref(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await call("initialize", {
      clientInfo: { name: "agentmesh", title: "AgentMesh", version: "1.0.3" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    send({ method: "initialized" });
    const settings = { cwd: start.cwd, model: start.model, approvalPolicy: spec.approvalPolicy, sandbox: spec.sandbox };
    let opened: RecordValue;
    const rebuildFirst = start.historyRecovery?.strategy === "rebuild";
    let reboundForRecovery = false;
    if (start.session.mode === "resume" && !rebuildFirst) {
      try { opened = await call("thread/resume", { threadId: start.session.sessionId, ...settings }); }
      catch (error) {
        const message = error instanceof Error && "rpcMessage" in error ? String((error as { rpcMessage?: unknown }).rpcMessage ?? "") : "";
        if (!/model/i.test(message) && threadMissing(message, start.session.sessionId)) {
          // A pending revision must never strand the binding on a deleted thread. Its old context
          // cannot be used again, so rebuild an empty provider session under the new generation.
          if (start.historyRecovery) {
            historyFallback = "rebuild"; reboundForRecovery = true; resetForFreshThread();
            opened = await call("thread/start", { ...settings, historyMode: "paginated" });
          } else throw Object.assign(new Error(SESSION_NOT_FOUND), { rpcMessage: message });
        } else throw error;
      }
    } else opened = await call("thread/start", { ...settings, historyMode: "paginated" });
    threadId = String(opened.thread?.id ?? "");
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(threadId)) throw new Error("CODEX_THREAD_INVALID");
    if (start.session.mode === "resume" && !reboundForRecovery && threadId !== start.session.sessionId) throw new Error("CODEX_THREAD_MISMATCH");
    if (start.historyRecovery && (rebuildFirst || reboundForRecovery)) recoveryVerified = true;
    channel.emit({ event: "agentmesh.session", sessionId: threadId });
    if (start.suppressGoalContinuation) {
      if ((await listCodexQueue()).length) throw new Error("CODEX_PAUSED_QUEUE_NOT_EMPTY");
      if (await hasCodexBackgroundTerminals()) throw new Error("CODEX_PAUSED_BACKGROUND_ACTIVE");
      const memoryBefore = await call("thread/memory/read", { threadId });
      if (typeof memoryBefore.summary !== "string" && memoryBefore.summary !== null) throw new Error("CODEX_MEMORY_RESPONSE_INVALID");
      await call("thread/memoryMode/set", { threadId, mode: "disabled" });
      const memory = await call("thread/memory/read", { threadId });
      if (typeof memory.summary !== "string" && memory.summary !== null) throw new Error("CODEX_MEMORY_RESPONSE_INVALID");
      if (memory.summary) throw new Error("CODEX_PAUSED_MEMORY_NOT_ISOLATED");
      await ensureCodexGoalCleared(threadId, "CODEX_PAUSED_GOAL_NOT_CLEARED");
    }
    if (start.historyRecovery?.strategy === "revert" && !historyFallback) {
      if (!start.historyRecovery.beforeTurnId) throw new Error("CODEX_HISTORY_REVERT_BOUNDARY_MISSING");
      try {
        // A goal or automatic continuation can reintroduce the old request after an otherwise clean
        // history rewind. Clear the thread-scoped goal and verify it before allowing the replacement turn.
        const before = await listCodexTurns(), boundary = before.indexOf(start.historyRecovery.beforeTurnId);
        if (boundary < 0) throw new Error("CODEX_HISTORY_REVERT_BOUNDARY_UNKNOWN");
        const expected = before.slice(0, boundary);
        const expectedItems = await codexItemFingerprints(expected);
        // Drain provider-owned queued submissions before mutating history. If this capability or
        // memory isolation is unavailable, the catch below uses a fresh internal session instead.
        await clearCodexQueue();
        if (await hasCodexBackgroundTerminals()) throw new Error("CODEX_HISTORY_BACKGROUND_ACTIVE");
        const memoryBefore = await call("thread/memory/read", { threadId });
        await call("thread/memoryMode/set", { threadId, mode: "disabled" });
        const memoryAfter = await call("thread/memory/read", { threadId });
        if ((typeof memoryBefore.summary !== "string" && memoryBefore.summary !== null) || (typeof memoryAfter.summary !== "string" && memoryAfter.summary !== null)) throw new Error("CODEX_MEMORY_RESPONSE_INVALID");
        if (memoryBefore.summary || memoryAfter.summary) throw new Error("CODEX_HISTORY_PRIVATE_MEMORY_PRESENT");
        await ensureCodexGoalCleared(threadId, "CODEX_HISTORY_GOAL_NOT_CLEARED");
        await call("thread/revert", { threadId, beforeTurnId: start.historyRecovery.beforeTurnId });
        const after = await listCodexTurns();
        if (after.length !== expected.length || after.some((id, index) => id !== expected[index])) throw new Error("CODEX_HISTORY_REVERT_PREFIX_CHANGED");
        const afterItems = await codexItemFingerprints(expected);
        if (expected.some(turnId => afterItems.get(turnId) !== expectedItems.get(turnId))) throw new Error("CODEX_HISTORY_ITEM_PREFIX_CHANGED");
        recoveryVerified = true;
      } catch (error) {
        // A legacy/unpaginated thread or a provider that cannot verify the boundary falls back to
        // an isolated native session. The runner records this provider-ID change under the new generation.
        historyFallback = "rebuild"; resetForFreshThread();
        opened = await call("thread/start", { ...settings, historyMode: "paginated" });
        threadId = String(opened.thread?.id ?? "");
        if (!/^[A-Za-z0-9_-]{8,200}$/.test(threadId)) throw error;
        recoveryVerified = true;
        channel.emit({ event: "agentmesh.session", sessionId: threadId });
      }
    }
    const selectedPrompt = historyFallback ? start.fallbackPrompt ?? start.prompt : start.prompt;
    const selectedImages = historyFallback ? start.fallbackImages ?? start.images ?? [] : start.images ?? [];
    const input = [{ type: "text", text: selectedPrompt }, ...selectedImages.map(image => ({ type: "image", url: `data:${image.mimeType};base64,${image.data}` }))];
    turnRequest = serial + 1;
    promptSent = true;
    await call("turn/start", { threadId, input, ...(start.effort !== "none" ? { effort: start.effort } : {}) });
    await done;
  } catch (error) {
    if (!signal.aborted) {
      failure ??= error instanceof Error ? error.message : "CODEX_FAILED"; if (error instanceof Error && "rpcMessage" in error) providerMessage ??= String(error.rpcMessage);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    child.stdin.end(); const forced = setTimeout(() => child.kill("SIGKILL"), 3000); child.kill("SIGTERM");
    await closed; clearTimeout(forced);
  }
  return { ...(threadId ? { sessionId: threadId } : {}), text, tools, ...(usage ? { usage } : {}), ...(failure ? { failure } : {}), ...(providerMessage ? { providerMessage } : {}), ...(promptSent ? { promptSent: true } : {}), ...(turnId ? { nativeTurnId: turnId } : {}), ...(historyFallback ? { historyFallback } : {}), ...(start.historyRecovery ? { historyRecoveryApplied: recoveryVerified } : {}) };
}

const DENIED = /permission denied|operation not permitted|read-only file system|sandbox|not allowed/i;
function collectCodexItem(item: RecordValue, tools: ConversationToolCall[], setText: (text: string) => void) {
  const push = (call: ConversationToolCall) => { if (tools.length < 200) tools.push(call); };
  if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) setText(item.text);
  else if (item.type === "commandExecution") {
    const output = String(item.aggregatedOutput ?? "");
    push({ kind: "command", title: short(String(item.command ?? "command").replace(/^\/bin\/(?:zsh|bash|sh) -lc /, "").replace(/^(['"])([\s\S]*)\1$/, "$2")),
      status: item.status === "completed" && (item.exitCode ?? 0) === 0 ? "succeeded" : item.status === "declined" || DENIED.test(output) ? "denied" : "failed",
      ...(item.exitCode ? { detail: `退出码 ${item.exitCode}` } : {}) });
  } else if (item.type === "fileChange") {
    const files = Array.isArray(item.changes) ? item.changes.map((change: RecordValue) => change?.path).filter(Boolean) : [];
    push({ kind: "edit", title: short(files.join("、") || "file change"), status: item.status === "completed" ? "succeeded" : item.status === "declined" ? "denied" : "failed" });
  } else if (item.type === "webSearch") push({ kind: "web", title: short(String(item.query ?? "web search")), status: "succeeded" });
  else if (item.type === "mcpToolCall") push({ kind: "other", title: short(`${item.server ?? "mcp"}.${item.tool ?? "tool"}`), status: item.status === "completed" ? "succeeded" : "failed" });
}

/* ---------------- Claude Code: the official Agent SDK on the user's installed CLI ---------------- */

const CLAUDE_EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
async function runClaude(start: WorkerStart, channel: WorkerChannel, controller: AbortController): Promise<Final> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const spec = start.spec as { permissionMode: "plan" | "acceptEdits" | "bypassPermissions" | "default"; settings: string; tools?: string[]; allowedTools?: string[];
    disallowedTools?: string[]; settingSources: Array<"user" | "project" | "local">; strictMcpConfig?: boolean; extraArgs: Record<string, string | null> };
  const lines: string[] = [];
  // Each result either ends the call or asks for one more user message (an empty reply is retried once).
  let next!: (retry: boolean) => void; let pendingNext = new Promise<boolean>(resolve => next = resolve);
  const ended = () => next(false);
  const content = [{ type: "text", text: start.prompt }, ...(start.images ?? []).map(image => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } }))];
  let sessionId: string | undefined, retried = false, promptSent = false;
  // Streaming input keeps the control channel open until the result, so permission questions can be answered.
  async function* prompt() {
    yield { type: "user" as const, message: { role: "user" as const, content: content as never }, parent_tool_use_id: null, session_id: start.session.sessionId };
    while (await pendingNext) yield { type: "user" as const, message: { role: "user" as const, content: "（没有收到你的回复，请回答上面的请求。）" as never }, parent_tool_use_id: null, session_id: start.session.sessionId };
  }
  let stderr = "", serial = 0;
  /** AskUserQuestion: up to four questions with 2–4 options; answers go back keyed by the question text. */
  const claudeQuestion = async (input: Record<string, unknown>, signal: AbortSignal) => {
    const raw = Array.isArray(input.questions) ? input.questions as RecordValue[] : [];
    const items: QuestionItem[] = raw.slice(0, 10).map((q, index) => ({ id: `q${index}`, header: String(q.header ?? ""), question: String(q.question ?? ""),
      options: (Array.isArray(q.options) ? q.options : []).map((o: RecordValue) => ({ label: String(o?.label ?? ""), ...(o?.description ? { description: String(o.description) } : {}) })).filter((o: { label: string }) => o.label),
      multiple: q.multiSelect === true, other: true, secret: false }));
    if (!items.length) return { behavior: "deny" as const, message: "提问内容无效。" };
    const result = await channel.askQuestions({ id: `claude-q-${++serial}`, questions: items }, signal);
    if (result.action !== "submit") return { behavior: "deny" as const, message: result.action === "skip"
      ? "用户跳过了这组问题。不要再问同样的问题，按你的判断继续，或者在回复里说明还需要什么。"
      : "等你回答的时间到了，用户没有回答。不要再问同样的问题，按你的判断继续，或者在回复里说明还需要什么。" };
    const answers = Object.fromEntries(items.map(item => [item.question, (result.answers[item.id] ?? []).join(", ")]).filter(([, value]) => value));
    return { behavior: "allow" as const, updatedInput: { ...input, answers } };
  };
  const stream = query({ prompt: prompt(), options: {
    pathToClaudeCodeExecutable: start.command, cwd: start.cwd, env: start.env, model: start.model,
    // The SDK's default is an empty system prompt; members run as they would from the CLI.
    systemPrompt: { type: "preset", preset: "claude_code" },
    ...(start.effort !== "none" ? { effort: start.effort as never } : {}),
    permissionMode: spec.permissionMode, ...(spec.permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    ...(spec.allowedTools ? { allowedTools: spec.allowedTools } : {}), ...(spec.disallowedTools ? { disallowedTools: spec.disallowedTools } : {}), ...(spec.tools ? { tools: spec.tools } : {}), settings: spec.settings,
    settingSources: spec.settingSources, ...(spec.strictMcpConfig ? { strictMcpConfig: true, mcpServers: {} } : {}), extraArgs: spec.extraArgs,
    ...(start.session.mode === "resume" ? { resume: start.session.sessionId } : { sessionId: start.session.sessionId }),
    abortController: controller,
    stderr: data => { if (stderr.length < 64 * 1024) stderr += data; },
    // The CLI accepted a prompt as a user turn even if no stream message arrives before an error.
    hooks: { UserPromptSubmit: [{ hooks: [async () => { promptSent = true; return {}; }] }] },
    // The host answers prompts: questions always go to the person; other prompts only in confirm mode.
    permissionPrompts: "host" as const,
    canUseTool: async (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => {
        promptSent = true;
        if (toolName === "AskUserQuestion") return claudeQuestion(input, options.signal);
        if (!start.confirm) return { behavior: "deny" as const, message: "这个会话没有人确认这类操作，已自动拒绝；在你的权限范围内换个办法继续。" };
        const edit = CLAUDE_EDITS.has(toolName), command = toolName === "Bash" || toolName === "BashOutput";
        const title = String(input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.url ?? toolName);
        const detail = edit && typeof input.new_string === "string" ? `替换为：${short(input.new_string, 600)}` : edit && typeof input.content === "string" ? `写入：${short(input.content, 600)}`
          : command && typeof input.description === "string" ? input.description : undefined;
        const decision = await channel.ask({ id: `claude-${++serial}`, kind: edit ? "edit" : command ? "command" : "other", title: title.slice(0, 2000), ...(detail ? { detail } : {}) }, options.signal);
        return decision.allow ? { behavior: "allow" as const, updatedInput: input }
          : { behavior: "deny" as const, message: decision.message ? `用户拒绝了这次操作：${decision.message}` : "用户拒绝了这次操作。不要再尝试同样的操作，换个办法继续，或者说明还需要什么。" };
    },
  } });
  // Every API call of this member's turn, by message id: a streamed message repeats its usage on each content block.
  // The empty-reply retry starts a second native turn, so each attempt keeps its own calls and its own result.
  const attempts: ClaudeAttempt[] = [{ calls: new Map() }];
  const attempt = () => attempts.at(-1)!;
  /** What this member's turn consumed, attached to whatever outcome it ends with, a failed one included. */
  const withSpend = (outcome: ReturnType<typeof claudeOutcome>) => {
    const spent = claudeTurnSpend(attempts);
    if (spent) {
      const contextTokens = outcome.usage?.contextTokens ?? spent.contextTokens;
      outcome.usage = { ...outcome.usage, inputTokens: outcome.usage?.inputTokens ?? spent.inputTokens,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(spent.spentInputTokens !== undefined ? { spentInputTokens: spent.spentInputTokens } : {}), ...(spent.spentOutputTokens !== undefined ? { spentOutputTokens: spent.spentOutputTokens } : {}) };
    }
    return outcome;
  };
  try {
    for await (const message of stream) {
      promptSent = true;
      lines.push(JSON.stringify(message));
      if (message.type === "system" && (message as RecordValue).subtype === "init" && typeof message.session_id === "string" && !sessionId) {
        sessionId = message.session_id; channel.emit({ event: "agentmesh.session", sessionId });
      }
      if (message.type === "assistant") {
        // Report each API call as it happens, so the person watches the context move.
        const body = (message as RecordValue).message, call = claudeCallUsage(body?.usage);
        for (const part of Array.isArray(body?.content) ? body.content : []) if (part?.type === "tool_use") {
          const input = part.input ?? {}, raw = String(part.name ?? "tool");
          const kind: ConversationToolCall["kind"] = raw === "Bash" || raw === "BashOutput" ? "command" : CLAUDE_EDITS.has(raw) ? "edit"
            : raw === "Read" || raw === "LS" ? "read" : raw === "Grep" || raw === "Glob" ? "search" : raw === "WebSearch" || raw === "WebFetch" ? "web" : "other";
          noteToolStart(channel, { kind, title: String(input.command ?? input.file_path ?? input.path ?? input.url ?? input.query ?? raw) });
        }
        if (call) { noteClaudeCall(attempt().calls, typeof body?.id === "string" ? body.id : `call-${attempt().calls.size}`, call); const running = claudeTurnSpend(attempts); if (running) channel.emit({ event: "agentmesh.usage", usage: running }); }
      }
      if (message.type === "result") {
        // The model service sometimes answers with nothing at all; when no tool ran, ask once more in the same session.
        const value = message as RecordValue;
        const reported = claudeResultUsage(value.usage);
        if (!retried && value.subtype === "success" && !String(value.result ?? "").trim() && value.usage?.output_tokens === 0 && !lines.some(line => line.includes('"tool_use"'))) {
          // The first attempt's calls stay counted: they were paid for even though the transcript restarts.
          retried = true; attempt().result = reported; attempts.push({ calls: new Map() }); lines.length = 0; const resolve = next; pendingNext = new Promise<boolean>(r => next = r); resolve(true); continue;
        }
        attempt().result = reported;
        ended(); break;
      }
    }
  } catch (error) {
    ended();
    if (!controller.signal.aborted) {
      const outcome = withSpend(claudeOutcome(lines.join("\n")));
      const missing = start.session.mode === "resume" && !promptSent && !sessionId && /No conversation found with session ID/i.test(stderr);
      return { ...outcome, sessionId: outcome.sessionId ?? sessionId, failure: missing ? SESSION_NOT_FOUND : outcome.failure ?? "CLAUDE_FAILED",
        ...(promptSent ? { promptSent: true } : {}),
        providerMessage: (/No conversation found with session ID/i.test(stderr) ? "No conversation found with session ID" : error instanceof Error ? error.message : stderr).slice(0, 2000) };
    }
  } finally { ended(); }
  const outcome = withSpend(claudeOutcome(lines.join("\n")));
  const missing = start.session.mode === "resume" && !promptSent && !sessionId && outcome.failure && /No conversation found with session ID/i.test(stderr);
  return { ...outcome, sessionId: outcome.sessionId ?? sessionId, ...(missing ? { failure: SESSION_NOT_FOUND } : {}), ...(promptSent ? { promptSent: true } : {}), ...(outcome.failure && stderr ? { providerMessage: stderr.slice(-2000) } : {}) };
}

/* ---------------- OpenCode and Antigravity: their own `acp` command ---------------- */

async function runAcp(start: WorkerStart, channel: WorkerChannel, decide: (request: ApprovalRequest, automatic: boolean) => Promise<{ allow: boolean; message?: string }>, signal: AbortSignal): Promise<Final> {
  const spec = start.spec as { args: string[]; agent?: string; autoAllow: "level" | "deny"; version?: string; contextWindows?: Record<string, number> };
  const prefix = start.tool === "antigravity-cli" ? "AGY" : "OPENCODE";
  const client = new AcpClient(start.command, spec.args, start.cwd, start.env, request => {
    const automatic = spec.autoAllow === "level" && !(start.level === "read-only" && ["edit", "delete", "move"].includes(request.toolKind));
    return decide(request, automatic);
  }, prefix, request => channel.askQuestions(request, signal), tool => noteToolStart(channel, tool));
  const abort = () => client.cancel();
  signal.addEventListener("abort", abort, { once: true });
  // Each prompt reports its own usage already summed over its model calls; a declined step adds another prompt.
  let spent: NativeUsage | undefined, followPending = false, promptSent = false;
  try {
    await client.initialize();
    if (!client.loadSession || spec.version && client.agentInfo.version !== spec.version) throw new Error(`${prefix}_ACP_UNSUPPORTED`);
    const session = await client.open(start.session);
    channel.emit({ event: "agentmesh.session", sessionId: session.sessionId });
    const defaultsKey = start.tool === "antigravity-cli" ? "thought_level" : "effort";
    const defaults = loadAcpDefaults(start);
    const agentKey = start.tool === "antigravity-cli" ? "default" : spec.agent ?? "agentmesh";
    const storedDefault = acpStoredDefault(defaults, start.tool, start.model, agentKey, defaultsKey);
    const captureDefault = start.session.mode === "fresh"
      ? (value: string) => saveAcpDefault(start, defaults, start.tool, start.model, agentKey, defaultsKey, value) : undefined;
    if (start.tool === "antigravity-cli") await antigravityConfigure(client, start.model, start.effort, storedDefault, captureDefault);
    else await openCodeConfigure(client, start.model, start.effort, spec.agent ?? "agentmesh", storedDefault, captureDefault);
    promptSent = true;
    let turn = await client.prompt(start.prompt, start.images);
    spent = turn.usage;
    // Some agents end the turn when the person declines a step; let it reply instead of stopping silently.
    for (let follow = 0; turn.stopReason === "cancelled" && client.declined && !signal.aborted && follow < 5; follow++) {
      const declined = client.declined; client.declined = undefined;
      followPending = true;
      promptSent = true;
      turn = await client.prompt(`用户拒绝了这次操作：${declined.title}${declined.message ? `（${declined.message}）` : ""}。不要再尝试同样的操作，换个办法继续；做不了就说明还需要什么。`);
      spent = addAcpPrompt(spent, turn.usage); followPending = false;
    }
    if (turn.stopReason !== "end_turn" || !turn.text.trim()) throw new Error(`${prefix}_ACP_INCOMPLETE_TURN`);
    // The agent must also exit cleanly before its reply counts.
    await client.close(); client.assertHealthy();
    return { sessionId: client.sessionId, text: turn.text, tools: client.tools(), ...(spent ? { usage: withContextWindow(spent, start.model, spec.contextWindows) } : {}), ...(promptSent ? { promptSent: true } : {}) };
  } catch (error) {
    const failure = signal.aborted ? "CANCELLED" : error instanceof Error ? error.message : `${prefix}_FAILED`;
    // A follow-up prompt that threw reported nothing, so the earlier subtotal is no longer the whole turn.
    if (followPending) spent = spent ? unknownSpend(spent) : undefined;
    // Only a confirmed missing session is safe to report as absent; a model or temporary load
    // error must not offer replacing an otherwise healthy session.
    return { ...(client.sessionId ? { sessionId: client.sessionId } : {}), text: "", tools: client.tools(), ...(spent ? { usage: withContextWindow(spent, start.model, spec.contextWindows) } : {}), failure: start.session.mode === "resume" && !promptSent && failure === `${prefix}_ACP_SESSION_NOT_FOUND` ? SESSION_NOT_FOUND : failure,
      ...(promptSent ? { promptSent: true } : {}),
      ...(error instanceof Error && "rpcMessage" in error && typeof error.rpcMessage === "string" ? { providerMessage: error.rpcMessage } : {}) };
  } finally { signal.removeEventListener("abort", abort); await client.close(); }
}

const ACP_DEFAULTS_MAX_BYTES = 16 * 1024;
const ACP_DEFAULT_OPTIONS = new Set(["effort", "thought_level"]);
const ACP_KEY = /^[A-Za-z0-9_.:@+\/-]{1,200}$/;
const ACP_RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const acpKey = (value: string) => ACP_KEY.test(value) && !ACP_RESERVED.has(value);
const acpValue = /^[A-Za-z0-9_.:-]{1,100}$/;
const acpDictionary = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
type AcpDefaultOptions = Record<string, string>;
type AcpDefaultsStore = { schemaVersion: 1; entries: Record<string, Record<string, Record<string, AcpDefaultOptions>>> };
const emptyAcpDefaults = (): AcpDefaultsStore => ({ schemaVersion: 1, entries: acpDictionary() });
const acpDefaultsPath = (start: WorkerStart) => start.state ? path.join(start.state, "acp-defaults.json") : undefined;
function loadAcpDefaults(start: WorkerStart): AcpDefaultsStore {
  const file = acpDefaultsPath(start);
  if (!file) return emptyAcpDefaults();
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > ACP_DEFAULTS_MAX_BYTES) return emptyAcpDefaults();
    const raw = readStorageFile(file);
    if (raw.length > ACP_DEFAULTS_MAX_BYTES) return emptyAcpDefaults();
    const value = JSON.parse(raw.toString("utf8")) as unknown;
    if (!record(value) || value.schemaVersion !== 1 || !record(value.entries)) return emptyAcpDefaults();
    const clean = emptyAcpDefaults();
    let toolCount = 0;
    for (const [tool, models] of Object.entries(value.entries)) {
      if (++toolCount > 8 || !acpKey(tool) || !record(models)) return emptyAcpDefaults();
      let modelCount = 0;
      for (const [model, agents] of Object.entries(models)) {
        if (++modelCount > 64 || !acpKey(model) || !record(agents)) return emptyAcpDefaults();
        let agentCount = 0;
        for (const [agent, options] of Object.entries(agents)) {
          if (++agentCount > 16 || !acpKey(agent) || !record(options)) return emptyAcpDefaults();
          const cleanOptions = acpDictionary<string>();
          for (const [id, selected] of Object.entries(options)) {
            if (!ACP_DEFAULT_OPTIONS.has(id) || typeof selected !== "string" || !acpValue.test(selected)) return emptyAcpDefaults();
            cleanOptions[id] = selected;
          }
          const toolEntry = clean.entries[tool] ??= acpDictionary();
          const modelEntry = toolEntry[model] ??= acpDictionary();
          modelEntry[agent] = cleanOptions;
        }
      }
    }
    return clean;
  } catch { return emptyAcpDefaults(); }
}
function acpStoredDefault(store: AcpDefaultsStore, tool: string, model: string, agent: string, id: string): string | undefined {
  if (!acpKey(tool) || !acpKey(model) || !acpKey(agent) || !ACP_DEFAULT_OPTIONS.has(id)) return undefined;
  const value = store.entries[tool]?.[model]?.[agent]?.[id];
  return typeof value === "string" ? value : undefined;
}
function saveAcpDefault(start: WorkerStart, store: AcpDefaultsStore, tool: string, model: string, agent: string, id: string, value: string) {
  const file = acpDefaultsPath(start);
  if (!file || !acpKey(tool) || !acpKey(model) || !acpKey(agent) || !ACP_DEFAULT_OPTIONS.has(id) || !acpValue.test(value)) return;
  const toolEntry = store.entries[tool] ??= acpDictionary();
  const modelEntry = toolEntry[model] ??= acpDictionary();
  const agentEntry = modelEntry[agent] ??= acpDictionary();
  if (agentEntry[id] === value) return;
  agentEntry[id] = value;
  const temporary = path.join(path.dirname(file), `.acp-defaults-${randomUUID()}.tmp`);
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeStorageFile(temporary, JSON.stringify(store));
    replaceStorageFile(temporary, file);
  } catch {
    try { unlinkSync(temporary); } catch { /* The temporary file may not have been created. */ }
    throw new Error(`${start.tool === "antigravity-cli" ? "AGY" : "OPENCODE"}_ACP_DEFAULTS_WRITE_FAILED`);
  }
}

async function openCodeConfigure(client: AcpClient, model: string, effort: string, agent: string, storedDefault?: string, captureDefault?: (value: string) => void) {
  if (client.option("mode")?.options.some((item: RecordValue) => item.value === agent)) await client.setOption("mode", agent);
  else throw new Error("OPENCODE_AGENT_UNAVAILABLE");
  if (!client.option("model")?.options.some((item: RecordValue) => item.value === model)) throw new Error("OPENCODE_MODEL_UNSUPPORTED");
  await client.setOption("model", model);
  const option = client.option("effort");
  const captured = option && typeof option.currentValue === "string" ? option.currentValue : undefined;
  if (captureDefault && captured) captureDefault(captured);
  if (effort !== "none") {
    if (!option?.options.some((item: RecordValue) => item.value === effort)) throw new Error("OPENCODE_EFFORT_UNSUPPORTED");
    await client.setOption("effort", effort);
  } else await resetDefaultOption(client, "effort", captureDefault ? captured : storedDefault);
}

/** Explicitly restore a tool-default select value when the loaded session may carry another one. */
async function resetDefaultOption(client: AcpClient, id: string, storedDefault?: string) {
  const option = client.option(id);
  if (!option || !option.options.length) return;
  // Prefer an explicit default alias, then the snapshot captured for this model/agent, then the
  // first offered option: an upgraded session without a snapshot must not silently keep the old level.
  const fallback = option.options.find((item: RecordValue) => ["default", "none", "auto"].includes(String(item.value)))?.value
    ?? (storedDefault && option.options.some((item: RecordValue) => item.value === storedDefault) ? storedDefault : undefined)
    ?? option.options[0]?.value;
  if (typeof fallback === "string" && option.currentValue !== fallback) await client.setOption(id, fallback);
}

/** Antigravity's selectable base model differs from its availableModels variant slug; effort is a separate option. */
async function antigravityConfigure(client: AcpClient, model: string, effort: string, storedDefault?: string, captureDefault?: (value: string) => void) {
  if (!client.models.includes(model)) throw new Error("AGY_MODEL_UNSUPPORTED");
  const base = client.option("model")?.options.map((entry: RecordValue) => entry.value)
    .filter((value: string) => model === value || model.startsWith(value + "-")).sort((a: string, b: string) => b.length - a.length)[0];
  if (!base) throw new Error("AGY_MODEL_UNSUPPORTED");
  await client.setOption("model", base);
  const option = client.option("thought_level");
  const captured = option && typeof option.currentValue === "string" ? option.currentValue : undefined;
  if (captureDefault && captured) captureDefault(captured);
  const selected = effort !== "none" ? effort : model === base ? undefined : model.slice(base.length + 1);
  if (selected) {
    if (!option?.options.some((item: RecordValue) => item.value === selected)) throw new Error("AGY_EFFORT_UNSUPPORTED");
    await client.setOption("thought_level", selected);
  } else await resetDefaultOption(client, "thought_level", captureDefault ? captured : storedDefault);
  return client.option("thought_level");
}

/** Metadata only: lists Antigravity's models and efforts without sending a prompt. */
async function antigravityCatalog(start: WorkerStart) {
  const client = new AcpClient(start.command, (start.spec as { args: string[] }).args, start.cwd, start.env, async () => ({ allow: false }), "AGY");
  const deadline = setTimeout(() => client.cancel(), 8000);
  try {
    await client.initialize(); await client.open();
    const efforts: Record<string, string[]> = {};
    for (const model of client.models) {
      const option = await antigravityConfigure(client, model, "none");
      efforts[model] = ["none", ...(option?.options.map((item: RecordValue) => item.value) ?? [])];
    }
    await client.close(); client.assertHealthy();
    process.stdout.write(JSON.stringify({ models: client.models, modelReasoningEfforts: efforts }) + "\n");
  } catch (error) { process.stderr.write((error instanceof Error ? error.message : "AGY_FAILED") + "\n"); process.exitCode = 1; }
  finally { clearTimeout(deadline); await client.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write((error instanceof Error ? error.message : "WORKER_FAILED") + "\n", () => process.exit(1)); });
