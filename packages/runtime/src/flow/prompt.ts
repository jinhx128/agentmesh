import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { BUILTIN_WORKFLOW_IDS, isReleaseGateWorkflow } from "@agentmesh/core";
import {
  loadStatus,
  recordArtifact,
  relativePacketPath,
  resolveRunDirectory,
  saveStatus,
  writeFileAtomic,
} from "../packet/io.js";
import type { PacketStatus } from "../packet/io.js";
import { refreshReleaseEvidenceSummary } from "../release/check.js";
import {
  listRawReviewOutputs,
  RAW_REVIEW_OUTPUTS_HEADING,
  reviewOutputPathForNode,
  reviewerSessionProvenanceMarkdown,
  usableRawReviewerIdsForNodes,
  safeReviewArtifactId,
  withoutRawReviewOutputs,
} from "../review/artifacts.js";
import { readOptional } from "./files.js";
import {
  assertStageInRun,
  stageAgents,
  stageArtifactFile,
  stageFanoutOutputPath,
  stageNodeForId,
  stageNodes,
} from "./state.js";
import { buildAttachmentsPromptReference } from "../attachments.js";

const PRIOR_ARTIFACT_CONTENT_MAX_BYTES = 6_000;
const PRIOR_RAW_REVIEW_OUTPUT_MAX_BYTES = 2_500;
const RELEASE_SUMMARY_PROMPT_CONTENT_MAX_BYTES = 24_000;
const REVIEWER_SESSION_DELTA_MAX_FILES = 64;
const REVIEWER_SESSION_DELTA_MAX_BYTES = 4_000;
const RESUMED_AUTHORITATIVE_EVIDENCE_MAX_BYTES = 18_000;
const RESUMED_DIFF_EVIDENCE_MAX_BYTES = 4_000;
const RESUMED_VERIFICATION_EVIDENCE_MAX_BYTES = 4_000;
const RESUMED_CORRECTIONS_MAX_BYTES = 6_000;
const RESUMED_CORRECTION_ENTRY_MAX_BYTES = 2_000;
const REVIEWER_SESSION_DELTA_START = "<!-- agentmesh:reviewer-session-delta:start -->";
const REVIEWER_SESSION_DELTA_END = "<!-- agentmesh:reviewer-session-delta:end -->";

export interface StagePromptOptions {
  reviewerSessionDelta?: boolean;
  outputPath?: string;
  readOnly?: boolean;
}

