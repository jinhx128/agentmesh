import { readFileSync } from "node:fs";
import path from "node:path";

import type {
  AdapterPlugin,
  AdapterPluginAgentConfig,
  AdapterPluginInvocation,
  AdapterPluginResultOutput,
} from "./plugin.js";
import type { ContextLevel } from "@agentmesh/core";
import { contextLevelInvocation } from "./context-level.js";
import { lookupRuntimeAdapter } from "./registry.js";
import type { AdapterSessionDirective, AdapterStructuredResult } from "./session.js";
import type { UsageOutputFormat } from "../calls/usage.js";
import { isNativeImageAttachment, type AdapterAttachment } from "../attachments.js";
import { certifyReadOnlyInvocation, readOnlyInvocationArgs, sanitizeReadOnlyArgs, type ReadOnlyCertificate } from "./read-only.js";

export interface AdapterInvocationAgent {
  id: string;
  adapter: string;
  command: string;
  args: string[];
  env?: string[];
  model?: string;
  reasoning_effort?: string;
  prompt_file_arg?: string;
  prompt_arg?: string;
  output_file_arg?: string;
  stdin?: boolean;
  /** Context amount to load from the provider CLI. Absent uses the full default. */
  context_level?: ContextLevel;
}

export interface AdapterInvocationOptions {
  prompt?: string;
  collectUsage?: boolean;
  promptFile?: string;
  outputFile?: string;
  workspace?: string;
  attachments?: AdapterAttachment[];
  readOnly?: boolean;
}

export interface PreparedAdapterInvocation {
  adapterId: string;
  command: string[];
  env?: Record<string, string>;
  stdin?: string;
  outputFile?: string;
  captureStdout: boolean;
  nonInteractive: boolean;
  usageOutputFormat?: UsageOutputFormat;
  /** Present only for certified read-only lane invocations. */
  readOnlyCertificate?: ReadOnlyCertificate;
}

export function prepareAdapterPluginSessionInvocation(
  plugin: AdapterPlugin,
  agent: AdapterPluginAgentConfig,
  options: AdapterInvocationOptions,
  session: AdapterSessionDirective,
): AdapterPluginInvocation {
  if (
    plugin.capabilities.supports_resume === true &&
    plugin.capabilities.supports_structured_session_id === true &&
    plugin.buildSessionInvocation &&
    plugin.parseStructuredSessionResult
  ) {
    return plugin.buildSessionInvocation({ ...options, agent, session });
  }
  return plugin.buildInvocation({ ...options, agent });
}

/**
 * Prepares the narrow V1 structured session invocation supported by the
 * capability matrix. Adapters without both verified capabilities always use
 * their existing fresh invocation, even when a caller supplies a resume ID.
 */
export function prepareAdapterSessionInvocation(
  agent: AdapterInvocationAgent,
  options: AdapterInvocationOptions,
  session: AdapterSessionDirective,
): PreparedAdapterInvocation {
  if (options.readOnly) throw new Error("read-only invocations cannot resume provider sessions");
  const adapter = lookupRuntimeAdapter(agent.adapter);
  if (
    adapter.capabilities.supports_resume !== true
    || adapter.capabilities.supports_structured_session_id !== true
  ) {
    return prepareAdapterInvocation(agent, options);
  }
  const prompt = readPrompt(options.promptFile, options.prompt);
  const agentEnv = prepareAdapterEnvironment(agent);
  const restriction = contextLevelInvocation(adapter.id, agent.context_level ?? "full", agent.args, agentEnv, options.workspace);
  const command = sessionCommand(agent, prompt, session, options.workspace, restriction.args, agent.context_level ?? "full", options.attachments);
  const env = Object.keys(restriction.env).length ? { ...agentEnv, ...restriction.env } : agentEnv;
  return {
    adapterId: adapter.id,
    command,
    env,
    stdin: adapter.id === "codex-cli" ? prompt : undefined,
    captureStdout: true,
    nonInteractive: true,
  };
}

/**
 * Parses only the documented structured output of a matrix-verified adapter.
 * It intentionally never consults provider state or guesses a session ID from
 * free text.
 */
