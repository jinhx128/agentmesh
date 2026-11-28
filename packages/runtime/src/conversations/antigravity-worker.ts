import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { conversationImageMime, MAX_CONVERSATION_IMAGE_BYTES, type ConversationImage } from "./image-input.js";

const MAX_BYTES = 8 * 1024 * 1024;
type RecordValue = Record<string, any>;
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);

/** Line-delimited JSON-RPC client. The child inherits the invocation's process
 * group, so resource-invocation remains the authority for cancellation/exit. */
export class AntigravityAcp {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { method: string; resolve: (value: RecordValue) => void; reject: (error: Error) => void }>();
  private serial = 0;
  private bytes = 0;
  private failure: Error | undefined;
  private closing = false;
  private shutdownSignal: NodeJS.Signals | undefined;
  private active = false;
  private sessionId = "";
  private text = "";
  private options: RecordValue[] = [];
  private models: string[] = [];
  private imageInput = false;
  private readonly closed: Promise<void>;
  constructor(command: string, home: string, private readonly cwd: string) {
    this.child = spawn(command, ["acp", "--gemini-dir", home, "--app-data-dir", "agentmesh", "--agent", "agentmesh",
      "--include-default-customizations=false", "--disable-telemetry"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.closed = new Promise(resolve => this.child.once("close", (code, signal) => {
      if (!this.closing || code !== 0 && (!signal || signal !== this.shutdownSignal)) this.fail("AGY_ACP_CLOSED");
      resolve();
    }));
    this.child.on("error", () => this.fail("AGY_ACP_SPAWN_FAILED"));
    this.child.stdin.on("error", () => { if (!this.closing) this.fail("AGY_ACP_STDIN_FAILED"); });
    this.child.stderr.on("data", data => { this.bytes += data.length; if (this.bytes > MAX_BYTES) this.fail("AGY_ACP_OUTPUT_OVERFLOW"); });
    this.child.stdout.on("data", data => { this.bytes += data.length; if (this.bytes > MAX_BYTES) this.fail("AGY_ACP_OUTPUT_OVERFLOW"); });
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", line => this.receive(line));
  }
  private fail(code: string) {
    this.failure ??= new Error(code);
    for (const request of this.pending.values()) request.reject(this.failure);
    this.pending.clear();
    this.child.kill("SIGTERM");
  }
  private send(message: RecordValue) {
    if (!this.child.stdin.writable) throw new Error("AGY_ACP_CLOSED");
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  private receive(line: string) {
    try {
      const message = JSON.parse(line);
      if (!record(message) || message.jsonrpc !== "2.0") throw new Error();
      if (typeof message.method === "string") {
        // Clients never grant native file/terminal/permission access.
        if (message.id !== undefined) {
          this.send({ id: message.id, error: { code: -32601, message: "Native tools are unavailable" } });
          return this.fail("AGY_ACP_NATIVE_REQUEST_DENIED");
        }
        if (message.method !== "session/update") return this.fail("AGY_ACP_NOTIFICATION_UNSUPPORTED");
        const params = message.params, update = params?.update;
        if (!record(params) || !record(update) || typeof update.sessionUpdate !== "string") throw new Error();
        if (this.sessionId && params.sessionId !== this.sessionId) return this.fail("AGY_ACP_SESSION_MISMATCH");
        if (/tool|permission|terminal|file/i.test(update.sessionUpdate)) return this.fail("AGY_ACP_NATIVE_ACTIVITY_DENIED");
        if (update.sessionUpdate === "config_option_update") {
          if (!Array.isArray(update.configOptions)) throw new Error();
          this.options = update.configOptions;
        }
        if (this.active && update.sessionUpdate === "agent_message_chunk") {
          if (update.content?.type !== "text" || typeof update.content.text !== "string") throw new Error();
          this.text += update.content.text;
        }
        return;
      }
      if (!Number.isSafeInteger(message.id) || !this.pending.has(message.id)) throw new Error();
      const pending = this.pending.get(message.id)!; this.pending.delete(message.id);
      if (message.error) {
        const code = message.error.code === -32000 && message.error.message === "Authentication required"
          ? "PROVIDER_AUTH_REQUIRED" : pending.method === "session/load" ? "AGY_ACP_SESSION_UNAVAILABLE" : "AGY_ACP_PROVIDER_ERROR";
        pending.reject(Object.assign(new Error(code), { rpcMessage: typeof message.error.message === "string" ? message.error.message : undefined }));
      }
      else if (record(message.result)) pending.resolve(message.result);
      else pending.reject(new Error("AGY_ACP_INVALID_RESULT"));
    } catch { this.fail("AGY_ACP_PROTOCOL_INVALID"); }
  }
  async call(method: string, params: RecordValue): Promise<RecordValue> {
    if (this.failure) throw this.failure;
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try { this.send({ id, method, params }); } catch { this.fail("AGY_ACP_CLOSED"); }
    });
  }
  async initialize() {
    const result = await this.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "AgentMesh", version: "0.3.5" } });
    if (result.protocolVersion !== 1 || result.agentCapabilities?.loadSession !== true || result.agentInfo?.version !== "1.5.5") throw new Error("AGY_ACP_UNSUPPORTED");
    this.imageInput = result.agentCapabilities?.promptCapabilities?.image === true;
  }
  async open(session?: { mode: "fresh" | "resume"; sessionId: string }): Promise<RecordValue & { sessionId: string }> {
    if (session && (!["fresh", "resume"].includes(session.mode) || !/^[A-Za-z0-9_-]{8,200}$/.test(session.sessionId))) throw new Error("AGY_ACP_SESSION_INVALID");
    const resume = session?.mode === "resume";
    if (resume) this.sessionId = session.sessionId;
    const value = await this.call(resume ? "session/load" : "session/new", { cwd: this.cwd, mcpServers: [], ...(resume ? { sessionId: this.sessionId } : {}) });
    if (!resume) {
      if (typeof value.sessionId !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(value.sessionId)) throw new Error("AGY_ACP_SESSION_INVALID");
      this.sessionId = value.sessionId;
    } else if (value.sessionId !== undefined && value.sessionId !== this.sessionId) throw new Error("AGY_ACP_SESSION_MISMATCH");
    if (!Array.isArray(value.configOptions) || !Array.isArray(value.models?.availableModels)) throw new Error("AGY_ACP_CATALOG_INVALID");
    this.options = value.configOptions;
    this.models = value.models.availableModels.map((entry: RecordValue) => entry?.modelId);
    if (!this.models.length || this.models.length > 500 || this.models.some(id => typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/.test(id))) throw new Error("AGY_ACP_CATALOG_INVALID");
    return { ...value, sessionId: this.sessionId };
  }
  async configure(model: string, effort: string) {
    if (!this.models.includes(model)) throw new Error("AGY_MODEL_UNSUPPORTED");
    const base = this.option("model")?.options.map((entry: RecordValue) => entry.value)
      .filter((value: string) => model === value || model.startsWith(value + "-")).sort((a: string, b: string) => b.length - a.length)[0];
    if (!base) throw new Error("AGY_MODEL_UNSUPPORTED");
    // ACP's selectable base model differs from its availableModels variant slug.
    // Use the synchronous config receipt; set_model notifications arrive later.
    await this.setOption("model", base);
    const option = this.option("thought_level");
    const selected = effort !== "none" ? effort : model === base ? undefined : model.slice(base.length + 1);
    if (selected) {
      if (!option?.options.some((item: RecordValue) => item.value === selected)) throw new Error("AGY_EFFORT_UNSUPPORTED");
      await this.setOption("thought_level", selected);
    }
    return this.option("thought_level");
  }
  private option(id: string): RecordValue | undefined {
    const option = this.options.find(option => option?.id === id && option.type === "select");
    return option && Array.isArray(option.options) && option.options.every((item: RecordValue) => typeof item?.value === "string") ? option : undefined;
  }
  private async setOption(id: string, value: string) {
    const changed = await this.call("session/set_config_option", { sessionId: this.sessionId, configId: id, value });
    if (!Array.isArray(changed.configOptions)) throw new Error("AGY_ACP_CONFIG_INVALID");
    this.options = changed.configOptions;
    if (this.option(id)?.currentValue !== value) throw new Error("AGY_ACP_CONFIG_NOT_APPLIED");
  }
  async catalog() {
    const efforts: Record<string, string[]> = {};
    for (const model of this.models) {
      const option = await this.configure(model, "none");
      efforts[model] = ["none", ...(option?.options.map((item: RecordValue) => item.value) ?? [])];
    }
    return { models: this.models, modelReasoningEfforts: efforts };
  }
  async prompt(prompt: string, images: ConversationImage[] = []) {
    if (images.length && !this.imageInput) throw new Error("AGY_IMAGE_INPUT_UNSUPPORTED");
    if (images.length > 8 || images.some(image => typeof image.data !== "string" || Buffer.byteLength(image.data, "base64") > MAX_CONVERSATION_IMAGE_BYTES
      || conversationImageMime(Buffer.from(image.data, "base64")) !== image.mimeType)) throw new Error("AGY_IMAGE_INPUT_INVALID");
    this.text = ""; this.active = true;
    const result = await this.call("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: prompt }, ...images.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType }))] });
    this.active = false;
    if (this.failure) throw this.failure;
    if (result.stopReason !== "end_turn" || !this.text.trim()) throw new Error("AGY_ACP_INCOMPLETE_TURN");
    return { sessionId: this.sessionId, text: this.text };
  }
  cancel() {
    if (this.sessionId && this.child.stdin.writable) this.send({ method: "session/cancel", params: { sessionId: this.sessionId } });
    for (const request of this.pending.values()) request.reject(new Error("AGY_ACP_CANCELLED"));
    this.pending.clear();
    this.failure ??= new Error("AGY_ACP_CANCELLED");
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

async function main() {
  let bytes = 0, input = "";
  for await (const data of process.stdin) { bytes += data.length; if (bytes > 24 * 1024 * 1024) throw new Error("AGY_INPUT_OVERFLOW"); input += data; }
  const options = JSON.parse(input);
  if (!record(options) || !["command", "home", "cwd"].every(key => typeof options[key] === "string")
    || options.mode !== "catalog" && !["model", "effort", "prompt"].every(key => typeof options[key] === "string")) throw new Error("AGY_INPUT_INVALID");
  const client = new AntigravityAcp(options.command, options.home, options.cwd);
  let cancelled = false;
  const cancel = () => { cancelled = true; client.cancel(); };
  process.on("SIGTERM", cancel); process.on("SIGINT", cancel);
  const deadline = setTimeout(() => { cancelled = true; client.cancel(); }, options.mode === "catalog" ? 8000 : 140000);
  try {
    await client.initialize(); const session = await client.open(options.session);
    if (options.mode === "catalog") {
      const catalog = await client.catalog();
      await client.close(); client.assertHealthy();
      process.stdout.write(JSON.stringify(catalog) + "\n"); return;
    }
    const available = session.models?.availableModels;
    if (Array.isArray(available) && !available.some((entry: RecordValue) => entry.modelId === options.model)) throw new Error("AGY_MODEL_UNSUPPORTED");
    await client.configure(options.model, options.effort);
    // Preserve the verified native identity even when the first prompt is cancelled.
    process.stdout.write(JSON.stringify({ event: "init", conversation_id: session.sessionId, init: { cwd: options.cwd, tools: [], model: options.model } }) + "\n");
    const final = await client.prompt(options.prompt, options.images);
    await client.close(); client.assertHealthy();
    if (cancelled) throw new Error("AGY_ACP_CANCELLED");
    // Complete the normalized lifecycle. No final is emitted for RPC errors,
    // denied tools, incomplete turns, mismatched IDs or cancelled invocations.
    process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: final.sessionId, status: "SUCCESS", response: final.text } }) + "\n");
  } catch (error) {
    if (options.mode !== "catalog" && error instanceof Error && "rpcMessage" in error && typeof error.rpcMessage === "string" && error.rpcMessage.length <= 65536) {
      process.stdout.write(JSON.stringify({ event: "rpc_error", message: error.rpcMessage }) + "\n");
    }
    throw error;
  } finally {
    clearTimeout(deadline); await client.close(); process.off("SIGTERM", cancel); process.off("SIGINT", cancel);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write((error instanceof Error ? error.message : "AGY_FAILED") + "\n"); process.exitCode = 1; });