export function buildStagePrompt(
  run: string,
  stage: string,
  cwd = process.cwd(),
  agentId?: string,
  options: StagePromptOptions = {},
): string {
  const runDir = resolveRunDirectory(run, cwd);
  const status = loadStatus(runDir);
  assertStageInRun(status, stage);
  const node = stageNodeForId(status, stage);
  if (
    isReleaseGateWorkflow(status)
    && (node.type === "review" || node.type === "decide")
  ) {
    refreshReleaseEvidenceSummary(runDir, status);
  }
  const request = readOptional(path.join(runDir, "request.md"));
  const assignment = readOptional(path.join(runDir, "assignment.toml"));
  const context = readOptional(path.join(runDir, "context.md"));
  const attachments = status.attachments ?? [];
  const releaseSummary = readOptional(path.join(runDir, "release-summary.md"));
  const sections = [
    "# AgentMesh Dispatch",
    "",
    `Stage: ${node.id}`,
    `Stage Type: ${node.type}`,
    `Packet Directory: ${packetDisplayPath(runDir, cwd)}`,
    agentId ? `Agent: ${agentId}` : "",
    "",
    "## Request",
    "",
    request.trimEnd(),
    "",
    "## Assignment",
    "",
    assignment.trimEnd(),
    "",
  ];
  if (context.trim()) {
    sections.push(
      "## Context Reference",
      "",
      contextReferencePromptContent(context, `${packetDisplayPath(runDir, cwd)}/context.md`),
      "",
    );
  }
  if (attachments.length) {
    sections.push(buildAttachmentsPromptReference(attachments, runDir, cwd), "");
  }
  sections.push(...orderedPriorEvidenceSections(runDir, status, node.id));
  if (node.type === "decide") {
    const provenance = reviewerSessionProvenanceMarkdown(
      Object.values(status.stage_attempts).flat() as Array<Record<string, unknown>>,
      usableRawReviewerIdsForNodes(runDir, stageNodes(status).filter((candidate) => candidate.type === "review")),
    );
    if (provenance) {
      sections.push(provenance, "");
      if (isReleaseGateWorkflow(status)
        && status.resolved_reviewer_session_policy?.effective_mode === "independent") {
        sections.push(
          "## Independent Release Evidence Risk",
          "",
          "- needs_decision: resumed/non-hermetic reviewer evidence cannot be treated as clean independent evidence.",
          "- current_packet_evidence_remains_authoritative: true",
          "",
        );
      }
    }
  }
  if (releaseSummary.trim()) {
    sections.push("## Release Summary", "", releaseSummaryPromptContent(releaseSummary), "");
  }
  const requirements = status.workflow_requirements ?? [];
  if (requirements.includes("reproduce") && node.type === "plan") {
    sections.push(
      "## Reproduction Requirement",
      "",
      "State the reproduction evidence, or explain why reproduction is unavailable. Do not invent a root cause.",
      "",
    );
  }
  if (requirements.includes("reproduce") && node.type === "execute") {
    sections.push(
      "## Defect Fix Evidence",
      "",
      "Record the supported root cause, the smallest safe fix, regression evidence, and remaining risk in the handoff.",
      "",
    );
  }
  if (requirements.includes("handoff")) {
    sections.push(
      "## Handoff Requirement",
      "",
      "Preserve current state, changed or inspected files, verified and unverified items, remaining risk, and the next executable action. A handoff packages current progress and does not require extra research.",
      "",
    );
  }
  if (node.type === "execute") {
    sections.push(
      "## Handoff Contract",
      "",
      "Write the canonical handoff artifact using these headings: `## Changed Files`, `## Verification`, `## Not Verified`, `## Remaining Risk`, and `## Next Action`. Record behavior changes, exact verification commands and results, skipped checks with reasons, residual risk, and the recommended next action. Do not rely on unstored terminal output or private chat state as downstream evidence.",
      "",
    );
  }
  if (node.type === "verify") {
    sections.push(
      "## Verify Contract",
      "",
      "Inspect the current packet evidence, run or review the relevant checks, and write one canonical verification artifact. Include commands or evidence inspected, skipped checks with reasons, failures found, residual risk, and the next stage readiness signal.",
      "",
    );
  }
  if (
    isReleaseGateWorkflow(status)
    && (node.type === "review" || node.type === "decide")
  ) {
    sections.push(
      "## Release Check Contract",
      "",
      "Reviewers must inspect the evidence summary, note missing or skipped checks, and identify residual risk with evidence. The decider must include exactly one non-fenced verdict line: `Verdict: ready`, `Verdict: not_ready`, or `Verdict: needs_decision`.",
      "",
    );
  }
  if (node.type === "decide" && status.user_gate) {
    sections.push(
      "## User Gate",
      "",
      "This run is user-gated. Summarize accepted findings, rejected findings, and items that need user decision. Recommend the next action, but do not claim final approval without the user's explicit decision.",
      "",
    );
  }
  const multiAgent = stageAgents(status, node.id).length > 1;
  if (node.type === "decide") {
    sections.push(
      decisionSummaryContractSection(
        stageSummaryArtifactFile(runDir, status, node, agentId, options.outputPath),
        { member: multiAgent },
      ),
      "",
    );
  } else {
    sections.push(
      stageSummaryContractSection(stageSummaryArtifactFile(runDir, status, node, agentId, options.outputPath), { readOnly: options.readOnly }),
      "",
    );
  }
  if (options.readOnly) {
    sections.push(
      "## Read-Only Lane Contract",
      "",
      "This lane has provider-enforced read-only workspace access and no output file. Do not modify workspace files or run write commands. Return the complete artifact content, including any required summary block at the very end, as your final response. The runtime saves that response to the assigned artifact path after this lane releases its read permit.",
      "",
    );
  }
  const prompt = sections.filter((section) => section.length > 0).join("\n");
  return options.reviewerSessionDelta
    ? withReviewerSessionDelta(prompt, context)
    : prompt;
}

