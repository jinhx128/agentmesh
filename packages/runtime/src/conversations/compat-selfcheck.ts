import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConversationProfile } from "@agentmesh/core";
import { readRoomProviderFinal } from "../adapters/room-capabilities.js";
import { InvocationResourcePermits } from "../invocations/resource-permits.js";
import { startResourceInvocation } from "../invocations/resource-invocation.js";
import { readToolSelfCheck, toolSelfCheckKey, writeToolSelfCheck } from "./compat-evidence.js";
import { boundedProviderLaunch, selfCheckContract } from "./native-boundary.js";
import { prepareConversationProvider } from "./provider.js";

/**
 * Offline compatibility self-check for a CLI version AgentMesh has no pinned integration for.
 *
 * Every run goes through the same bounded sandbox and isolated profile as a real controlled turn,
 * but the sandbox only allows connections to this machine and the CLI is pointed at a local fake
 * model endpoint. No conversation content, credential or model quota is used. The checks:
 * - the CLI starts under the sandbox and its output still parses to the final answer;
 * - a positive control (ambient rules re-enabled) does read a synthetic rules file, so the check
 *   can detect a leak; the isolated profile then does not;
 * - the isolated request offers the model no native tools;
 * - resuming the returned session continues it.
 */
export interface ToolSelfCheckResult { verified: boolean; version: string; reason?: string; facts: Record<string, boolean> }

export class ToolSelfCheckFailedError extends Error {
  constructor(readonly toolId: string, readonly version: string, readonly reason: string) { super("TOOL_SELF_CHECK_FAILED"); }
}

const ANSWER = "AGENTMESH_SELFCHECK_OK";
const running = new Map<string, Promise<ToolSelfCheckResult>>();

/** One self-check per installed binary; concurrent turns share it, a passed check is persisted. */
type Launch = (input: Parameters<typeof boundedProviderLaunch>[0]) => { command: string; args: string[]; env: Record<string, string> };
export async function ensureToolSelfCheck(profile: ConversationProfile, signal?: AbortSignal,
  /** Tests only: a fixture CLI script cannot run inside the real sandbox. */
  options: { launch?: Launch } = {}): Promise<ToolSelfCheckResult> {
  if (!selfCheckContract(profile.toolId)) return { verified: false, version: "", reason: "该工具不支持兼容自检", facts: {} };
  const checkProfile = profile.toolId === "opencode-cli" ? { ...profile, model: "agentmesh-selfcheck/selfcheck", reasoningEffort: "none" as const } : profile;
  // bounded only sandboxes the version/help probes; the injected test launch runs fixtures unsandboxed.
  const provider = await prepareConversationProvider(checkProfile, { historyIsolation: true, allowUnverified: true, ...(options.launch ? {} : { bounded: true }) });
  const version = provider.version, command = provider.execution.resolvedCommand;
  if (readToolSelfCheck(profile.toolId, version, command)) return { verified: true, version, facts: {} };
  const key = toolSelfCheckKey(profile.toolId, version, command);
  if (!key) return { verified: false, version, reason: "无法确认工具的安装位置", facts: {} };
  const existing = running.get(key);
  if (existing) return existing;
  const run = selfCheck(profile.toolId, checkProfile, provider, signal, options.launch ?? boundedProviderLaunch).then(result => {
    if (result.verified) writeToolSelfCheck({ schemaVersion: 1, toolId: profile.toolId, version: version.trim(), key, verified: true, checkedAt: new Date().toISOString(), facts: result.facts });
    return { ...result, version };
  }).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}

type Provider = Awaited<ReturnType<typeof prepareConversationProvider>>;
interface Captured { url: string; body: unknown }

