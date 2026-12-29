import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { ConversationToolCall } from "@agentmesh/core";
import { conversationImageMime, MAX_CONVERSATION_IMAGE_BYTES, type ConversationImage } from "../image-input.js";
import type { ApprovalRequest, QuestionAnswer, QuestionItem, QuestionRequest } from "./protocol.js";
import { acpContextUsage, acpUsage, type AcpContext } from "./usage.js";

const MAX_BYTES = 8 * 1024 * 1024;
type RecordValue = Record<string, any>;
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);

/** Only a message whose subject is the missing resource itself proves it is gone. */
const RESOURCE_PARAMETER = new Set(["id", "sessionid", "threadid", "session_id", "thread_id", "token", "access_token", "refresh_token",
  "credential", "credentials", "auth", "secret", "key", "model", "option", "options", "metadata", "params", "parameter"]);
const RESOURCE_TOKEN = String.raw`(?:["'\`][^"'\`]{1,200}["'\`]|[A-Za-z0-9_.:-]{2,200})`;
function resourceId(value: string, expectedId?: string): boolean {
  const quoted = /^["'`]/.test(value);
  const raw = quoted ? value.slice(1, -1) : value;
  if (!raw || RESOURCE_PARAMETER.has(raw.toLowerCase())) return false;
  if (expectedId) return raw === expectedId;
  // Unquoted IDs are concrete identifiers; prose nouns and single words are not.
  return quoted || /\d/.test(raw) || (/^[A-Za-z0-9_-]{8,200}$/.test(raw) && raw.includes("_"));
}
export function missingResource(message: string, kinds: readonly string[], prefixes: string, expectedId?: string): boolean {
  // An "Invalid params" diagnostic describes the caller's request, never proof that the named
  // session is gone, even when its details span multiple lines.
  if (/invalid\s+params?\b/i.test(message)) return false;
  const noun = `(?:${kinds.join("|")})`;
  const prefix = new RegExp(`^(?:${prefixes})\\s*[:;-]?\\s*`, "i");
  const bare = new RegExp(`^(?:the\\s+)?(?:missing|unknown)\\s+${noun}$`, "i");
  const noSuch = new RegExp(`^no\\s+such\\s+${noun}$`, "i");
  const verbFirst = new RegExp(`^\\s+(?:was\\s+|is\\s+)?(?:not\\s+found|does\\s+not\\s+exist|missing|unknown)(?:\\s*[:=]?\\s*(${RESOURCE_TOKEN}))?\\s*$`, "i");
  const idFirst = new RegExp(`^\\s+(${RESOURCE_TOKEN})\\s+(?:was\\s+|is\\s+)?(?:not\\s+found|does\\s+not\\s+exist|missing|unknown)\\s*$`, "i");
  const head = new RegExp(`^(?:the\\s+)?${noun}\\b(.*)$`, "i");
  return message.split(/[\n;]+|(?<=\.)\s+/).map(segment => segment.trim().replace(/[.!?]+$/, "")).filter(Boolean).some(segment => {
    if (/^invalid\s+params\b/i.test(segment)) return false;
    const lead = segment.replace(prefix, "").trim();
    if (/^invalid\s+params\b/i.test(lead)) return false;
    if (bare.test(lead) || noSuch.test(lead)) return true;
    const match = head.exec(lead);
    if (!match) return false;
    const rest = match[1];
    if (/^\s+id\b/i.test(rest)) return false;
    const verb = verbFirst.exec(rest);
    if (verb) return verb[1] === undefined || resourceId(verb[1], expectedId);
    const id = idFirst.exec(rest);
    return !!id && resourceId(id[1], expectedId);
  });
}
export function sessionMissing(message: string, expectedId?: string): boolean {
  return missingResource(message, ["session", "conversation"], "error|agent error|load failed|session load failed", expectedId);
}

/** How the client answers the CLI's permission questions: the person decides, or the level does. */
export type AcpPermissionAnswer = (request: ApprovalRequest & { toolKind: string }) => Promise<{ allow: boolean; message?: string }>;

/**
 * A line-delimited JSON-RPC client for an agent's own `acp` command (Antigravity, OpenCode). The
 * agent uses its own tools; the client offers no file or terminal access and only answers
 * `session/request_permission`. The agent process inherits the worker's process group, so the
 * runner's invocation stays the authority for cancellation and exit.
 */
export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { method: string; resolve: (value: RecordValue) => void; reject: (error: Error) => void }>();
  private serial = 0;
  private bytes = 0;
  private failure: Error | undefined;
  private closing = false;
  private shutdownSignal: NodeJS.Signals | undefined;
  private active = false;
  sessionId = "";
  private text = "";
  /** The agent's latest `usage_update` of this turn: the last model step's token total and window. */
  private contextUsage: AcpContext | undefined;
  options: RecordValue[] = [];
  models: string[] = [];
  /** The member's tool calls this turn, by ACP tool call ID. */
  private readonly calls = new Map<string, { kind: string; title: string; status: string; denied?: boolean }>();
  /** The person declined something this turn; some agents stop the turn when that happens. */
  declined: { title: string; message?: string } | undefined;
  imageInput = false;
  agentInfo: RecordValue = {};
  loadSession = false;
  private readonly closed: Promise<void>;
  constructor(command: string, args: string[], private readonly cwd: string, env: NodeJS.ProcessEnv, private readonly answer: AcpPermissionAnswer, private readonly failurePrefix = "ACP",
    /** Asks the person the agent's questions (ACP form elicitation); without it the client offers no forms. */
    private readonly ask?: (request: QuestionRequest) => Promise<QuestionAnswer>,
    private readonly onToolStart?: (tool: { kind: ConversationToolCall["kind"]; title: string }) => void) {
    this.child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.closed = new Promise(resolve => this.child.once("close", (code, signal) => {
      if (!this.closing || code !== 0 && (!signal || signal !== this.shutdownSignal)) this.fail(`${this.failurePrefix}_ACP_CLOSED`);
      resolve();
    }));
    this.child.on("error", () => this.fail(`${this.failurePrefix}_ACP_SPAWN_FAILED`));
    this.child.stdin.on("error", () => { if (!this.closing) this.fail(`${this.failurePrefix}_ACP_STDIN_FAILED`); });
    this.child.stderr.on("data", data => { this.bytes += data.length; if (this.bytes > MAX_BYTES) this.fail(`${this.failurePrefix}_ACP_OUTPUT_OVERFLOW`); });
    this.child.stdout.on("data", data => { this.bytes += data.length; if (this.bytes > MAX_BYTES) this.fail(`${this.failurePrefix}_ACP_OUTPUT_OVERFLOW`); });
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", line => this.receive(line));
  }
  private fail(code: string) {
    this.failure ??= new Error(code);
    for (const request of this.pending.values()) request.reject(this.failure);
    this.pending.clear();
    this.child.kill("SIGTERM");
  }
  private send(message: RecordValue) {
    if (!this.child.stdin.writable) throw new Error(`${this.failurePrefix}_ACP_CLOSED`);
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  private receive(line: string) {
    try {
      const message = JSON.parse(line);
      if (!record(message) || message.jsonrpc !== "2.0") throw new Error();
      if (typeof message.method === "string") {
        if (message.id !== undefined) {
          if (message.method === "session/request_permission") { void this.permission(message.id, message.params); return; }
          if (message.method === "elicitation/create" && this.ask) { void this.elicit(message.id, message.params); return; }
          // File and terminal access through the client is not offered.
          this.send({ id: message.id, error: { code: -32601, message: "Not supported by this client" } });
          return;
        }
        if (message.method !== "session/update") return;
        const params = message.params, update = params?.update;
        if (!record(params) || !record(update) || typeof update.sessionUpdate !== "string") throw new Error();
        if (this.sessionId && params.sessionId !== this.sessionId) return;
        if (this.active && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) return this.recordTool(update);
        if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) this.options = update.configOptions;
        if (update.sessionUpdate === "usage_update") { const context = acpContextUsage(update); if (context) this.contextUsage = context; }
        if (this.active && update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") this.text += update.content.text;
        return;
      }
      if (!Number.isSafeInteger(message.id) || !this.pending.has(message.id)) throw new Error();
      const pending = this.pending.get(message.id)!; this.pending.delete(message.id);
      if (message.error) {
        const rpcMessage = typeof message.error.message === "string" ? message.error.message : "";
        const auth = message.error.code === -32000 && /Authentication required/i.test(rpcMessage);
        const missing = pending.method === "session/load" && sessionMissing(rpcMessage, this.sessionId);
        const code = auth ? "PROVIDER_AUTH_REQUIRED"
          : pending.method === "session/load" ? missing ? `${this.failurePrefix}_ACP_SESSION_NOT_FOUND` : `${this.failurePrefix}_ACP_LOAD_FAILED`
          : `${this.failurePrefix}_ACP_PROVIDER_ERROR`;
        pending.reject(Object.assign(new Error(code), { rpcMessage: typeof message.error.message === "string" ? message.error.message : undefined }));
      }
      else if (record(message.result)) pending.resolve(message.result);
      else pending.reject(new Error(`${this.failurePrefix}_ACP_INVALID_RESULT`));
    } catch { this.fail(`${this.failurePrefix}_ACP_PROTOCOL_INVALID`); }
  }
  private async permission(id: unknown, params: RecordValue) {
    const options = Array.isArray(params?.options) ? params.options : [];
    const call = record(params?.toolCall) ? params.toolCall : {};
    const toolKind = String(call.kind ?? "other"), toolCallId = String(call.toolCallId ?? "");
    const command = typeof call.rawInput?.command === "string" ? call.rawInput.command : undefined;
    const path = Array.isArray(call.locations) && typeof call.locations[0]?.path === "string" ? call.locations[0].path : undefined;
    const title = String(command ?? (toolKind === "edit" || toolKind === "delete" || toolKind === "move" ? path ?? call.title : call.title) ?? toolKind);
    let decision: { allow: boolean; message?: string };
    try {
      decision = await this.answer({ id: `acp-${toolCallId || ++this.serial}`, toolKind,
        kind: toolKind === "execute" ? "command" : ["edit", "delete", "move"].includes(toolKind) ? "edit" : "other", title: title.slice(0, 2000),
        ...(command && path ? { detail: `目录：${path}` } : {}) });
    } catch { decision = { allow: false }; }
    if (!decision.allow) {
      this.declined = { title, ...(decision.message ? { message: decision.message } : {}) };
      if (toolCallId) { const known = this.calls.get(toolCallId); if (known) known.denied = true; else this.calls.set(toolCallId, { kind: toolKind, title, status: "failed", denied: true }); }
    }
    // "Always" options would persist the rule in the agent's own project config; only one-off answers are given.
    const choice = options.find((option: RecordValue) => option?.kind === (decision.allow ? "allow_once" : "reject_once"));
    try { this.send({ id, result: { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } } }); } catch { /* The agent went away. */ }
  }
  /** A form the agent wants filled: each string property is a question; a `<key>_custom` property is its free-text answer. */
  private async elicit(id: unknown, params: RecordValue) {
    const schema = record(params?.requestedSchema) ? params.requestedSchema : {}, properties: RecordValue = record(schema.properties) ? schema.properties : {};
    const keys = Object.keys(properties).filter(key => !key.endsWith("_custom")).slice(0, 10);
    if (params?.mode === "url" || !keys.length) { try { this.send({ id, result: { action: "decline" } }); } catch { /* Closed. */ } return; }
    const choices = (field: RecordValue): { value: string; label: string; description?: string }[] => {
      const list = Array.isArray(field.oneOf) ? field.oneOf : Array.isArray(field.anyOf) ? field.anyOf : Array.isArray(field.items?.oneOf) ? field.items.oneOf : Array.isArray(field.items?.anyOf) ? field.items.anyOf : [];
      if (list.length) return list.flatMap((item: RecordValue) => typeof item?.const === "string" ? [{ value: item.const, label: String(item.title ?? item.const), ...(item.description ? { description: String(item.description) } : {}) }] : []);
      const values = Array.isArray(field.enum) ? field.enum : Array.isArray(field.items?.enum) ? field.items.enum : [];
      return values.filter((value: unknown) => typeof value === "string").map((value: string) => ({ value, label: value }));
    };
    const fields = keys.map(key => ({ key, field: record(properties[key]) ? properties[key] : {} }));
    const values = new Map<string, Map<string, string>>();
    const items: QuestionItem[] = fields.map(({ key, field }) => {
      const options = choices(field); values.set(key, new Map(options.map(option => [option.label, option.value])));
      return { id: key, header: String(field.title ?? ""), question: String(field.description ?? field.title ?? key), options: options.map(({ label, description }) => ({ label, ...(description ? { description } : {}) })),
        multiple: field.type === "array" && options.length > 1, other: !options.length || `${key}_custom` in properties, secret: field.format === "password" || field.writeOnly === true };
    });
    let result: QuestionAnswer;
    try { result = await this.ask!({ id: `acp-q-${String(params.toolCallId ?? ++this.serial)}`, questions: items }); }
    catch { result = { action: "expire", answers: {} }; }
    // Skipping declines the form; an unanswered one is cancelled.
    let reply: RecordValue = { action: result.action === "skip" ? "decline" : "cancel" };
    if (result.action === "submit") {
      const content: RecordValue = {};
      for (const item of items) {
        if (item.secret) continue;
        const chosen = result.answers[item.id] ?? [], known = values.get(item.id)!;
        const picked = chosen.filter(answer => known.has(answer)).map(answer => known.get(answer)!), typed = chosen.filter(answer => !known.has(answer));
        if (item.multiple) { if (picked.length) content[item.id] = picked; }
        else if (picked.length) content[item.id] = picked[0];
        if (typed.length) { if (`${item.id}_custom` in properties) content[`${item.id}_custom`] = typed.join(", "); else if (!picked.length) content[item.id] = typed.join(", "); }
      }
      reply = { action: "accept", content };
    }
    try { this.send({ id, result: reply }); } catch { /* The agent went away. */ }
  }
  private recordTool(update: RecordValue) {
    const id = String(update.toolCallId ?? ""); if (!id) return;
    const previous = this.calls.get(id);
    if (!previous && this.calls.size >= 200) return;
    const command = typeof update.rawInput?.command === "string" ? update.rawInput.command : undefined;
    const title = command ?? (typeof update.title === "string" && update.title ? update.title : previous?.title ?? String(update.kind ?? "tool"));
    const rawKind = String(update.kind ?? previous?.kind ?? "other");
    if (!previous) this.onToolStart?.({ kind: rawKind === "execute" ? "command" : ["edit", "delete", "move"].includes(rawKind) ? "edit" : rawKind === "read" ? "read" : rawKind === "search" ? "search" : rawKind === "fetch" ? "web" : "other", title: title.slice(0, 300) });
    this.calls.set(id, { kind: rawKind, title, status: String(update.status ?? previous?.status ?? "pending"), denied: previous?.denied });
  }
  tools(): ConversationToolCall[] {
    const kind = (value: string): ConversationToolCall["kind"] => value === "execute" ? "command" : ["edit", "delete", "move"].includes(value) ? "edit" : value === "read" ? "read"
      : value === "search" ? "search" : value === "fetch" ? "web" : "other";
    return [...this.calls.values()].map(call => ({ kind: kind(call.kind), title: call.title.slice(0, 300),
      status: call.denied ? "denied" : call.status === "completed" ? "succeeded" : "failed" }));
  }
  async call(method: string, params: RecordValue): Promise<RecordValue> {
    if (this.failure) throw this.failure;
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try { this.send({ id, method, params }); } catch { this.fail(`${this.failurePrefix}_ACP_CLOSED`); }
    });
  }
  async initialize() {
    // Forms are offered only when someone can answer them.
    const result = await this.call("initialize", { protocolVersion: 1, clientCapabilities: this.ask ? { elicitation: { form: {} } } : {}, clientInfo: { name: "AgentMesh", version: "1.0.3" } });
    if (result.protocolVersion !== 1) throw new Error(`${this.failurePrefix}_ACP_UNSUPPORTED`);
    this.agentInfo = record(result.agentInfo) ? result.agentInfo : {};
    this.loadSession = result.agentCapabilities?.loadSession === true;
    this.imageInput = result.agentCapabilities?.promptCapabilities?.image === true;
    return result;
  }
  async open(session?: { mode: "fresh" | "resume"; sessionId: string }): Promise<RecordValue & { sessionId: string }> {
    if (session && (!["fresh", "resume"].includes(session.mode) || !/^[A-Za-z0-9_-]{8,200}$/.test(session.sessionId))) throw new Error(`${this.failurePrefix}_ACP_SESSION_INVALID`);
    const resume = session?.mode === "resume";
    if (resume && !this.loadSession) throw new Error(`${this.failurePrefix}_ACP_UNSUPPORTED`);
    if (resume) this.sessionId = session.sessionId;
    const value = await this.call(resume ? "session/load" : "session/new", { cwd: this.cwd, mcpServers: [], ...(resume ? { sessionId: this.sessionId } : {}) });
    if (!resume) {
      if (typeof value.sessionId !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(value.sessionId)) throw new Error(`${this.failurePrefix}_ACP_SESSION_INVALID`);
      this.sessionId = value.sessionId;
    } else if (value.sessionId !== undefined && value.sessionId !== this.sessionId) throw new Error(`${this.failurePrefix}_ACP_SESSION_MISMATCH`);
    if (Array.isArray(value.configOptions)) this.options = value.configOptions;
    this.models = Array.isArray(value.models?.availableModels) ? value.models.availableModels.map((entry: RecordValue) => entry?.modelId).filter((id: unknown) => typeof id === "string") : [];
    return { ...value, sessionId: this.sessionId };
  }
  option(id: string): RecordValue | undefined {
    const option = this.options.find(option => option?.id === id && option.type === "select");
    return option && Array.isArray(option.options) && option.options.every((item: RecordValue) => typeof item?.value === "string") ? option : undefined;
  }
  async setOption(id: string, value: string) {
    const changed = await this.call("session/set_config_option", { sessionId: this.sessionId, configId: id, value });
    if (!Array.isArray(changed.configOptions)) throw new Error(`${this.failurePrefix}_ACP_CONFIG_INVALID`);
    this.options = changed.configOptions;
    if (this.option(id)?.currentValue !== value) throw new Error(`${this.failurePrefix}_ACP_CONFIG_NOT_APPLIED`);
  }
  /** One prompt turn; returns the stop reason and the agent's text for this turn. */
  async prompt(prompt: string, images: ConversationImage[] = []) {
    if (images.length && !this.imageInput) throw new Error("IMAGE_INPUT_UNSUPPORTED");
    if (images.length > 8 || images.some(image => typeof image.data !== "string" || Buffer.byteLength(image.data, "base64") > MAX_CONVERSATION_IMAGE_BYTES
      || conversationImageMime(Buffer.from(image.data, "base64")) !== image.mimeType)) throw new Error("IMAGE_INPUT_INVALID");
    this.text = ""; this.active = true; this.contextUsage = undefined;
    try {
      const result = await this.call("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: prompt }, ...images.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType }))] });
      if (this.failure) throw this.failure;
      const usage = acpUsage(result.usage && typeof result.usage === "object" ? result.usage as Record<string, unknown> : undefined, this.contextUsage);
      return { stopReason: String(result.stopReason ?? ""), text: this.text, ...(usage ? { usage } : {}) };
    } finally { this.active = false; }
  }
  cancel() {
    if (this.sessionId && this.child.stdin.writable) try { this.send({ method: "session/cancel", params: { sessionId: this.sessionId } }); } catch { /* Already closed. */ }
    for (const request of this.pending.values()) request.reject(new Error(`${this.failurePrefix}_ACP_CANCELLED`));
    this.pending.clear();
    this.failure ??= new Error(`${this.failurePrefix}_ACP_CANCELLED`);
  }
  assertHealthy() { if (this.failure) throw this.failure; }
  async close() {
    if (this.closing) return this.closed;
    this.closing = true;
    this.child.stdin.end();
    const stop = (signal: NodeJS.Signals) => { if (this.child.kill(signal)) this.shutdownSignal = signal; };
    const graceful = setTimeout(() => stop("SIGTERM"), 300);
    const forced = setTimeout(() => stop("SIGKILL"), 1500);
    await this.closed;
    clearTimeout(graceful); clearTimeout(forced);
  }
}