/**
 * Adds the authoritative since-last-turn delta after the session boundary has
 * actually selected a resume. The context is packet evidence, never provider
 * memory or a repository-wide scan.
 */
export function withReviewerSessionDelta(prompt: string, context: string): string {
  const base = withoutReviewerSessionDelta(prompt);
  const changedFiles = changedFilesFromPacketContext(context);
  const files = changedFiles.files.join(", ") || "(none recorded)";
  const truncation = changedFiles.truncated
    ? `; truncated: true; shown_count: ${changedFiles.files.length}; total_count: ${changedFiles.total}`
    : "";
  return [
    base.trimEnd(),
    "",
    REVIEWER_SESSION_DELTA_START,
    "## Current Authoritative Evidence",
    "",
    resumedAuthoritativeEvidence(context),
    "",
    "## Since Last Reviewer Session Turn",
    "",
    `- changed_files: ${files}${truncation}`,
    "- previous_file_line_references_are_stale: true",
    "- authoritative_evidence: current packet request/diff/verification/corrections",
    REVIEWER_SESSION_DELTA_END,
  ].join("\n");
}

export function stageSummaryContractSection(artifactFile: string, options: { readOnly?: boolean } = {}): string {
  if (options.readOnly) {
    return [
      "## Stage Summary Contract",
      "",
      `The runtime saves your final response as \`${artifactFile}\`. At the very end of your final response, after all stage content, append exactly one fenced JSON block with the info string \`agentmesh-stage-summary\`:`,
      "",
      "```agentmesh-stage-summary",
      '{"task":"...","outcome":"...","process":"..."}',
      "```",
      "",
      "- `task` (required, 1-100 characters): what this stage was asked to do.",
      "- `outcome` (required, 1-300 characters): what this stage actually produced or concluded, not a raw excerpt.",
      "- `process` (optional, 1-200 characters): key verification, review, or retry facts.",
      "- Use the request's language. Include no extra fields and no text after the closing fence.",
      "- The response must contain exactly one `agentmesh-stage-summary` block.",
    ].join("\n");
  }
  return [
    "## Stage Summary Contract",
    "",
    `At the very end of \`${artifactFile}\`, after all stage content, append exactly one fenced JSON block with the info string \`agentmesh-stage-summary\`:`,
    "",
    "```agentmesh-stage-summary",
    '{"task":"...","outcome":"...","process":"..."}',
    "```",
    "",
    "- `task` (required, 1-100 characters): what this stage was asked to do.",
    "- `outcome` (required, 1-300 characters): what this stage actually produced or concluded, not a raw excerpt.",
    "- `process` (optional, 1-200 characters): key verification, review, or retry facts.",
    "- Use the request's language. Include no extra fields and no text after the closing fence.",
    "- The artifact must contain exactly one `agentmesh-stage-summary` block.",
  ].join("\n");
}

function stageSummaryArtifactFile(
  runDir: string,
  status: PacketStatus,
  node: { id: string; type: string },
  agentId?: string,
  outputPath?: string,
): string {
  if (outputPath) {
    return relativePacketPath(runDir, outputPath);
  }
  const agents = stageAgents(status, node.id);
  const requestedAgent = agentId?.trim();
  const targetAgent = requestedAgent || (agents.includes("current") ? "current" : agents[0] ?? "current");
  if (node.type === "review" && requestedAgent) {
    const stageNode = stageNodeForId(status, node.id);
    return relativePacketPath(runDir, reviewOutputPathForNode(runDir, stageNode, targetAgent));
  }
  if (node.type === "verify" && agents.length > 1) {
    return relativePacketPath(runDir, stageFanoutOutputPath(runDir, status, node.id, targetAgent));
  }
  return stageArtifactFile(status, node.id);
}