export function parseAdapterStructuredSessionResult(
  adapterIdOrAlias: string,
  output: AdapterPluginResultOutput,
): AdapterStructuredResult {
  const adapter = lookupRuntimeAdapter(adapterIdOrAlias);
  if (
    adapter.capabilities.supports_resume !== true
    || adapter.capabilities.supports_structured_session_id !== true
  ) {
    return invalidStructuredOutput("adapter does not support structured session output");
  }
  const providerFailure = structuredProviderFailure(adapter.id, output);
  if (providerFailure) {
    return { outputText: "", failure: providerFailure };
  }
  const records = parseStructuredJsonLines(output.stdout);
  if (!records) {
    return invalidStructuredOutput("provider produced invalid structured session output");
  }
  if (adapter.id === "claude-code-cli") {
    return parseClaudeStructuredSessionResult(records);
  }
  if (adapter.id === "codex-cli") {
    return parseCodexStructuredSessionResult(records);
  }
  if (adapter.id === "opencode-cli") {
    return parseOpenCodeStructuredSessionResult(records);
  }
  if (adapter.id === "antigravity-cli") {
    return parseAntigravityStructuredSessionResult(records);
  }
  return invalidStructuredOutput("adapter does not support structured session output");
}

export function prepareAdapterInvocation(
  agent: AdapterInvocationAgent,
  options: AdapterInvocationOptions,
): PreparedAdapterInvocation {
  const metadata = lookupRuntimeAdapter(agent.adapter);
  const agentEnv = prepareAdapterEnvironment(agent);
  const effectiveOptions = options.readOnly ? { ...options, outputFile: undefined } : options;
  const effectiveAgent = options.readOnly ? { ...agent, args: sanitizeReadOnlyArgs(metadata.id, agent.args) } : agent;
  if (options.readOnly && metadata.id === "command") throw new Error("command adapter has no read-only invocation profile");
  const restriction = contextLevelInvocation(metadata.id, effectiveAgent.context_level ?? "full", effectiveAgent.args, agentEnv, options.workspace);
  const prepared =
    metadata.id === "command"
      ? prepareCommandInvocation(effectiveAgent, effectiveOptions)
      : prepareAiCliInvocation(effectiveAgent, metadata.id, effectiveOptions, restriction.args, effectiveAgent.context_level ?? "full");
  if (effectiveAgent.output_file_arg && effectiveOptions.outputFile && !options.readOnly) {
    prepared.command.push(effectiveAgent.output_file_arg, effectiveOptions.outputFile);
    // Custom file-output contracts cannot be reinterpreted as structured events.
    prepared.usageOutputFormat = undefined;
  }
  const env = Object.keys(restriction.env).length ? { ...agentEnv, ...restriction.env } : agentEnv;
  const readOnlyCertificate = options.readOnly
    ? certifyReadOnlyInvocation(metadata.id, prepared.command, effectiveAgent.context_level ?? "full")
    : undefined;
  return {
    adapterId: metadata.id,
    command: prepared.command,
    env,
    stdin: prepared.stdin,
    outputFile: effectiveOptions.outputFile,
    captureStdout: Boolean(options.outputFile && !agent.output_file_arg),
    nonInteractive: metadata.capabilities.supports_non_interactive === true,
    ...(prepared.usageOutputFormat ? { usageOutputFormat: prepared.usageOutputFormat } : {}),
    ...(readOnlyCertificate ? { readOnlyCertificate } : {}),
  };
}

export function prepareAdapterEnvironment(
  agent: AdapterInvocationAgent,
): Record<string, string> | undefined {
  if (!agent.env?.length) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const entry of agent.env) {
    const separatorIndex = entry.indexOf("=");
    const key = separatorIndex === -1 ? "" : entry.slice(0, separatorIndex);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(
        `agent ${agent.id}: env entries must be KEY=value strings with shell-compatible keys`,
      );
    }
    env[key] = entry.slice(separatorIndex + 1);
  }
  return env;
}

const MAX_SAFE_PROMPT_ARG_BYTES = 120 * 1024;

function assertPromptArgSize(prompt: string, adapterId: string): void {
  const bytes = Buffer.byteLength(prompt, "utf-8");
  if (bytes > MAX_SAFE_PROMPT_ARG_BYTES) {
    throw new Error(`prompt exceeds safe command argument limit for ${adapterId}: ${bytes} bytes (max ${MAX_SAFE_PROMPT_ARG_BYTES} bytes)`);
  }
}

