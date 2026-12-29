import { readFileSync } from "node:fs";
import path from "node:path";
import { CONTEXT_LEVELS, type ContextLevel } from "@agentmesh/core";

import {
  AgentCallError,
  agentCallOutputFromError,
  loadAgents,
  resolveAgent,
  runAgentCallAsync,
} from "@agentmesh/runtime/src/adapters.js";
import {
  assertAgentMeshWorkspace,
  completeCallRecord,
  createCallRecord,
  updateCallPrompt,
  validateWorkspaceOutputPath,
  type CallRecordStatus,
} from "@agentmesh/runtime/src/calls/history.js";
import { buildAttachmentsDocument, invocationAttachments, validateAttachmentInputs } from "@agentmesh/runtime/src/attachments.js";
import { optionValue, optionValues, hasOptionWithoutValue } from "../flags.js";
import { recordCliWorkspaceActivity } from "../workspace-activity.js";

export async function call(args: string[], configPath?: string): Promise<number> {
  const agentName = optionValue(args, "--agent");
  if (!agentName) {
    console.error("usage: agentmesh call --agent <agent-id> [--prompt <text>] [--prompt-file <path>] [--file <path> ...] [--attachment <id> ...] [--output-file <path>] [--timeout-secs <n>] [--title <title>] [--comparison-group <id>] [--context full|skills|lean] [--json] [--stderr summary|full]");
    return 2;
  }
  if (agentName === "current") {
    throw new Error(
      "current is host-only and cannot be invoked with agentmesh call; use flow prompt and flow attach on a run stage so the current entrance agent writes an artifact.",
    );
  }
  const json = args.includes("--json");
  const stderrMode = optionValue(args, "--stderr") ?? "summary";
  if (stderrMode !== "summary" && stderrMode !== "full") {
    console.error("--stderr must be summary or full");
    return 2;
  }
  const contextRaw = optionValue(args, "--context");
  if (contextRaw !== undefined && !(CONTEXT_LEVELS as readonly string[]).includes(contextRaw)) {
    console.error("--context must be one of: full, skills, lean");
    return 2;
  }
  const requestedContext = contextRaw as ContextLevel | undefined;
  const outputFile = optionValue(args, "--output-file");
  assertAgentMeshWorkspace(process.cwd());
  if (outputFile) {
    validateWorkspaceOutputPath(process.cwd(), outputFile);
  }

  const agents = loadAgents(configPath);
  const agent = resolveAgent(agents, agentName);
  const contextLevel = requestedContext ?? agent.context_level ?? "full";
  const prompt = optionValue(args, "--prompt");
  const promptFile = optionValue(args, "--prompt-file");
  const attachmentFiles = optionValues(args, "--file");
  const attachmentIds = optionValues(args, "--attachment");
  if (hasOptionWithoutValue(args, "--file")) {
    console.error("--file requires a path");
    return 2;
  }
  if (hasOptionWithoutValue(args, "--attachment")) {
    console.error("--attachment requires a handle");
    return 2;
  }
  if (attachmentFiles.length || attachmentIds.length) {
    try {
      validateAttachmentInputs(attachmentFiles, attachmentIds, process.cwd());
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  const created = createCallRecord({
    workspace: process.cwd(),
    cwd: process.cwd(),
    agentId: agent.id,
    adapter: agent.adapter,
    model: agent.model ?? null,
    title: optionValue(args, "--title"),
    promptSource: promptFile ? "file" : prompt === undefined ? "unknown" : "inline",
    promptContent: promptFile
      ? readFileSync(promptFile, { encoding: "utf-8" })
      : prompt,
    comparisonGroupId: optionValue(args, "--comparison-group"),
    contextLevel,
    attachmentFiles,
    attachmentIds,
  });
  recordCliWorkspaceActivity(process.cwd());
  let invocationPrompt = prompt, invocationPromptFile = promptFile;
  const stagedAttachments = created.record.attachments;
  if (stagedAttachments?.length) {
    const base = promptFile ? readFileSync(promptFile, { encoding: "utf-8" }) : prompt ?? "";
    const document = await buildAttachmentsDocument(stagedAttachments, created.callDir, process.cwd());
    invocationPrompt = base.trim() ? `${base.trimEnd()}\n\n${document}` : document;
    updateCallPrompt(created, invocationPrompt);
    invocationPromptFile = path.join(created.callDir, "prompt.md");
  }
  const attachments = invocationAttachments(stagedAttachments, created.callDir);

  try {
    const result = await runAgentCallAsync({
      configPath,
      agentName,
      prompt: invocationPrompt,
      promptFile: invocationPromptFile,
      outputFile,
      timeoutSecs: optionalNumber(args, "--timeout-secs"),
      contextLevel: requestedContext,
      ...(attachments.length ? { attachments } : {}),
    });
    const stderr = providerStderr(result.stderr, stderrMode, result.exitCode !== 0, created?.record.id);
    writeCapturedOutput(json ? undefined : result.stdout, json ? undefined : stderr.text, outputFile);
    let completed: ReturnType<typeof completeCallRecord> | undefined;
    if (created) {
      const status: CallRecordStatus = result.exitCode === 0 ? "success" : "failed";
      completed = completeCallRecord(created, {
        status,
        result,
        outputFile,
        errorKind: status === "success" ? "none" : "adapter_error",
      });
    }
    if (json) {
      console.log(JSON.stringify({
        schema_version: 2,
        call_id: completed?.id ?? null,
        status: completed?.status ?? (result.exitCode === 0 ? "success" : "failed"),
        result_status: completed?.result_status ?? null,
        exit_code: result.exitCode,
        output: result.stdout ?? "",
        context_level: completed?.context_level ?? contextLevel,
        usage: completed?.usage ?? result.usage ?? null,
        attachments: completed?.attachments ?? stagedAttachments ?? [],
        ...stderr.json,
      }));
    }
    return result.exitCode;
  } catch (error) {
    const output = agentCallOutputFromError(error);
    const stderr = providerStderr(output?.stderr, stderrMode, true, created?.record.id);
    writeCapturedOutput(json ? undefined : output?.stdout, json ? undefined : stderr.text, outputFile);
    let completed: ReturnType<typeof completeCallRecord> | undefined;
    if (created) {
      const timedOut = error instanceof AgentCallError && error.timedOut;
      completed = completeCallRecord(created, {
        status: timedOut ? "timeout" : "failed",
        stdout: output?.stdout,
        stderr: output?.stderr,
        outputFile,
        usage: output?.usage ?? null,
        errorKind: timedOut ? "timeout" : "adapter_error",
        errorSummary: error instanceof Error ? error.message : String(error),
      });
    }
    if (json) {
      console.log(JSON.stringify({
        schema_version: 2,
        call_id: completed?.id ?? null,
        status: completed?.status ?? "failed",
        result_status: completed?.result_status ?? null,
        exit_code: completed?.exit_code ?? null,
        output: output?.stdout ?? "",
        context_level: completed?.context_level ?? null,
        usage: completed?.usage ?? output?.usage ?? null,
        attachments: completed?.attachments ?? stagedAttachments ?? [],
        ...stderr.json,
      }));
    }
    throw error;
  }
}

function optionalNumber(args: string[], name: string): number | undefined {
  const value = optionValue(args, name);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number`);
  }
  return parsed;
}

const STDERR_TAIL_LINES = 40;
const STDERR_TAIL_BYTES = 4096;

/**
 * Provider CLIs write their banner, the echoed prompt, every tool command and
 * its output to stderr; a review often leaves several hundred KB there. The
 * caller is usually another agent that reads both streams into its context,
 * and the runtime replays at most 512 KiB of worker output, so by default the
 * caller gets the size plus, on failure, the last lines. The call record keeps
 * the full text.
 */
function providerStderr(raw: string | undefined, mode: "summary" | "full", failed: boolean, callId: string | undefined) {
  const full = raw ?? "";
  const bytes = Buffer.byteLength(full);
  if (mode === "full" || bytes === 0) {
    return { text: full, json: { stderr: full, stderr_bytes: bytes, stderr_truncated: false } };
  }
  let tail = "";
  if (failed) {
    const lines = full.replace(/\n$/, "").split("\n").slice(-STDERR_TAIL_LINES).join("\n");
    const buffer = Buffer.from(lines);
    tail = (buffer.byteLength > STDERR_TAIL_BYTES ? buffer.subarray(buffer.byteLength - STDERR_TAIL_BYTES).toString("utf8").replace(/^\uFFFD+/, "") : lines) + "\n";
  }
  const saved = callId ? `full text is in call record ${callId} (Studio run history)` : "not saved";
  const truncated = tail !== (full.endsWith("\n") ? full : `${full}\n`);
  const note = `[agentmesh] provider stderr: ${bytes} bytes${failed ? (truncated ? ", last lines above" : "") : " omitted"}; ${saved}\n`;
  return { text: tail + note, json: { stderr: tail, stderr_bytes: bytes, stderr_truncated: truncated } };
}

function writeCapturedOutput(
  stdout: string | undefined,
  stderr: string | undefined,
  outputFile: string | undefined,
): void {
  if (!outputFile && stdout) {
    process.stdout.write(stdout);
  }
  if (stderr) {
    process.stderr.write(stderr);
  }
}