export function decisionSummaryContractSection(artifactFile: string, options: { member?: boolean } = {}): string {
  const subject = options.member ? "this decision lane" : "this run";
  const outcome = options.member
    ? "this member's recommendation or conclusion, not a raw excerpt"
    : "the final decision or result, not a raw excerpt";
  return [
    "## Decision Summary Contract",
    "",
    `At the very end of \`${artifactFile}\`, after all decision content, append exactly one fenced JSON block with the info string \`agentmesh-summary\`:`,
    "",
    "```agentmesh-summary",
    '{"task":"...","outcome":"...","process":"..."}',
    "```",
    "",
    `- \`task\` (required, 1-100 characters): what ${subject} was asked to do.`,
    `- \`outcome\` (required, 1-300 characters): ${outcome}.`,
    "- `process` (optional, 1-200 characters): key verification, review, or retry facts.",
    "- Use the request's language. Include no extra fields and no text after the closing fence.",
    "- The artifact must contain exactly one `agentmesh-summary` block.",
  ].join("\n");
}

export function releaseSummaryPromptContent(content: string): string {
  return boundedPromptContent(
    demoteMarkdownHeadings(content.trimEnd()),
    "release-summary.md",
    RELEASE_SUMMARY_PROMPT_CONTENT_MAX_BYTES,
  );
}

export function contextReferencePromptContent(context: string, contextPath = "context.md"): string {
  const bytes = Buffer.byteLength(context, "utf-8");
  const originalBytes = /^original_bytes = (\d+)$/m.exec(context)?.[1];
  const truncated = context.startsWith("AGENTMESH_CONTEXT_TRUNCATED");
  return [
    "Context artifact: context.md",
    `Context path: ${contextPath}`,
    `Context bytes: ${bytes}`,
    ...(truncated ? ["Context status: truncated"] : []),
    ...(truncated && originalBytes ? [`Context original bytes: ${originalBytes}`] : []),
    "Read or scan the context path above only when needed. Do not assume this prompt replays the full local context.",
  ].join("\n");
}

export function writePrompt(
  runDir: string,
  stage: string,
  cwd: string,
  agent: string,
  options: StagePromptOptions = {},
): string {
  const prompt = buildStagePrompt(runDir, stage, cwd, agent, options);
  const status = loadStatus(runDir);
  const isFanout = stageAgents(status, stage).length > 1;
  const safeAgent = safeReviewArtifactId(agent);
  const promptPath = isFanout
    ? path.join(runDir, "prompts", stage, `${safeAgent}.md`)
    : path.join(runDir, "prompts", `${stage}.md`);
  const artifactName = isFanout ? `prompt_${stage}_${safeAgent}` : `prompt_${stage}`;
  writeFileAtomic(promptPath, prompt);
  recordArtifact(runDir, artifactName, promptPath, "prompt", stage, isFanout ? agent : undefined);
  recordPromptByteMetric(runDir, artifactName, promptPath, prompt, stage, agent, "stage");
  return promptPath;
}

function withoutReviewerSessionDelta(prompt: string): string {
  const start = prompt.lastIndexOf(REVIEWER_SESSION_DELTA_START);
  if (start < 0) return prompt.trimEnd();
  const end = prompt.indexOf(REVIEWER_SESSION_DELTA_END, start);
  if (end < 0 || prompt.slice(end + REVIEWER_SESSION_DELTA_END.length).trim().length > 0) return prompt.trimEnd();
  return prompt.slice(0, start).trimEnd();
}