function prepareCommandInvocation(
  agent: AdapterInvocationAgent,
  options: AdapterInvocationOptions,
): { command: string[]; stdin?: string; usageOutputFormat?: UsageOutputFormat } {
  const command = [agent.command, ...agent.args];
  let stdin: string | undefined;
  if (agent.prompt_file_arg && options.promptFile) {
    command.push(agent.prompt_file_arg, options.promptFile);
  } else if (agent.prompt_arg) {
    const prompt = readPrompt(options.promptFile, options.prompt);
    assertPromptArgSize(prompt, "command");
    command.push(agent.prompt_arg, prompt);
  } else if (agent.stdin) {
    stdin = readPrompt(options.promptFile, options.prompt);
  } else if (options.promptFile || options.prompt !== undefined) {
    stdin = readPrompt(options.promptFile, options.prompt);
  }
  return { command, stdin };
}

/**
 * A one-shot call cannot edit its workspace, and the CLI's default tool set costs about 81k
 * characters of tool definitions on every request. List only the built-in tools a call uses;
 * an explicit `--tools` in the agent's own args stays the caller's decision.
 */
const CALL_CLAUDE_TOOLS = "Read,Bash,WebSearch,WebFetch";
function claudeCallTools(args: string[], contextLevel: "full" | "skills" | "lean"): string[] {
  return args.some(arg => arg === "--tools" || arg.startsWith("--tools=")) ? [] : ["--tools", contextLevel === "lean" ? CALL_CLAUDE_TOOLS : `${CALL_CLAUDE_TOOLS},Skill`];
}

function prepareAiCliInvocation(
  agent: AdapterInvocationAgent,
  adapterId: string,
  options: AdapterInvocationOptions,
  contextArgs: string[],
  contextLevel: "full" | "skills" | "lean",
): { command: string[]; stdin?: string; usageOutputFormat?: UsageOutputFormat } {
  if (adapterId !== "antigravity-cli" && !agent.model) {
    throw new Error(`agent ${agent.id}: model is required for ${adapterId}`);
  }
  const command = [agent.command, ...agent.args, ...modelArgs(adapterId, agent), ...contextArgs];
  if (adapterId === "claude-code-cli" && !options.readOnly) command.push(...claudeCallTools(agent.args, contextLevel));
  let usageOutputFormat: UsageOutputFormat | undefined;
  if (options.collectUsage === false) {
    // Callers explicitly opting out keep the original plain-text contract.
  } else if (adapterId === "codex-cli" && !agent.args.includes("--json")) {
    command.push("--json");
    usageOutputFormat = "codex-jsonl";
  } else if (adapterId === "claude-code-cli" && !agent.args.some(arg => arg === "--output-format" || arg.startsWith("--output-format="))) {
    command.push("--output-format", "stream-json", "--verbose");
    usageOutputFormat = "claude-stream-json";
  } else if (adapterId === "opencode-cli" && !agent.args.some(arg => arg === "--format" || arg.startsWith("--format="))) {
    command.push("--format", "json");
    usageOutputFormat = "opencode-json";
  }
  if (options.readOnly) command.push(...readOnlyInvocationArgs(adapterId, contextLevel));
  appendNativeAttachmentArgs(adapterId, command, options.attachments, true);
  const prompt = readPrompt(options.promptFile, options.prompt);
  if (adapterId === "antigravity-cli") {
    assertPromptArgSize(prompt, adapterId);
    command.push("-p", prompt);
    return { command, usageOutputFormat };
  }
  if (adapterId === "opencode-cli") {
    assertPromptArgSize(prompt, adapterId);
    command.push(prompt);
    return { command, usageOutputFormat };
  }
  if (adapterId === "codex-cli") {
    command.push("-");
  }
  return { command, stdin: prompt, usageOutputFormat };
}

