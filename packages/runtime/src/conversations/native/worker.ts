import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ConversationToolCall } from "@agentmesh/core";
import { replaceStorageFile, writeStorageFile, readStorageFile } from "../../fs/transactions.js";
import { AcpClient, missingResource } from "./acp-client.js";
import { claudeOutcome } from "./events.js";
import type { ApprovalRequest, QuestionItem, QuestionRequest, WorkerStart } from "./protocol.js";
import { short, WorkerChannel } from "./worker-io.js";
import { addAcpPrompt, claudeCallUsage, claudeResultUsage, claudeTurnSpend, CodexMeter, noteClaudeCall, unknownSpend, withContextWindow, type ClaudeAttempt, type CodexUpdate, type NativeUsage } from "./usage.js";

type RecordValue = Record<string, any>;
/** Resuming failed because the CLI no longer has the member's session. */
const SESSION_NOT_FOUND = "SESSION_NOT_FOUND";
const threadMissing = (message: string, expectedId?: string) => missingResource(message, ["thread", "conversation"], "error|agent error|resume failed|thread resume failed", expectedId);
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
interface Final { sessionId?: string; text: string; tools: ConversationToolCall[]; failure?: string; providerMessage?: string; promptSent?: boolean;
  usage?: NativeUsage }

/** The member's process: drives the CLI's own embedding interface and reports in the runner's line protocol. */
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
  if (final.providerMessage) channel.emit({ event: "rpc_error", message: final.providerMessage.slice(0, 65536) });
  channel.emit({ event: "agentmesh.outcome", ...(final.sessionId ? { sessionId: final.sessionId } : {}), text: final.text, tools: final.tools.slice(0, 200),
    ...(final.usage ? { usage: final.usage } : {}), ...(final.failure ? { failure: final.failure } : controller.signal.aborted ? { failure: "CANCELLED" } : {}),
    ...(final.promptSent ? { promptSent: true } : {}) });
  // stdin stays open for answers, which would keep the process alive; leave once the result is flushed.
  process.stdout.write("", () => process.exit(final.failure || controller.signal.aborted ? 1 : 0));
}

/* ---------------- Codex: `codex app-server` (JSON-RPC over stdio) ---------------- */