function resumedAuthoritativeEvidence(context: string): string {
  const diff = markdownSections(context, "Scoped Git Diff");
  const fallbackDiff = diff.length ? diff : markdownSections(context, "Diff");
  const categories = [
    authoritativeCategory("Scoped Git Diff", fallbackDiff, "current diff evidence", RESUMED_DIFF_EVIDENCE_MAX_BYTES),
    authoritativeCategory("Verification", markdownSections(context, "Verification"), "current verification evidence", RESUMED_VERIFICATION_EVIDENCE_MAX_BYTES),
    authoritativeCorrections(markdownSections(context, "Project Correction")),
  ].filter((section): section is string => Boolean(section));
  const combined = categories.join("\n\n");
  // Category budgets sum below this total; retain this guard against future changes.
  return Buffer.byteLength(combined, "utf-8") <= RESUMED_AUTHORITATIVE_EVIDENCE_MAX_BYTES
    ? combined
    : categories.map((section) => boundedPromptContent(
      section,
      "current authoritative evidence category",
      Math.floor(RESUMED_AUTHORITATIVE_EVIDENCE_MAX_BYTES / categories.length),
    )).join("\n\n");
}

function authoritativeCategory(
  heading: string,
  entries: string[],
  source: string,
  maxBytes: number,
): string | undefined {
  if (entries.length === 0) return undefined;
  return [
    `### ${heading}`,
    "",
    `- original_bytes: ${entries.reduce((total, entry) => total + Buffer.byteLength(entry, "utf-8"), 0)}`,
    "",
    ...entries.map((entry, index) => boundedPromptContent(
      entry || "- none recorded",
      entries.length === 1 ? source : `${source} ${index + 1}`,
      maxBytes,
    )),
  ].join("\n\n");
}

function authoritativeCorrections(entries: string[]): string | undefined {
  if (entries.length === 0) return undefined;
  const normalized = entries.map((content, index) => ({
    id: correctionId(content, index),
    content,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const included: string[] = [];
  let bytes = 0;
  let index = 0;
  for (; index < normalized.length; index += 1) {
    const entry = normalized[index]!;
    const rendered = [
      `#### Correction: ${entry.id}`,
      "",
      boundedPromptContent(entry.content || "- none recorded", `current correction ${entry.id}`, RESUMED_CORRECTION_ENTRY_MAX_BYTES),
    ].join("\n");
    const separatorBytes = included.length ? 2 : 0;
    if (bytes + separatorBytes + Buffer.byteLength(rendered, "utf-8") > RESUMED_CORRECTIONS_MAX_BYTES) break;
    included.push(rendered);
    bytes += separatorBytes + Buffer.byteLength(rendered, "utf-8");
  }
  const omitted = normalized.slice(index).map((entry) => entry.id);
  const omittedSummary = omitted.length ? correctionOmissionSummary(omitted) : "";
  return [
    "### Project Correction",
    "",
    `- original_bytes: ${normalized.reduce((total, entry) => total + Buffer.byteLength(entry.content, "utf-8"), 0)}`,
    "",
    ...included,
    ...(omittedSummary ? ["", omittedSummary] : []),
  ].join("\n");
}

function correctionId(content: string, index: number): string {
  const id = /^Correction ID: ([A-Za-z0-9._-]+)$/m.exec(content)?.[1];
  return id ?? `entry-${String(index + 1).padStart(4, "0")}`;
}

function correctionOmissionSummary(ids: string[]): string {
  const selected: string[] = [];
  let bytes = 0;
  for (const id of ids) {
    const next = Buffer.byteLength(id, "utf-8") + (selected.length ? 2 : 0);
    if (bytes + next > 800) break;
    selected.push(id);
    bytes += next;
  }
  return [
    `- omitted_correction_count: ${ids.length}`,
    `- omitted_correction_ids: ${selected.join(", ") || "(byte-bound)"}`,
    ...(selected.length < ids.length ? ["- omitted_correction_ids_truncated: true"] : []),
  ].join("\n");
}

function changedFilesFromPacketContext(context: string): {
  files: string[];
  total: number;
  truncated: boolean;
} {
  const scopedDiff = markdownSection(context, "Scoped Git Diff") || markdownSection(context, "Diff");
  const matches = [...scopedDiff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)];
  const all = [...new Set(matches.flatMap((match) => [match[1]!, match[2]!]))].sort();
  const selected: string[] = [];
  let bytes = 0;
  for (const file of all) {
    const nextBytes = Buffer.byteLength(file, "utf-8") + (selected.length ? 2 : 0);
    if (selected.length >= REVIEWER_SESSION_DELTA_MAX_FILES || bytes + nextBytes > REVIEWER_SESSION_DELTA_MAX_BYTES) {
      break;
    }
    selected.push(file);
    bytes += nextBytes;
  }
  return { files: selected, total: all.length, truncated: selected.length < all.length };
}

function markdownSection(content: string, heading: string): string {
  return markdownSections(content, heading)[0] ?? "";
}

function markdownSections(content: string, heading: string): string[] {
  const lines = content.split(/\r?\n/);
  const target = `## ${heading}`.toLocaleLowerCase();
  const sections: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim().toLocaleLowerCase() !== target) continue;
    const section: string[] = [];
    for (const line of lines.slice(index + 1)) {
      if (line.startsWith("## ")) break;
      section.push(line);
    }
    sections.push(section.join("\n").trim());
  }
  return sections;
}