function sessionCommand(
  agent: AdapterInvocationAgent,
  prompt: string,
  session: AdapterSessionDirective,
  workspace: string | undefined,
  contextArgs: string[],
  contextLevel: "full" | "skills" | "lean",
  attachments?: AdapterAttachment[],
): string[] {
  if (agent.adapter === "claude-code-cli") {
    return [
      agent.command,
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "plan",
      "--no-chrome",
      ...["--tools", contextLevel === "lean" ? CALL_CLAUDE_TOOLS : `${CALL_CLAUDE_TOOLS},Skill`],
      ...contextArgs,
      ...modelArgs(agent.adapter, agent),
      ...(session.mode === "resume" ? ["--resume", session.providerSessionId] : []),
      prompt,
    ];
  }
  if (agent.adapter === "codex-cli") {
    const command = [
      agent.command,
      "exec",
      ...(session.mode === "resume" ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      ...(session.mode === "fresh" ? ["--sandbox", "read-only", "-C", workspace ?? process.cwd()] : []),
      ...modelArgs(agent.adapter, agent),
      ...contextArgs,
      ...(session.mode === "resume" ? [session.providerSessionId] : []),
    ];
    appendNativeAttachmentArgs("codex-cli", command, attachments, false);
    command.push("-");
    return command;
  }
  if (agent.adapter === "opencode-cli") {
    // opencode 2.x has no --pure/--dir and starts in the process cwd; isolation comes from the environment.
    const command = [
      agent.command,
      "run",
      "--format",
      "json",
      "--agent",
      "plan",
      ...modelArgs(agent.adapter, agent),
      ...(session.mode === "resume" ? ["--session", session.providerSessionId] : []),
    ];
    appendNativeAttachmentArgs("opencode-cli", command, attachments, false);
    assertPromptArgSize(prompt, agent.adapter);
    command.push(prompt);
    return command;
  }
  if (agent.adapter === "antigravity-cli") {
    assertPromptArgSize(prompt, agent.adapter);
    return [agent.command, ...agent.args, ...modelArgs(agent.adapter, agent), "--output-format", "stream-json",
      ...(session.mode === "resume" ? ["--conversation", session.providerSessionId] : []), "-p", prompt];
  }
  throw new Error(`adapter ${agent.adapter} has no verified structured session invocation`);
}

/** Pass files through the provider's own attachment flag where the CLI supports it. */
function appendNativeAttachmentArgs(
  adapterId: string,
  command: string[],
  attachments: AdapterAttachment[] | undefined,
  claudeAddDir: boolean,
): void {
  if (!attachments?.length) return;
  if (adapterId === "codex-cli") {
    for (const attachment of attachments) {
      if (isNativeImageAttachment(attachment.mime_type)) command.push("-i", attachment.path);
    }
    return;
  }
  if (adapterId === "opencode-cli") {
    for (const attachment of attachments) {
      if (isNativeImageAttachment(attachment.mime_type)) command.push("--file", attachment.path);
    }
    return;
  }
  if (adapterId === "claude-code-cli" && claudeAddDir) {
    const directories = [...new Set(attachments.map(attachment => path.dirname(attachment.path)))];
    if (directories.length) command.push("--add-dir", ...directories);
  }
}

function parseClaudeStructuredSessionResult(records: Record<string, unknown>[]): AdapterStructuredResult {
  if (records.length !== 3) {
    return invalidStructuredOutput("provider produced an incomplete structured session lifecycle");
  }
  const [init, assistant, result] = records;
  if (
    init.type !== "system"
    || init.subtype !== "init"
    || assistant.type !== "assistant"
    || !isRecord(assistant.message)
    || result.type !== "result"
    || result.subtype !== "success"
    || result.is_error !== false
    || typeof result.result !== "string"
  ) {
    return invalidStructuredOutput("provider produced an unrecognized structured session lifecycle");
  }
  const sessionId = structuredSessionId(init, "session_id");
  const assistantSessionId = structuredSessionId(assistant, "session_id");
  const resultSessionId = structuredSessionId(result, "session_id");
  if (
    !sessionId
    || assistantSessionId !== sessionId
    || resultSessionId !== sessionId
  ) {
    return invalidStructuredOutput("provider produced an invalid structured session ID");
  }
  return { providerSessionId: sessionId, outputText: result.result };
}

function parseOpenCodeStructuredSessionResult(records: Record<string, unknown>[]): AdapterStructuredResult {
  const starts = records.filter((record) => record.type === "step_start");
  const finishes = records.filter((record) => record.type === "step_finish");
  const texts = records.filter((record) => record.type === "text");
  const finish = records.at(-1);
  const sessionIds = records.map((record) => structuredSessionId(record, "sessionID"));
  const sessionId = sessionIds[0];
  let activeStep = false;
  const orderedLifecycle = records.every((record) => {
    if (record.type === "step_start") {
      if (activeStep) return false;
      activeStep = true;
      return true;
    }
    if (record.type === "text") return activeStep;
    if (record.type === "step_finish") {
      if (!activeStep) return false;
      activeStep = false;
      return true;
    }
    return false;
  });
  if (
    !sessionId
    || sessionIds.some((value) => value !== sessionId)
    || !orderedLifecycle
    || activeStep
    || starts.length < 1
    || starts.some((record) => !isRecord(record.part))
    || texts.length < 1
    || texts.some((record) => !isRecord(record.part) || record.part.type !== "text" || typeof record.part.text !== "string")
    || finishes.length < 1
    || !finish
    || finish.type !== "step_finish"
    || !isRecord(finish.part)
    || finish.part.reason !== "stop"
  ) {
    return invalidStructuredOutput("provider produced an invalid structured session ID");
  }
  const outputText = texts.map((record) => (record.part as { text: string }).text).join("\n");
  if (!outputText.trim()) {
    return invalidStructuredOutput("provider produced no final text");
  }
  return { providerSessionId: sessionId, outputText };
}

function parseAntigravityStructuredSessionResult(records: Record<string, unknown>[]): AdapterStructuredResult {
  const init = records[0], result = records.at(-1);
  if (records.length < 2 || init?.event !== "init" || result?.event !== "result"
    || records.filter(row => row.event === "init").length !== 1 || records.filter(row => row.event === "result").length !== 1
    || !isRecord(init.init) || typeof init.init.cwd !== "string" || !path.isAbsolute(init.init.cwd)
    || !Array.isArray(init.init.tools)
    || typeof init.conversation_id !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(init.conversation_id)
    || !isRecord(result.result) || result.result.status !== "SUCCESS"
    || result.result.conversation_id !== init.conversation_id
    || typeof result.result.response !== "string" || !result.result.response.trim()
    || records.some(row => row.conversation_id !== undefined && row.conversation_id !== init.conversation_id)) {
    return invalidStructuredOutput("provider produced an invalid Antigravity session lifecycle");
  }
  return { providerSessionId: init.conversation_id, outputText: result.result.response };
}

function parseCodexStructuredSessionResult(records: Record<string, unknown>[]): AdapterStructuredResult {
  const starts = records.filter((record) => record.type === "thread.started");
  const completions = records.filter((record) => record.type === "turn.completed");
  const allMessages = records.filter((record) => {
    const item = record.item;
    return record.type === "item.completed" && isRecord(item) && item.type === "agent_message";
  });
  // Codex 0.172 can emit a whitespace-only commentary item before the answer. It carries
  // no content; drop it unless it is the last message, which must stay a real answer.
  const messages = allMessages.filter((record, index) => index === allMessages.length - 1
    || !isRecord(record.item) || typeof record.item.text !== "string" || record.item.text.trim() !== "" || record.item.phase === "final_answer");
  const start = starts[0];
  const message = messages.at(-1);
  // Codex exec emits commentary and the final answer as separate agent_message items.
  // Only take the last one from a single completed turn, never a partial or replayed item.
  if (messages.length > 1) {
    const turns = records.filter(record => record.type === "turn.started");
    const ids = new Set<string>();
    if (turns.length !== 1 || records.indexOf(start!) >= records.indexOf(turns[0]!)
      || records.indexOf(messages[0]!) <= records.indexOf(turns[0]!) || records.at(-2) !== message) {
      return invalidStructuredOutput("provider produced an invalid structured session lifecycle");
    }
    for (const frame of messages) {
      const item = frame.item;
      if (!isRecord(item) || typeof item.id !== "string" || !item.id || ids.has(item.id)
        || typeof item.text !== "string" || !item.text.trim()
        || (item.phase != null && item.phase !== (frame === message ? "final_answer" : "commentary"))) {
        return invalidStructuredOutput("provider produced an invalid structured session lifecycle");
      }
      ids.add(item.id);
    }
  }
  const completion = completions[0];
  const sessionId = start ? structuredSessionId(start, "thread_id") : undefined;
  if (
    starts.length !== 1
    || !sessionId
    || !message
    || !isRecord(message.item)
    || (message.item.phase != null && message.item.phase !== "final_answer")
    || typeof message.item.text !== "string"
    || !message.item.text.trim()
    || completion === undefined
    || completions.length !== 1
    || records.some((record) => record.type === "turn.failed")
    || records.at(-1) !== completion
  ) {
    return invalidStructuredOutput("provider produced an invalid structured session lifecycle");
  }
  return { providerSessionId: sessionId, outputText: message.item.text };
}

function structuredProviderFailure(
  adapterId: string,
  output: AdapterPluginResultOutput,
): AdapterStructuredResult["failure"] | undefined {
  if (output.timedOut === true) {
    return { classification: "timeout", message: "provider session invocation timed out", retryable: true };
  }
  if (output.exitCode === 0) {
    return undefined;
  }
  // Only the adapter-owned diagnostic channel participates in action routing;
  // stdout may contain arbitrary provider/model content.
  const evidence = output.stderr ?? "";
  if (
    (adapterId === "claude-code-cli" && /No conversation found with session ID:/i.test(evidence))
    || (adapterId === "codex-cli" && /(?:thread|session|conversation) not found/i.test(evidence))
    || (adapterId === "opencode-cli" && /Error:\s*Session not found/i.test(evidence))
    || (adapterId === "antigravity-cli" && /AGY_ACP_SESSION_UNAVAILABLE/.test(evidence))
  ) {
    return {
      classification: "session_not_found",
      message: "provider session was not found",
      retryable: false,
    };
  }
  if (/auth(?:entication)?|login|unauthori[sz]ed|forbidden|api[ _-]?key/i.test(evidence)) {
    return { classification: "auth_required", message: "provider authentication is required", retryable: false };
  }
  if (/rate limit|too many requests|\b429\b/i.test(evidence)) {
    return { classification: "rate_limited", message: "provider is rate limited", retryable: true };
  }
  if (/provider busy|server busy|service unavailable/i.test(evidence)) {
    return { classification: "provider_busy", message: "provider is busy", retryable: true };
  }
  if (/network|connection|dns|socket|econn/i.test(evidence)) {
    return { classification: "unknown", message: "provider network request failed", retryable: true };
  }
  return invalidStructuredOutput("provider did not return a valid structured session result").failure;
}

function parseStructuredJsonLines(value: string | undefined): Record<string, unknown>[] | undefined {
  if (!value || !value.trim()) {
    return undefined;
  }
  const lines = value.split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (lines.length === 0 || lines.some((line) => !line.trim())) {
    return undefined;
  }
  try {
    const records = lines.map((line) => JSON.parse(line) as unknown);
    return records.every(isRecord) ? records : undefined;
  } catch {
    return undefined;
  }
}

function structuredSessionId(
  record: Record<string, unknown>,
  field: "session_id" | "sessionID" | "thread_id",
): string | null | undefined {
  if (!Object.hasOwn(record, field)) {
    return undefined;
  }
  const value = record[field];
  return typeof value === "string" && value.trim() ? value : null;
}

function invalidStructuredOutput(message: string): AdapterStructuredResult {
  return {
    outputText: "",
    failure: { classification: "invalid_output", message, retryable: false },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelArgs(adapterId: string, agent: AdapterInvocationAgent): string[] {
  const model = agent.model ?? "";
  const effort = agent.reasoning_effort ?? "none";
  if (adapterId === "codex-cli") {
    return effort === "none"
      ? ["-m", model]
      : ["-m", model, "-c", `model_reasoning_effort=${JSON.stringify(effort)}`];
  }
  if (adapterId === "claude-code-cli") {
    return effort === "none" ? ["--model", model] : ["--model", model, "--effort", effort];
  }
  if (adapterId === "antigravity-cli") {
    return [...(model && model !== "current" ? ["--model", model] : []), ...(effort !== "none" ? ["--effort", effort] : [])];
  }
  if (adapterId === "opencode-cli") {
    // opencode 2.x selects the variant inside the model id ("provider/model#variant"); it has no --variant flag.
    const variant = effort === "none" || !model ? "" : `#${effort === "xhigh" ? "max" : effort}`;
    return ["--model", `${model}${variant}`];
  }
  return [];
}

function readPrompt(promptFile: string | undefined, prompt: string | undefined): string {
  if (promptFile) {
    return readFileSync(promptFile, { encoding: "utf-8" });
  }
  return prompt ?? "";
}