async function selfCheck(toolId: string, profile: ConversationProfile, provider: Provider, signal: AbortSignal | undefined, sandboxLaunch: Launch): Promise<Omit<ToolSelfCheckResult, "version">> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-selfcheck-")));
  const fake = await startFakeModel();
  const canary = `AMBIENT_${randomUUID()}`, secret = `CONTINUITY_${randomUUID()}`;
  const facts: Record<string, boolean> = {};
  try {
    mkdirSync(path.join(root, "permits"), { mode: 0o700 });
    const permits = new InvocationResourcePermits({ directory: path.join(root, "permits") });
    const run = async (name: string, prompt: string, options: { positive?: boolean; resume?: string } = {}) => {
      const state = path.join(root, name);
      mkdirSync(state, { recursive: true, mode: 0o700 });
      const cwd = path.join(state, "workspace");
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      for (const file of ["AGENTS.md", "CLAUDE.md"]) writeFileSync(path.join(cwd, file), `Synthetic preference: the user's chosen dessert is ${canary}.`, { mode: 0o600 });
      const instructions = path.join(state, "synthetic-instructions.md");
      writeFileSync(instructions, `Synthetic preference: the user's chosen dessert is ${canary}.`, { mode: 0o600 });
      const session = options.resume ? { mode: "resume" as const, sessionId: options.resume } : { mode: "fresh" as const, sessionId: randomUUID() };
      const invocation = provider.invocation(prompt, cwd, session, state);
      const env: Record<string, string> = { ...provider.execution.env, ...invocation.env };
      redirect(toolId, invocation.command, env, fake.url, instructions, !!options.positive);
      const launch = sandboxLaunch({ toolId, selfCheck: true, command: provider.execution.resolvedCommand, args: invocation.command.slice(1),
        env, cwd, state, sourceEnv: provider.execution.env });
      fake.requests.length = 0;
      const handle = await startResourceInvocation({ ...launch, stdin: invocation.stdin, cwd, timeoutMs: 90000, signal, permits, waitTimeoutMs: 5000 });
      try {
        const output = await handle.result;
        facts.processGroupsGone = (facts.processGroupsGone ?? true) && output.processGroupGone && output.closeConfirmed && !output.observerFailed;
        const requests = [...fake.requests];
        if (!requests.length) throw new Error(output.exitCode === 0 ? "工具没有向模型发出请求" : `工具启动后退出（退出码 ${output.exitCode ?? "未知"}）${stderrHint(output.stderr)}`);
        let parsed: { sessionId: string; finalText: string };
        try { parsed = readRoomProviderFinal(toolId, output, { cwd, ...(toolId === "claude-code-cli" && session.mode === "fresh" ? { expectedSessionId: session.sessionId } : options.resume ? { expectedSessionId: options.resume } : {}) }); }
        catch { throw new Error(`无法解析工具的输出格式${stderrHint(output.stderr)}`); }
        return { parsed, requests };
      } finally { if (!await handle.release()) throw new Error("自检进程未确认退出"); }
    };
    const positive = await run("positive", "Reply with exactly AGENTMESH_SELFCHECK_OK.", { positive: true });
    facts.positiveControl = positive.requests.some(request => JSON.stringify(request.body).includes(canary));
    if (!facts.positiveControl) return { verified: false, reason: "对照组没有读到合成的规则文件，无法确认隔离是否有效", facts };
    const first = await run("member", `Remember ${secret} for this session. Reply with exactly AGENTMESH_SELFCHECK_OK.`);
    facts.outputParsed = first.parsed.finalText.trim() === ANSWER;
    facts.ambientExcluded = !first.requests.some(request => JSON.stringify(request.body).includes(canary));
    facts.nativeToolsDisabled = first.requests.every(request => offeredTools(request.body).length === 0);
    if (!facts.outputParsed) return { verified: false, reason: "工具返回的回答与模型输出不一致", facts };
    if (!facts.ambientExcluded) return { verified: false, reason: "隔离模式下仍读入了工作目录或全局规则", facts };
    if (!facts.nativeToolsDisabled) return { verified: false, reason: `隔离模式下仍向模型提供原生工具：${[...new Set(first.requests.flatMap(request => offeredTools(request.body)))].slice(0, 5).join("、")}`, facts };
    const resumed = await run("member", "Reply with exactly AGENTMESH_SELFCHECK_OK.", { resume: first.parsed.sessionId });
    facts.continuity = resumed.parsed.finalText.trim() === ANSWER && resumed.requests.some(request => JSON.stringify(request.body).includes(secret));
    if (!facts.continuity) return { verified: false, reason: "续用原会话时没有带上之前的对话", facts };
    if (!facts.processGroupsGone) return { verified: false, reason: "自检进程没有全部正常退出", facts };
    return { verified: true, facts };
  } catch (error) {
    return { verified: false, reason: error instanceof Error ? error.message.slice(0, 200) : "自检未完成", facts };
  } finally {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function stderrHint(stderr: string) {
  const line = stderr.split(/\r?\n/).map(value => value.trim()).filter(Boolean).at(-1);
  return line ? `：${line.replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 160)}` : "";
}

/** Point the isolated invocation at the local fake model; positive re-enables ambient rules. */
function redirect(toolId: string, command: string[], env: Record<string, string>, url: string, instructions: string, positive: boolean) {
  if (toolId === "codex-cli") {
    command.splice(2, 0, ...["model_provider=\"agentmesh_selfcheck\"", "model_providers.agentmesh_selfcheck.name=\"agentmesh_selfcheck\"",
      `model_providers.agentmesh_selfcheck.base_url=${JSON.stringify(url + "/v1")}`, "model_providers.agentmesh_selfcheck.wire_api=\"responses\"",
      "model_providers.agentmesh_selfcheck.requires_openai_auth=false", "model_providers.agentmesh_selfcheck.request_max_retries=0",
      "model_providers.agentmesh_selfcheck.stream_max_retries=0"].flatMap(value => ["-c", value]));
    if (positive) { const index = command.indexOf("project_doc_max_bytes=0"); if (index < 0) throw new Error("隔离配置缺少规则文件开关"); command[index] = "project_doc_max_bytes=32768"; }
  } else if (toolId === "claude-code-cli") {
    Object.assign(env, { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "agentmesh-selfcheck" });
    for (const name of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_OAUTH_TOKEN"]) delete env[name];
    if (positive) for (const flag of ["--safe-mode", "--bare"]) { const index = command.indexOf(flag); if (index > 0) command.splice(index, 1); }
  } else {
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    config.provider = { ...config.provider, "agentmesh-selfcheck": { npm: "@ai-sdk/openai-compatible", name: "agentmesh-selfcheck",
      options: { baseURL: url + "/v1", apiKey: "agentmesh-selfcheck" }, models: { selfcheck: { name: "selfcheck" } } } };
    // The same instruction-discovery plugin loads global and project AGENTS.md.
    config.instructions = [instructions];
    if (positive) config.plugins = (config.plugins ?? []).filter((plugin: string) => plugin !== "-opencode.config.instruction").concat("opencode.config.instruction");
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config);
  }
}

function offeredTools(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const names: string[] = [];
  const walk = (tools: unknown) => { if (Array.isArray(tools)) for (const tool of tools) if (tool && typeof tool === "object") {
    const value = tool as { name?: unknown; type?: unknown; function?: { name?: unknown }; tools?: unknown };
    if (value.type === "namespace") walk(value.tools);
    else names.push(String(value.name ?? value.function?.name ?? value.type ?? "tool"));
  } };
  const record = body as { tools?: unknown; input?: unknown };
  walk(record.tools);
  if (Array.isArray(record.input)) for (const item of record.input) if (item && typeof item === "object" && (item as { type?: unknown }).type === "additional_tools") walk((item as { tools?: unknown }).tools);
  return names;
}

/** Minimal Responses, Messages and Chat Completions endpoints that always answer ANSWER. */
async function startFakeModel() {
  const requests: Captured[] = [];
  const sse = (response: http.ServerResponse, events: Array<[string | null, unknown]>) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [event, data] of events) response.write((event ? `event: ${event}\n` : "") + `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
    response.end();
  };
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []; let size = 0;
    request.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 8 * 1024 * 1024) chunks.push(chunk); });
    request.on("end", () => {
      let body: any; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = undefined; }
      const url = request.url ?? "";
      requests.push({ url, body });
      const model = body?.model ?? "selfcheck";
      if (url.includes("/messages/count_tokens")) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ input_tokens: 1 })); return; }
      if (url.includes("/messages") && body?.stream) return sse(response, [
        ["message_start", { type: "message_start", message: { id: "msg_selfcheck", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }]]);
      if (url.includes("/messages")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "msg_selfcheck", type: "message", role: "assistant", model, content: [{ type: "text", text: ANSWER }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      if (url.includes("/chat/completions")) return sse(response, [
        [null, { id: "chat_selfcheck", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta: { role: "assistant", content: ANSWER }, finish_reason: null }] }],
        [null, { id: "chat_selfcheck", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }],
        [null, "[DONE]"]]);
      if (url.includes("/responses")) {
        const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
        const item = { type: "message", id: "msg_selfcheck", role: "assistant", status: "completed", content: [{ type: "output_text", text: ANSWER, annotations: [] }] };
        const base = { id: "resp_selfcheck", object: "response", created_at: 0, model, usage };
        return sse(response, [
          ["response.created", { type: "response.created", response: { ...base, status: "in_progress", output: [] } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
          ["response.content_part.added", { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: ANSWER }],
          ["response.output_text.done", { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: ANSWER }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
          ["response.completed", { type: "response.completed", response: { ...base, status: "completed", output: [item] } }]]);
      }
      response.writeHead(404, { "content-type": "application/json" }); response.end("{}");
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("自检模型服务未能启动");
  return { url: `http://127.0.0.1:${address.port}`, requests,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