export function recordPromptByteMetric(
  runDir: string,
  artifactName: string,
  promptPath: string,
  prompt: string,
  stage: string,
  agent: string | undefined,
  kind: "stage" | "synthesis",
): void {
  const status = loadStatus(runDir);
  status.prompt_bytes = {
    ...(status.prompt_bytes ?? {}),
    [artifactName]: {
      path: relativePacketPath(runDir, promptPath),
      bytes: Buffer.byteLength(prompt, "utf-8"),
      stage,
      ...(agent ? { agent } : {}),
      kind,
    },
  };
  saveStatus(runDir, status);
}

export function orderedPriorEvidenceSections(
  runDir: string,
  status: PacketStatus,
  nodeId: string,
): string[] {
  const nodes = stageNodes(status);
  const index = nodes.findIndex((node) => node.id === nodeId);
  const sections: string[] = [];
  const seenArtifacts = new Map<string, string>();
  for (const prior of nodes.slice(0, Math.max(index, 0))) {
    const artifactFile = stageArtifactFile(status, prior.id);
    const artifactPath = path.join(runDir, artifactFile);
    const rawContent = existsSync(artifactPath) ? readOptional(artifactPath) : undefined;
    const content = rawContent === undefined
      ? `> Artifact unavailable: ${artifactFile}`
      : priorArtifactPromptContent(rawContent, artifactFile, prior.type);
    const signature = prior.type !== "review" && rawContent?.trim()
      ? createHash("sha256").update(rawContent).digest("hex")
      : undefined;
    const duplicateOf = signature ? seenArtifacts.get(signature) : undefined;
    if (duplicateOf) {
      sections.push(
        `## Prior Output: ${prior.id} (${stageSemanticLabel(prior.type)})`,
        "",
        `Artifact: ${artifactFile}`,
        "",
        `> Identical content already appears in ${duplicateOf}; the original copy remains authoritative.`,
        "",
      );
    } else {
      if (signature) seenArtifacts.set(signature, artifactFile);
      sections.push(
        `## Prior Output: ${prior.id} (${stageSemanticLabel(prior.type)})`,
        "",
        `Artifact: ${artifactFile}`,
        "",
        content,
        "",
      );
    }
    if (prior.type === "review") {
      const rawReviews = boundedRawReviewOutputsMarkdown(runDir, prior).trimEnd();
      if (rawReviews) {
        sections.push(
          `## Prior Raw Reviews: ${prior.id} (${prior.type})`,
          "",
          rawReviews,
          "",
        );
      }
    }
  }
  return sections;
}

