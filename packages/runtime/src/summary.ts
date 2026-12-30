import { readFileSync } from "node:fs";
import {
  ActivitySummaryContentSchema,
  ActivitySummarySchema,
  StageSummarySchema,
  type ActivitySummary,
  type ActivitySummaryContent,
  type StageSummary,
  type SummaryOrigin,
  type SummaryStatus,
} from "@agentmesh/core";

const SUMMARY_FENCE_INFO = "agentmesh-summary";
const STAGE_SUMMARY_FENCE_INFO = "agentmesh-stage-summary";
const MAX_SUMMARY_WARNING_CHARS = 512;

export function boundSummaryWarning(message: string): string {
  return message.length > MAX_SUMMARY_WARNING_CHARS
    ? `${message.slice(0, MAX_SUMMARY_WARNING_CHARS - 1)}…`
    : message;
}

export interface SummaryParseResult {
  content?: ActivitySummaryContent;
  warning?: string;
}

export interface SummaryMeta {
  source: "decider" | "caller" | "runtime";
  origin?: SummaryOrigin;
  status?: SummaryStatus;
  laneId?: string;
  attempt?: number;
  sourceRef: string | null;
  nodeId?: string;
  agentId?: string | null;
  generatedAt?: string;
}

interface FencedBlock {
  startLine: number;
  endLine: number;
  info: string;
  lines: string[];
}

const SUMMARY_TASK_MAX = 100;
const SUMMARY_OUTCOME_MAX = 300;
const SUMMARY_PROCESS_MAX = 200;

function clipSummaryField(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`;
}

function parseSummaryContentValue(parsed: unknown): SummaryParseResult {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { warning: boundSummaryWarning("invalid summary: expected a JSON object") };
  }
  const value = parsed as Record<string, unknown>;
  const taskText = typeof value.task === "string" ? value.task.trim() : "";
  const outcomeText = typeof value.outcome === "string" ? value.outcome.trim() : "";
  const missing = [
    ...(!taskText ? ["task"] : []),
    ...(!outcomeText ? ["outcome"] : []),
  ];
  if (missing.length > 0) {
    return { warning: boundSummaryWarning(`invalid summary: ${missing.join(", ")} is required`) };
  }
  const processText = typeof value.process === "string" ? value.process.trim() : "";
  const result = ActivitySummaryContentSchema.safeParse({
    task: clipSummaryField(taskText, SUMMARY_TASK_MAX),
    outcome: clipSummaryField(outcomeText, SUMMARY_OUTCOME_MAX),
    ...(processText ? { process: clipSummaryField(processText, SUMMARY_PROCESS_MAX) } : {}),
  });
  if (!result.success) {
    const detail = result.error.issues.map((issue) => `${issue.path.join(".") || "summary"} ${issue.message}`).join("; ");
    return { warning: boundSummaryWarning(`invalid summary: ${detail}`) };
  }
  return { content: result.data };
}

/** Accepts producer summary objects field by field: length limits clip and unknown fields are ignored. */
export function normalizeSummaryContent(value: unknown): SummaryParseResult {
  return parseSummaryContentValue(value);
}

/** Parses a pure producer summary JSON file for Call summaries. Invalid input is a warning, never a write failure. */
export function parseSummaryContentJson(raw: string): SummaryParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { warning: "summary file is not valid JSON" };
  }
  return parseSummaryContentValue(parsed);
}

/** Reads a caller summary file; unreadable or invalid files become warnings so `calls mark` still updates status. */
export function readSummaryFile(filePath: string): SummaryParseResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { warning: boundSummaryWarning(`summary file could not be read: ${message}`) };
  }
  return parseSummaryContentJson(raw);
}

/** Extracts the single `agentmesh-summary` fenced JSON block from a decision artifact. */
export function extractDecisionSummary(markdown: string): SummaryParseResult {
  return extractSingleSummaryBlock(markdown, {
    fenceInfo: SUMMARY_FENCE_INFO,
    artifactLabel: "decision artifact",
  });
}

/** Extracts the single `agentmesh-stage-summary` fenced JSON block from a stage artifact. */
export function extractStageSummary(markdown: string): SummaryParseResult {
  return extractSingleSummaryBlock(markdown, {
    fenceInfo: STAGE_SUMMARY_FENCE_INFO,
    artifactLabel: "stage artifact",
  });
}

function extractSingleSummaryBlock(
  markdown: string,
  options: { fenceInfo: string; artifactLabel: string },
): SummaryParseResult {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks = fencedBlocks(lines)
    .filter((block) => block.info.split(/\s+/)[0]?.toLowerCase() === options.fenceInfo);
  if (blocks.length === 0) {
    return { warning: `${options.artifactLabel} is missing an \`${options.fenceInfo}\` block` };
  }
  if (blocks.length > 1) {
    return {
      warning: `${options.artifactLabel} must contain exactly one \`${options.fenceInfo}\` block; found ${blocks.length}`,
    };
  }
  // Content outside the single block is ignored: providers may append notes
  // after a summary block even when the prompt asks them to end with it.
  const raw = blocks[0]!.lines.join("\n").trim();
  if (!raw) {
    return { warning: `\`${options.fenceInfo}\` block is empty` };
  }
  return parseSummaryContentJson(raw);
}