async function runCodex(start: WorkerStart, channel: WorkerChannel, decide: (request: ApprovalRequest, automatic: boolean) => Promise<{ allow: boolean; message?: string }>, signal: AbortSignal): Promise<Final> {
  const spec = start.spec as { config: string[]; sandbox: string; approvalPolicy: string };
  const child = spawn(start.command, ["app-server", ...spec.config.flatMap(value => ["-c", value])], { cwd: start.cwd, env: start.env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, { resolve: (value: RecordValue) => void; reject: (error: Error) => void }>();
  let serial = 0, threadId = "", turnId = "", turnRequest = 0, text = "", failure: string | undefined, providerMessage: string | undefined, usage: Final["usage"], promptSent = false;
  // A new thread starts at zero; a resumed one replays its previous snapshot before this turn begins, which becomes the baseline.
  const meter = new CodexMeter(start.session.mode !== "resume");
  const tools: ConversationToolCall[] = [], changes = new Map<string, string[]>(), open = new Map<string, string>(), openQuestions = new Map<string, string>();
  let completed = false, finished!: () => void; const done = new Promise<void>(resolve => finished = resolve);
  const publish = (updates: CodexUpdate[]) => {
    for (const update of updates) {
      usage = update.spendUnknown ? unknownSpend(update.usage) : update.usage;
      channel.emit({ event: "agentmesh.usage", usage: update.spendUnknown ? { ...update.usage, spendUnknown: true } : update.usage });
    }
  };
  const send = (message: RecordValue) => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };
  const call = (method: string, params: RecordValue) => new Promise<RecordValue>((resolve, reject) => { const id = ++serial; pending.set(id, { resolve, reject }); send({ id, method, params }); });
  const closed = new Promise<void>(resolve => child.once("close", () => {
    for (const request of pending.values()) request.reject(new Error("CODEX_APP_SERVER_CLOSED"));
    pending.clear(); if (!completed && !signal.aborted) failure ??= "CODEX_APP_SERVER_CLOSED"; finished(); resolve();
  }));
  child.on("error", () => { failure ??= "CODEX_APP_SERVER_SPAWN_FAILED"; });
  let stderr = ""; child.stderr.on("data", data => { if (stderr.length < 64 * 1024) stderr += data; });
  const answer = async (id: unknown, method: string, params: RecordValue) => {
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
      if (message.id === turnRequest && record(message.result) && record(message.result.turn)) { const answered = String(message.result.turn.id ?? ""); if (answered) turnId = answered; publish(meter.identify(answered)); }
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
        const item = record(params.item) ? params.item : {};
        if (item.type === "fileChange" && Array.isArray(item.changes)) changes.set(String(item.id), item.changes.map((change: RecordValue) => String(change?.path ?? "")).filter(Boolean));
        if (message.method === "item/completed") collectCodexItem(item, tools, value => { text = value; });
        break;
      }
      case "turn/completed": {
        const turn = record(params.turn) ? params.turn : {};
        if (turn.status === "failed") { failure = "CODEX_TURN_FAILED"; providerMessage = String(turn.error?.message ?? ""); }
        else if (turn.status === "interrupted" && !signal.aborted) failure = "CODEX_TURN_INTERRUPTED";
        completed = true; finished(); break;
      }
      case "turn/started": {
        // Everything Codex reports from here on belongs to this turn; what came before is a replay of an earlier one.
        { const started = String(params.turn?.id ?? ""); turnId ||= started; publish(meter.begin(started)); } break;
      }
      case "thread/tokenUsage/updated": {
        // Codex reports both the last call and a thread-wide total. Resuming a thread replays the previous
        // turn's snapshot before this turn starts, so the spend is how far the total moves past that snapshot.
        const info = record(params.tokenUsage) ? params.tokenUsage : record(params.token_usage) ? params.token_usage : undefined;
        publish(meter.report(typeof params.turnId === "string" ? params.turnId : undefined, info));
        break;
      }
      case "error": if (params.willRetry !== true && typeof params.error?.message === "string") providerMessage = params.error.message; break;
    }
  });
  const abort = () => { if (threadId && turnId) send({ id: ++serial, method: "turn/interrupt", params: { threadId, turnId } }); setTimeout(() => child.kill("SIGTERM"), 1500).unref(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await call("initialize", { clientInfo: { name: "agentmesh", title: "AgentMesh", version: "1.0.3" } });
    send({ method: "initialized" });
    const settings = { cwd: start.cwd, model: start.model, approvalPolicy: spec.approvalPolicy, sandbox: spec.sandbox };
    let opened: RecordValue;
    if (start.session.mode === "resume") {
      try { opened = await call("thread/resume", { threadId: start.session.sessionId, ...settings }); }
      catch (error) {
        const message = error instanceof Error && "rpcMessage" in error ? String((error as { rpcMessage?: unknown }).rpcMessage ?? "") : "";
        if (!/model/i.test(message) && threadMissing(message, start.session.sessionId)) throw Object.assign(new Error(SESSION_NOT_FOUND), { rpcMessage: message });
        throw error;
      }
    } else opened = await call("thread/start", settings);
    threadId = String(opened.thread?.id ?? "");
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(threadId)) throw new Error("CODEX_THREAD_INVALID");
    if (start.session.mode === "resume" && threadId !== start.session.sessionId) throw new Error("CODEX_THREAD_MISMATCH");
    channel.emit({ event: "agentmesh.session", sessionId: threadId });
    const input = [{ type: "text", text: start.prompt }, ...(start.images ?? []).map(image => ({ type: "image", url: `data:${image.mimeType};base64,${image.data}` }))];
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
  return { ...(threadId ? { sessionId: threadId } : {}), text, tools, ...(usage ? { usage } : {}), ...(failure ? { failure } : {}), ...(providerMessage ? { providerMessage } : {}), ...(promptSent ? { promptSent: true } : {}) };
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
  const spec = start.spec as { permissionMode: "plan" | "acceptEdits" | "bypassPermissions" | "default"; settings: string; tools: string[]; allowedTools: string[];
    disallowedTools: string[]; extraArgs: Record<string, string | null> };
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
    allowedTools: spec.allowedTools, disallowedTools: spec.disallowedTools, tools: spec.tools, settings: spec.settings,
    settingSources: ["user", "project", "local"], strictMcpConfig: true, mcpServers: {}, extraArgs: spec.extraArgs,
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
    if (spent) outcome.usage = { ...outcome.usage, inputTokens: outcome.usage?.inputTokens ?? spent.inputTokens, ...(spent.spentInputTokens !== undefined ? { spentInputTokens: spent.spentInputTokens } : {}), ...(spent.spentOutputTokens !== undefined ? { spentOutputTokens: spent.spentOutputTokens } : {}) };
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
  }, prefix, request => channel.askQuestions(request, signal));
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