function priorArtifactPromptContent(content: string, artifactFile: string, stageType: string): string {
  const trimmed = content.trimEnd();
  if (stageType !== "review") {
    return boundedPromptContent(trimmed, `artifact ${artifactFile}`, PRIOR_ARTIFACT_CONTENT_MAX_BYTES);
  }
  const withoutRaw = withoutRawReviewOutputs(trimmed);
  if (withoutRaw.length === trimmed.length) {
    return boundedPromptContent(trimmed, `artifact ${artifactFile}`, PRIOR_ARTIFACT_CONTENT_MAX_BYTES);
  }
  return [
    boundedPromptContent(withoutRaw, `artifact ${artifactFile}`, PRIOR_ARTIFACT_CONTENT_MAX_BYTES),
    "",
    `> AgentMesh prompt assembly moved raw review outputs from ${artifactFile} to the bounded Prior Raw Reviews section below.`,
  ].join("\n").trimEnd();
}

function boundedRawReviewOutputsMarkdown(
  runDir: string,
  node: ReturnType<typeof stageNodeForId>,
): string {
  const outputs = listRawReviewOutputs(runDir, node);
  if (outputs.length === 0) {
    return "";
  }
  const sections = [RAW_REVIEW_OUTPUTS_HEADING, ""];
  for (const output of outputs) {
    const sourcePath = path.relative(runDir, output.path).split(path.sep).join("/");
    sections.push(
      `### ${output.reviewer}`,
      "",
      boundedPromptContent(output.content, `raw review ${sourcePath}`, PRIOR_RAW_REVIEW_OUTPUT_MAX_BYTES),
      "",
    );
  }
  return `${sections.join("\n").trimEnd()}\n`;
}

function boundedPromptContent(content: string, source: string, maxBytes: number): string {
  const trimmed = content.trimEnd();
  const originalBytes = Buffer.byteLength(trimmed, "utf-8");
  if (originalBytes <= maxBytes) {
    return trimmed;
  }
  const excerpt = utf8HeadTail(trimmed, maxBytes).trimEnd();
  const excerptBytes = Buffer.byteLength(excerpt, "utf-8");
  return [
    excerpt,
    "",
    `> AgentMesh prompt assembly truncated ${source}: showing ${excerptBytes}/${originalBytes} bytes. Full evidence remains in the packet source.`,
  ].join("\n");
}

function utf8Prefix(content: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const character of content) {
    const characterBytes = Buffer.byteLength(character, "utf-8");
    if (bytes + characterBytes > maxBytes) {
      break;
    }
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function utf8HeadTail(content: string, maxBytes: number): string {
  const omission = "\n\n> AgentMesh omitted middle content; the full evidence remains in the packet source.\n\n";
  const omissionBytes = Buffer.byteLength(omission, "utf-8");
  if (omissionBytes >= maxBytes) {
    return utf8Prefix(content, maxBytes);
  }
  const excerptBytes = maxBytes - omissionBytes;
  const headBytes = Math.floor(excerptBytes * 0.6);
  const tailBytes = excerptBytes - headBytes;
  return `${utf8Prefix(content, headBytes).trimEnd()}${omission}${utf8Suffix(content, tailBytes).trimStart()}`;
}

function utf8Suffix(content: string, maxBytes: number): string {
  const encoded = Buffer.from(content, "utf-8");
  if (encoded.byteLength <= maxBytes) {
    return content;
  }
  let start = encoded.byteLength - maxBytes;
  while (start < encoded.byteLength && (encoded[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return encoded.toString("utf-8", start);
}

function stageSemanticLabel(stageType: string): string {
  if (stageType === "plan") {
    return "Current Plan";
  }
  if (stageType === "execute") {
    return "Handoff";
  }
  if (stageType === "verify") {
    return "Verification";
  }
  if (stageType === "review") {
    return "Findings";
  }
  if (stageType === "decide") {
    return "Decision";
  }
  return stageType;
}

function demoteMarkdownHeadings(content: string): string {
  return content
    .split(/\r?\n/)
    .map((line) => (line.startsWith("#") ? `#${line}` : line))
    .join("\n");
}

export function packetDisplayPath(runDir: string, cwd: string): string {
  const relative = path.relative(cwd, runDir);
  const display = relative && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : runDir;
  return display.split(path.sep).join("/");
}