/** Adds runtime-owned provenance fields around producer summary content. */
export function buildActivitySummary(content: ActivitySummaryContent, meta: SummaryMeta): ActivitySummary {
  const process = content.process?.trim();
  const record: Record<string, unknown> = {
    version: 1,
    task: content.task,
    outcome: content.outcome,
    source: meta.source,
    generated_at: meta.generatedAt ?? new Date().toISOString(),
    source_ref: meta.sourceRef,
    ...(process ? { process } : {}),
    ...(meta.origin ? { origin: meta.origin } : {}),
    ...(meta.status ? { status: meta.status } : {}),
    ...(meta.laneId ? { lane_id: meta.laneId } : {}),
    ...(typeof meta.attempt === "number" ? { attempt: meta.attempt } : {}),
    ...(meta.nodeId ? { node_id: meta.nodeId } : {}),
    ...(meta.agentId ? { agent_id: meta.agentId } : {}),
  };
  return ActivitySummarySchema.parse(record);
}

export interface StageSummaryMeta {
  sourceRef: string | null;
  nodeId: string;
  agentId?: string | null;
  generatedAt?: string;
  origin?: SummaryOrigin;
  status?: SummaryStatus;
  laneId?: string;
  attempt?: number;
}

/** Adds runtime-owned provenance fields around producer stage summary content. */
export function buildStageSummary(content: ActivitySummaryContent, meta: StageSummaryMeta): StageSummary {
  const process = content.process?.trim();
  const record: Record<string, unknown> = {
    version: 1,
    task: content.task,
    outcome: content.outcome,
    source: "stage",
    generated_at: meta.generatedAt ?? new Date().toISOString(),
    source_ref: meta.sourceRef,
    node_id: meta.nodeId,
    ...(process ? { process } : {}),
    ...(meta.origin ? { origin: meta.origin } : {}),
    ...(meta.status ? { status: meta.status } : {}),
    ...(meta.laneId ? { lane_id: meta.laneId } : {}),
    ...(typeof meta.attempt === "number" ? { attempt: meta.attempt } : {}),
    ...(meta.agentId ? { agent_id: meta.agentId } : {}),
  };
  return StageSummarySchema.parse(record);
}

function fencedBlocks(lines: string[]): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const opening = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*(.*)$/.exec(lines[index] ?? "");
    if (!opening) {
      index += 1;
      continue;
    }
    const marker = opening[1]!;
    const fenceChar = marker[0]!;
    const fenceLength = marker.length;
    const info = opening[2] ?? "";
    if (fenceChar === "`" && info.includes("`")) {
      index += 1;
      continue;
    }
    const closing = new RegExp(`^\\s{0,3}${escapeRegExp(fenceChar)}{${fenceLength},}\\s*$`);
    let endLine = -1;
    const body: string[] = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (closing.test(lines[cursor] ?? "")) {
        endLine = cursor;
        break;
      }
      body.push(lines[cursor] ?? "");
    }
    if (endLine < 0) {
      break;
    }
    blocks.push({ startLine: index, endLine, info, lines: body });
    index = endLine + 1;
  }
  return blocks;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
