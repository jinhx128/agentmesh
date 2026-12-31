import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  BUILTIN_WORKFLOW_IDS,
  MAX_INVOCATION_TIMEOUT_SECONDS,
  isReleaseGateWorkflow,
  type StageSummary,
} from "@agentmesh/core";
import {
  appendEvent,
  loadArtifacts,
  loadEvents,
  loadStatus,
  recordArtifact,
  relativePacketPath,
  resolveRunDirectory,
  saveStatus,
  writeFileAtomic,
  type PacketStatus,
} from "../packet/io.js";
import { withRunMutationLock, withRunMutationLockAsync } from "../packet/lock.js";
import {
  agentCallOutputFromError,
  agentCallPermitError,
  agentCallTimingFromError,
  loadAgents,
  resolveAgent,
  runAgentCallAsync,
  writeProtectedRuntimeOutput,
  writeProtectedRuntimeOutputs,
  type AgentCallResult,
  type AgentCallRuntimeTiming,
} from "../adapters.js";
import { combineCallUsage, type CallUsage } from "../calls/usage.js";
import { buildAttachmentsPromptReference, invocationAttachments } from "../attachments.js";
import { isReadOnlyCapableAgent, type LaneAccessMode } from "../adapters/read-only.js";
import { DEFAULT_PERMIT_WAIT_MS } from "../invocations/resource-permits.js";
import { summarizeRunUsage } from "./usage-summary.js";
import {
  lookupRuntimeAdapter,
  runtimeAdapterSupportsStructuredSessions,
} from "../adapters/registry.js";
import {
  closeReviewerSession,
  readReviewerSession,
  reviewerSessionInvocationFingerprint,
  reviewerSessionRef,
  sessionRegistryKey,
  upsertReviewerSession,
} from "../reviewer-sessions/registry.js";
import { withReviewerSessionLease } from "../reviewer-sessions/lease.js";
import {
  invokeReviewerWithSession,
  type ResolvedReviewerSessionScope,
} from "./reviewer-session-dispatch.js";
import { isReleaseVerdictNode, updateReleaseVerdict } from "../release/verdict.js";
import {
  assertAutoDispatchAllowed,
  assertRetryAllowed,
  fanoutConcurrencyLimit,
  LEGACY_FANOUT_CONCURRENCY,
} from "./execution-policy.js";
import {
  recordReviewAgentFailure,
  recordRawReviewOutputArtifact,
  refreshFindingsRawReviews,
  reviewArtifactName,
  reviewOutputPathForNode,
  safeAgentId,
} from "../review/artifacts.js";
import { refreshReleaseEvidenceSummary } from "../release/check.js";
import {
  boundSummaryWarning,
  buildActivitySummary,
  buildStageSummary,
  extractDecisionSummary,
  extractStageSummary,
} from "../summary.js";
import { listCorrections } from "../corrections/index.js";
import { readOptional } from "./files.js";
import {
  buildStagePrompt,
  contextReferencePromptContent,
  decisionSummaryContractSection,
  orderedPriorEvidenceSections,
  packetDisplayPath,
  recordPromptByteMetric,
  releaseSummaryPromptContent,
  stageSummaryContractSection,
  writePrompt,
} from "./prompt.js";
import {
  assertStageInRun,
  canonicalStageOutputPath,
  failedStageId,
  firstIncompleteStage,
  protectCompletedArtifact,
  setRunWaitingForStage,
  setStageStatus,
  stageAgents,
  stageArtifactFile,
  stageArtifactName,
  stageFanoutOutputPath,
  stageNodeForId,
  stageNodes,
  stageIsCompleted,
  stageOutputPath,
} from "./state.js";
import { assertInvocationActive, invocationInterrupted, invocationSignal, withInvocationScope } from "../invocations/call-scope.js";
import type { DispatchOptions, DispatchResult } from "./types.js";

const FANOUT_OUTPUT_PROMPT_CONTENT_MAX_BYTES = 6_000;

interface FanoutAgentResult {
  agent: string;
  actualAgent?: string;
  outputPath: string;
  reused: boolean;
  readOnly?: boolean;
  exitCode?: number;
  error?: unknown;
  errorKind?: string;
  permitWaitMs?: number;
  timing?: Partial<AgentCallRuntimeTiming>;
  usage?: CallUsage;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}

interface StageAgentAttemptResult {
  primaryAgent: string;
  actualAgent: string;
  exitCode?: number;
  error?: unknown;
  errorKind?: string;
  permitWaitMs?: number;
  timing?: Partial<AgentCallRuntimeTiming>;
  usage?: CallUsage;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  success: boolean;
}

interface StageFailureDetail {
  agent: string;
  actualAgent?: string;
  exitCode?: number;
  timedOut?: boolean;
  errorKind?: string;
}

interface StageFailureSummaryContext {
  succeededAgents?: string[];
  failures?: StageFailureDetail[];
  synthesisFailure?: StageFailureDetail;
}

export function attachStageArtifact(
  run: string,
  stage: string,
  content: string,
  agent = "current",
  cwd = process.cwd(),
  options: DispatchOptions = {},
): string {
  const runDir = resolveRunDirectory(run, cwd);
  return withRunMutationLock(runDir, `flow.attach:${stage}`, () => {
    const status = loadStatus(runDir);
    assertStageInRun(status, stage);
    const node = stageNodeForId(status, stage);
    assertPredecessorsCompleted(status, node.id, "attach");
    const fileName = stageArtifactFile(status, stage);
    const artifactPath = canonicalStageOutputPath(runDir, status, stage);
    protectCompletedArtifact(status, stage, artifactPath);
    if (node.type === "verify" && !content.trim()) {
      throw new Error(`verification report must not be empty: ${node.id}`);
    }
    writeFileAtomic(artifactPath, `${content.trimEnd()}\n`);
    recordArtifact(runDir, stageArtifactName(status, stage), artifactPath, "markdown", stage, agent);
    appendEvent(runDir, "artifact.written", {
      artifact: stageArtifactName(status, stage),
      path: fileName,
      stage,
      node_id: node.id,
      stage_type: node.type,
      agent,
    });
    if (node.type === "decide") {
      updateReleaseVerdict(runDir, node.id, content);
    }
    completeStage(runDir, stage, agent, { content, artifactPath, agent });
    return artifactPath;
  }, { entrypoint: options.entrypoint });
}

export async function dispatchFlowStage(
  run: string,
  stage: string,
  options: DispatchOptions = {},
  cwd = process.cwd(),
): Promise<DispatchResult> {
  validateDispatchTimeoutSecs(options.timeoutSecs);
  const runDir = resolveRunDirectory(run, cwd);
  return withDispatchScope(runDir, `flow.dispatch:${stage}`, options, async () => {
    if (stage === "all") {
      return dispatchRemainingStages(runDir, options, cwd);
    }
    const status = loadStatus(runDir);
    assertStageInRun(status, stage);
    await dispatchOneStage(runDir, status, stage, options, cwd);
    return { runDir, dispatched: [stage] };
  });
}

export async function retryFlowStage(
  run: string,
  stage?: string,
  options: DispatchOptions = {},
  cwd = process.cwd(),
): Promise<DispatchResult> {
  validateDispatchTimeoutSecs(options.timeoutSecs);
  const runDir = resolveRunDirectory(run, cwd);
  return withDispatchScope(runDir, `flow.retry:${stage ?? "failed"}`, options, async () => {
    const status = loadStatus(runDir);
    const target = stage ?? failedStageId(status);
    if (!target) {
      throw new Error("no failed stage to retry; pass --stage <stage>");
    }
    assertStageInRun(status, target);
    if (stageIsCompleted(status, target)) {
      throw new Error(`cannot retry completed stage; artifact is protected: ${target}`);
    }
    assertRetryAllowed(status, target);
    appendStageEvent(runDir, "stage.retry_requested", status, target);
    await dispatchOneStage(runDir, status, target, options, cwd);
    return { runDir, dispatched: [target] };
  });
}

export async function resumeFlow(
  run: string,
  stage?: string,
  options: DispatchOptions = {},
  cwd = process.cwd(),
): Promise<DispatchResult> {
  validateDispatchTimeoutSecs(options.timeoutSecs);
  const runDir = resolveRunDirectory(run, cwd);
  return withDispatchScope(runDir, `flow.resume:${stage ?? "next"}`, options, async () => {
    const status = loadStatus(runDir);
    const start = stage ?? failedStageId(status) ?? firstIncompleteStage(status);
    if (!start) {
      return { runDir, dispatched: [] };
    }
    assertStageInRun(status, start);
    appendStageEvent(runDir, "flow.resume_requested", status, start);
    return dispatchRemainingStages(runDir, options, cwd, start);
  });
}

function validateDispatchTimeoutSecs(timeoutSecs: number | undefined): void {
  if (timeoutSecs === undefined) {
    return;
  }
  if (
    !Number.isInteger(timeoutSecs) ||
    timeoutSecs < 1 ||
    timeoutSecs > MAX_INVOCATION_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `--timeout-secs must be between 1 and ${MAX_INVOCATION_TIMEOUT_SECONDS}`,
    );
  }
}

function withDispatchScope<T>(
  runDir: string,
  operation: string,
  options: DispatchOptions,
  action: () => Promise<T>,
): Promise<T> {
  return withInvocationScope(options, () => withRunMutationLockAsync(runDir, operation, async () => {
    assertInvocationActive();
    try {
      return await action();
    } catch (error) {
      if (invocationInterrupted()) {
        const status = loadStatus(runDir);
        const stage = status.current_stage;
        if (stage && status.stage_status[stage] === "running") {
          failStage(runDir, stage, stageAgents(status, stage).join(","));
        }
        assertInvocationActive();
      }
      throw error;
    }
  }, { entrypoint: options.entrypoint }));
}

export function flowStatus(run: string, cwd = process.cwd()): PacketStatus {
  return loadStatus(resolveRunDirectory(run, cwd));
}

export function flowEvents(run: string, cwd = process.cwd()) {
  return loadEvents(resolveRunDirectory(run, cwd));
}

async function dispatchRemainingStages(
  run: string,
  options: DispatchOptions,
  cwd: string,
  startStage?: string,
): Promise<DispatchResult> {
  const runDir = resolveRunDirectory(run, cwd);
  let status = loadStatus(runDir);
  const orderedNodes = stageNodes(status);
  const startIndex = startStage
    ? orderedNodes.findIndex((node) => node.id === startStage)
    : 0;
  const dispatched: string[] = [];
  for (const node of orderedNodes.slice(Math.max(startIndex, 0))) {
    assertInvocationActive();
    status = loadStatus(runDir);
    if (stageIsCompleted(status, node.id)) {
      continue;
    }
    const agents = stageAgents(status, node.id);
    if (agents.includes("current")) {
      setRunWaitingForStage(status, node.id);
      saveStatus(runDir, status);
      appendStageEvent(runDir, "stage.awaiting_current", status, node.id);
      return { runDir, dispatched, awaitingCurrent: node.id };
    }
    await dispatchOneStage(runDir, status, node.id, options, cwd);
    dispatched.push(node.id);
  }
  return { runDir, dispatched };
}

async function dispatchOneStage(
  runDir: string,
  status: PacketStatus,
  stage: string,
  options: DispatchOptions,
  cwd: string,
): Promise<void> {
  assertInvocationActive();
  const node = stageNodeForId(status, stage);
  assertPredecessorsCompleted(status, node.id);
  if (stageIsCompleted(status, node.id)) {
    return;
  }
  const agents = stageAgents(status, node.id);
  assertAutoDispatchAllowed(status);
  if ((status.stage_timing[stage]?.attempt_count ?? 0) > 0) {
    assertRetryAllowed(status, stage);
  }
  if (agents.length === 0) {
    throw new Error(`stage has no assigned agent: ${node.id}`);
  }
  if (agents.includes("current")) {
    throw new Error(
      `stage '${node.id}' is assigned to current; current is host-only and cannot be dispatched as a worker. Use flow prompt and flow attach for this stage.`,
    );
  }
  const isFanout = agents.length > 1;
  if (isFanout && !supportsFanoutStage(node.type)) {
    throw new Error(`stage '${node.id}' does not support multi-agent dispatch`);
  }
  assertAgentsAvailable(agents, options.configPath, cwd);
  const requestedTimeoutSecs = options.timeoutSecs;
  startStage(runDir, node.id, agents);
  if (isFanout) {
    const results = await dispatchFanoutAgents(runDir, status, node.id, agents, options, cwd);
    assertInvocationActive();
    const failures = fanoutFailures(results);
    const successes = fanoutSuccesses(results);
    for (const result of successes) {
      if (!result.reused) {
        recordStageOutput(runDir, status, node.id, result.agent, result.outputPath, true);
      }
    }
    if (node.type === "review") {
      for (const failure of failures) {
        recordReviewAgentFailure(runDir, failure.agent, failure.exitCode, node);
      }
      refreshFindingsRawReviews(runDir, node);
    }
    if (node.type === "verify") {
      writeVerificationAggregate(runDir, status, node.id, results);
    }
    if (failures.length > 0) {
      const failure = failures[0];
      failStage(runDir, node.id, failure.agent, failure.exitCode, failure.timedOut, {
        succeededAgents: successes.map((result) => result.agent),
        failures: failures.map((result) => ({
          agent: result.agent,
          actualAgent: result.actualAgent,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          errorKind: result.errorKind,
        })),
      });
      throw fanoutFailureError(node.id, failure);
    }
    if (requiresFanoutSynthesis(node.type)) {
      await synthesizeFanoutStage(runDir, status, node.id, agents, options, cwd);
    }
    const aggregateSummary = node.type === "review" || node.type === "verify"
      ? await synthesizeFanoutStageSummary(runDir, status, node.id, agents, options, cwd)
      : undefined;
    if (node.type === "decide") {
      updateReleaseVerdict(runDir, node.id, readOptional(canonicalStageOutputPath(runDir, status, node.id)));
    }
    assertInvocationActive();
    completeStage(runDir, node.id, agents.join(","), undefined, aggregateSummary);
    return;
  }
  for (const agent of agents) {
    const outputPath = isFanout
      ? stageFanoutOutputPath(runDir, status, node.id, agent)
      : stageOutputPath(runDir, status, node.id, agent);
    if (isFanout && hasCompletedFanoutOutput(runDir, status, node.id, agent, outputPath)) {
      appendEvent(runDir, "stage.agent_reused", {
        stage: node.id,
        node_id: node.id,
        stage_type: node.type,
        agent,
        path: path.relative(runDir, outputPath).split(path.sep).join("/"),
      });
      continue;
    }
    const promptPath = writePrompt(runDir, node.id, cwd, agent, { outputPath });
    protectCompletedArtifact(status, node.id, outputPath);
    mkdirSync(path.dirname(outputPath), { recursive: true });
    const result = await invokeStageAgentWithFallback(runDir, status, node.id, agent, {
      configPath: options.configPath,
      cwd,
      outputPath,
      primaryPromptPath: promptPath,
      requestedTimeoutSecs,
    });
    if (!result.success) {
      if (node.type === "review") {
        recordReviewAgentFailure(runDir, agent, result.exitCode, node);
      }
      failStage(runDir, node.id, result.actualAgent, result.exitCode, result.timedOut, {
        failures: [{
          agent,
          actualAgent: result.actualAgent,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          errorKind: result.errorKind,
        }],
      });
      throw stageAttemptFailureError(node.id, result);
    }
    recordStageOutput(runDir, status, node.id, result.actualAgent, outputPath, isFanout);
  }
  if (node.type === "review") {
    refreshFindingsRawReviews(runDir, node);
  }
  if (isFanout && requiresFanoutSynthesis(node.type)) {
    await synthesizeFanoutStage(runDir, status, node.id, agents, options, cwd);
  }
  if (node.type === "decide") {
    updateReleaseVerdict(runDir, node.id, readOptional(canonicalStageOutputPath(runDir, status, node.id)));
  }
  assertInvocationActive();
  completeStage(runDir, node.id, agents.join(","));
}

function startStage(runDir: string, stage: string, agents: string[]): void {
  const status = loadStatus(runDir);
  const now = touchStatus(status);
  const timing = {
    ...status.stage_timing[stage],
    started_at: now,
    attempt_count: status.stage_timing[stage].attempt_count + 1,
  };
  delete timing.completed_at;
  delete timing.failed_at;
  delete timing.duration_ms;
  delete timing.exit_code;
  status.stage_timing = {
    ...status.stage_timing,
    [stage]: timing,
  };
  status.run_status = "running";
  status.current_stage = stage;
  setStageStatus(status, stage, "running");
  saveStatus(runDir, status);
  appendStageEvent(runDir, "stage.started", status, stage, { agents });
}

function completeStage(
  runDir: string,
  stage: string,
  agent: string,
  attached?: { content: string; artifactPath: string; agent: string },
  aggregate?: { summary?: StageSummary; warning?: string },
): void {
  const status = loadStatus(runDir);
  assertRequiredEvidence(status, stage, runDir);
  const node = stageNodeForId(status, stage);
  if (isReleaseGateWorkflow(status) && stageNodes(status).at(-1)?.id === node.id && !status.release_verdict?.value) throw new Error("release decision must contain exactly one valid Verdict line");
  const now = touchStatus(status);
  const existingTiming = status.stage_timing[stage];
  const startedAt = existingTiming.started_at ?? now;
  const timing = {
    ...existingTiming,
    started_at: startedAt,
    completed_at: now,
    duration_ms: durationMs(startedAt, now),
    attempt_count: existingTiming.started_at
      ? existingTiming.attempt_count
      : existingTiming.attempt_count + 1,
  };
  delete timing.failed_at;
  delete timing.exit_code;
  status.stage_timing = {
    ...status.stage_timing,
    [stage]: timing,
  };
  setStageStatus(status, stage, "completed");
  if (status.summary?.origin === "runtime") {
    delete status.summary;
  }
  const nextStage = firstIncompleteStage(status);
  if (nextStage) {
    setRunWaitingForStage(status, nextStage);
  } else {
    status.run_status = "completed";
    delete status.current_stage;
  }
  if (node.type === "decide" && stageNodes(status).at(-1)?.id === node.id) {
    const sourceRef = stageArtifactFile(status, node.id);
    const decisionContent = readOptional(canonicalStageOutputPath(runDir, status, node.id));
    const parsed = extractDecisionSummary(decisionContent);
    if (parsed.content) {
      const producer = agent.split(",")[0]?.trim();
      const producerAttempt = producer ? completedAttempt(status, node.id, producer) : undefined;
      status.summary = buildActivitySummary(parsed.content, {
        source: "decider",
        origin: "producer",
        status: "completed",
        ...(producerAttempt ? { laneId: producerAttempt.lane_id, attempt: producerAttempt.attempt } : {}),
        sourceRef,
        nodeId: node.id,
        agentId: producer ? producerAttempt?.actual_agent ?? producer : null,
        generatedAt: now,
      });
      delete status.summary_warning;
    } else {
      const warning = parsed.warning ?? "invalid decision summary";
      const producer = agent.split(",")[0]?.trim();
      const producerAttempt = producer ? completedAttempt(status, node.id, producer) : undefined;
      const requestTask = readOptional(path.join(runDir, "request.md"))
        .replace(/^# Request\s*/, "")
        .trim();
      const duration = runtimeDurationText(timing.duration_ms);
      status.summary = buildActivitySummary({
        task: clipSummaryText(requestTask || status.title || runtimeStageTask(node), 100) || "运行任务",
        outcome: clipSummaryText(decisionContent.trim() ? "已完成，详见决策产物" : "已完成", 300),
        process: clipSummaryText(`最终 ${node.id} 阶段已完成${duration ? `，耗时 ${duration}` : ""}`, 200),
      }, {
        source: "runtime",
        origin: "runtime",
        status: "completed",
        ...(producerAttempt ? { laneId: producerAttempt.lane_id, attempt: producerAttempt.attempt } : {}),
        sourceRef: null,
        nodeId: node.id,
        agentId: producer ? producerAttempt?.actual_agent ?? producer : null,
        generatedAt: now,
      });
      status.summary_warning = boundSummaryWarning(warning);
    }
  }
  const recordedAggregate = recordStageSummaries(runDir, status, node, agent, now, attached);
  const aggregateAttempt = aggregate?.warning && !aggregate.summary && !recordedAggregate
    ? latestLaneAttempt(status, node.id, `${node.id}:stage-summary`)
    : undefined;
  const resolvedAggregate = aggregate?.summary
    ?? recordedAggregate
    ?? (aggregate?.warning
      ? runtimeMissingStageResult(status, node, {
          warning: aggregate.warning,
          now,
          agentId: aggregateAttempt?.actual_agent ?? null,
          trace: attemptTrace(aggregateAttempt),
          memberCount: stageAgents(status, node.id).length,
        })
      : undefined);
  if (resolvedAggregate) {
    status.stage_results = { ...(status.stage_results ?? {}), [stage]: resolvedAggregate };
  } else if (status.stage_results?.[stage]?.origin === "runtime") {
    const nextResults = { ...status.stage_results };
    delete nextResults[stage];
    if (Object.keys(nextResults).length > 0) {
      status.stage_results = nextResults;
    } else {
      delete status.stage_results;
    }
  }
  if (aggregate?.warning) {
    const existing = status.stage_summary_warnings?.[stage];
    status.stage_summary_warnings = {
      ...(status.stage_summary_warnings ?? {}),
      [stage]: existing ? `${existing}; ${aggregate.warning}` : aggregate.warning,
    };
  }
  if (status.run_status === "completed" && !status.summary) {
    const nodes = stageNodes(status);
    const completedStages = nodes.filter((item) => status.stage_status[item.id] === "completed").length;
    const lastStage = nodes.at(-1)?.id;
    const lastStageResult = lastStage ? status.stage_results?.[lastStage] : undefined;
    const lastMemberSummaries = lastStage ? status.stage_summaries?.[lastStage] : undefined;
    const lastOutcome = lastStageResult?.outcome
      ?? (lastMemberSummaries?.length === 1 ? lastMemberSummaries[0]?.outcome : undefined);
    const requestTask = readOptional(path.join(runDir, "request.md"))
      .replace(/^# Request\s*/, "")
      .trim();
    status.summary = buildActivitySummary({
      task: clipSummaryText(requestTask || status.title || runtimeStageTask(node), 100) || "运行任务",
      outcome: clipSummaryText(lastOutcome || "已完成，详见各阶段产物", 300),
      process: clipSummaryText(nodes.length ? `完成 ${completedStages}/${nodes.length} 个阶段` : "已完成", 200),
    }, {
      source: "runtime",
      origin: "runtime",
      status: "completed",
      sourceRef: null,
      generatedAt: now,
    });
  }
  saveStatus(runDir, status);
  appendStageEvent(runDir, "stage.completed", status, stage, { agent });
}

function parseStageArtifactSummary(
  runDir: string,
  node: ReturnType<typeof stageNodeForId>,
  agentId: string | null,
  artifactPath: string,
  now: string,
  content?: string,
  trace?: SummaryTrace,
  origin: "producer" | "aggregator" = "producer",
): { summary?: StageSummary; warning?: string } {
  const sourceRef = relativePacketPath(runDir, artifactPath);
  let text = content;
  if (text === undefined) {
    if (!existsSync(artifactPath)) {
      return { warning: "stage output artifact is missing" };
    }
    text = readOptional(artifactPath);
  }
  // decide reuses the run-level `agentmesh-summary` block; its task describes the whole run.
  const parsed = node.type === "decide"
    ? extractDecisionSummary(text)
    : extractStageSummary(text);
  if (parsed.content) {
    return {
      summary: buildStageSummary(parsed.content, {
        sourceRef,
        nodeId: node.id,
        agentId,
        generatedAt: now,
        origin,
        status: "completed",
        ...(trace?.laneId ? { laneId: trace.laneId } : {}),
        ...(typeof trace?.attempt === "number" ? { attempt: trace.attempt } : {}),
      }),
    };
  }
  return { warning: parsed.warning ?? "invalid stage summary" };
}

function recordStageSummaries(
  runDir: string,
  status: PacketStatus,
  node: ReturnType<typeof stageNodeForId>,
  agent: string,
  now: string,
  attached?: { content: string; artifactPath: string; agent: string },
): StageSummary | undefined {
  const summaries: StageSummary[] = [];
  const warnings: string[] = [];
  let aggregateSummary: StageSummary | undefined;
  const addSource = (source: {
    agentId: string | null;
    artifactPath: string;
    content?: string;
    label?: string;
    trace?: SummaryTrace;
  }): void => {
    const sourceRef = relativePacketPath(runDir, source.artifactPath);
    if (source.content === undefined && !existsSync(source.artifactPath)) {
      const warning = source.label
        ? `${source.label}: stage output artifact is missing`
        : `${sourceRef}: stage output artifact is missing`;
      warnings.push(warning);
      summaries.push(runtimeMissingStageSummary(status, node, {
        agentId: source.agentId,
        taskAgent: source.label ?? source.agentId ?? undefined,
        trace: source.trace,
        warning,
        now,
      }));
      return;
    }
    const parsed = parseStageArtifactSummary(runDir, node, source.agentId, source.artifactPath, now, source.content, source.trace);
    if (parsed.summary) {
      summaries.push(parsed.summary);
      return;
    }
    const warning = source.label
      ? `${source.label}: ${parsed.warning ?? "invalid stage summary"}`
      : parsed.warning ?? "invalid stage summary";
    warnings.push(warning);
    summaries.push(runtimeMissingStageSummary(status, node, {
      agentId: source.agentId,
      taskAgent: source.label ?? source.agentId ?? undefined,
      trace: source.trace,
      warning,
      now,
    }));
  };
  if (attached) {
    addSource({ agentId: attached.agent, artifactPath: attached.artifactPath, content: attached.content });
  } else if (node.type === "review") {
    const laneAgents = stageAgents(status, node.id);
    if (laneAgents.length === 0) {
      addSource({ agentId: null, artifactPath: canonicalStageOutputPath(runDir, status, node.id) });
    } else {
      for (const laneAgent of laneAgents) {
        const attempt = completedAttempt(status, node.id, laneAgent);
        addSource({
          agentId: attempt?.actual_agent ?? laneAgent,
          trace: attemptTrace(attempt),
          artifactPath: reviewOutputPathForNode(runDir, node, laneAgent),
          label: laneAgent,
        });
      }
    }
  } else if (node.type === "verify" && stageAgents(status, node.id).length > 1) {
    for (const laneAgent of stageAgents(status, node.id)) {
      const attempt = completedAttempt(status, node.id, laneAgent);
      addSource({
        agentId: attempt?.actual_agent ?? laneAgent,
        trace: attemptTrace(attempt),
        artifactPath: stageFanoutOutputPath(runDir, status, node.id, laneAgent),
        label: laneAgent,
      });
    }
  } else if ((node.type === "plan" || node.type === "decide") && stageAgents(status, node.id).length > 1) {
    const laneAgents = stageAgents(status, node.id);
    for (const laneAgent of laneAgents) {
      const attempt = completedMemberAttempt(status, node.id, laneAgent);
      addSource({
        agentId: attempt?.actual_agent ?? laneAgent,
        trace: attemptTrace(attempt),
        artifactPath: stageFanoutOutputPath(runDir, status, node.id, laneAgent),
        label: laneAgent,
      });
    }
    const canonicalPath = canonicalStageOutputPath(runDir, status, node.id);
    const sourceRef = relativePacketPath(runDir, canonicalPath);
    const synthesisAttempt = completedLaneAttempt(status, node.id, `${node.id}:synthesis`);
    const controller = agent.split(",")[0]?.trim() || laneAgents[0] || null;
    const fallbackAgentId = synthesisAttempt?.actual_agent ?? controller;
    if (!existsSync(canonicalPath)) {
      const warning = `${sourceRef}: stage output artifact is missing`;
      warnings.push(warning);
      aggregateSummary = runtimeMissingStageResult(status, node, {
        warning, now, agentId: fallbackAgentId, trace: attemptTrace(synthesisAttempt), memberCount: laneAgents.length,
      });
    } else {
      const parsed = parseStageArtifactSummary(
        runDir,
        node,
        fallbackAgentId,
        canonicalPath,
        now,
        undefined,
        attemptTrace(synthesisAttempt),
        "aggregator",
      );
      if (parsed.summary) {
        aggregateSummary = parsed.summary;
      } else {
        const warning = parsed.warning ?? "invalid stage summary";
        warnings.push(`${sourceRef}: ${warning}`);
        aggregateSummary = runtimeMissingStageResult(status, node, {
          warning, now, agentId: fallbackAgentId, trace: attemptTrace(synthesisAttempt), memberCount: laneAgents.length,
        });
      }
    }
  } else {
    const producer = agent.split(",")[0]?.trim() || null;
    const attempt = producer ? completedAttempt(status, node.id, producer) : undefined;
    addSource({
      agentId: producer ? attempt?.actual_agent ?? producer : null,
      trace: attemptTrace(attempt),
      artifactPath: canonicalStageOutputPath(runDir, status, node.id),
    });
  }
  const nextSummaries = { ...(status.stage_summaries ?? {}) };
  if (summaries.length > 0) {
    nextSummaries[node.id] = summaries;
  } else {
    delete nextSummaries[node.id];
  }
  if (Object.keys(nextSummaries).length > 0) {
    status.stage_summaries = nextSummaries;
  } else {
    delete status.stage_summaries;
  }
  const nextWarnings = { ...(status.stage_summary_warnings ?? {}) };
  if (warnings.length > 0) {
    nextWarnings[node.id] = warnings.join("; ");
  } else {
    delete nextWarnings[node.id];
  }
  if (Object.keys(nextWarnings).length > 0) {
    status.stage_summary_warnings = nextWarnings;
  } else {
    delete status.stage_summary_warnings;
  }
  return aggregateSummary;
}

type SummaryTrace = { laneId?: string; attempt?: number };

function completedAttempt(
  status: PacketStatus,
  nodeId: string,
  laneAgent: string,
) {
  const attempts = status.stage_attempts[nodeId] ?? [];
  return attempts
    .filter((attempt) => attempt.status === "completed"
      && attempt.lane_id !== `${nodeId}:stage-summary`
      && (attempt.lane_id === `${nodeId}:${laneAgent}` || attempt.primary_agent === laneAgent))
    .at(-1);
}

function completedMemberAttempt(
  status: PacketStatus,
  nodeId: string,
  laneAgent: string,
) {
  return (status.stage_attempts[nodeId] ?? [])
    .filter((attempt) => attempt.status === "completed"
      && attempt.lane_id !== `${nodeId}:stage-summary`
      && attempt.lane_id !== `${nodeId}:synthesis`
      && (attempt.lane_id === `${nodeId}:${laneAgent}` || attempt.primary_agent === laneAgent))
    .at(-1);
}

function completedLaneAttempt(status: PacketStatus, nodeId: string, laneId: string) {
  return (status.stage_attempts[nodeId] ?? [])
    .filter((attempt) => attempt.status === "completed" && attempt.lane_id === laneId)
    .at(-1);
}

function attemptTrace(attempt: { lane_id: string; attempt: number } | undefined): SummaryTrace | undefined {
  return attempt ? { laneId: attempt.lane_id, attempt: attempt.attempt } : undefined;
}

function failedAttempt(status: PacketStatus, stage: string, detail: StageFailureDetail) {
  return (status.stage_attempts[stage] ?? [])
    .filter((attempt) => (attempt.status === "failed" || attempt.status === "timed_out")
      && (attempt.lane_id === `${stage}:${detail.agent}` || attempt.primary_agent === detail.agent))
    .at(-1);
}

function assertRequiredEvidence(status: PacketStatus, stage: string, runDir: string): void {
  const node = stageNodeForId(status, stage);
  const verificationNodes = stageNodes(status).filter((candidate) => candidate.type === "verify");
  if (node.type === "verify") {
    const report = canonicalStageOutputPath(runDir, status, node.id);
    if (!existsSync(report)) throw new Error(`verification report is missing: ${node.id}`);
    if (!readOptional(report).trim()) throw new Error(`verification report must not be empty: ${node.id}`);
  }
  if (node.type === "review") {
    for (const verification of verificationNodes) {
      const report = canonicalStageOutputPath(runDir, status, verification.id);
      if (!existsSync(report)) throw new Error(`cannot complete review before verification evidence exists: ${verification.id}`);
      if (!readOptional(report).trim()) throw new Error(`cannot complete review with an empty verification report: ${verification.id}`);
    }
  }
}

const RUNTIME_STAGE_TASK_LABELS: Record<string, string> = {
  plan: "制定计划",
  execute: "执行任务",
  verify: "验证结果",
  review: "审查产物",
  decide: "汇总结论",
  scope: "界定范围",
  gate: "汇总门禁",
  archive: "整理归档",
  run: "运行任务",
};

function clipSummaryText(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, max - 1))}…`;
}

function runtimeStageTask(node: ReturnType<typeof stageNodeForId>, agent?: string): string {
  const base = node.type.replace(/_\d+$/, "");
  let label = RUNTIME_STAGE_TASK_LABELS[base] ?? `${base} 阶段`;
  if (node.occurrence > 1 && base === "verify") {
    label = "回归验证";
  } else if (node.occurrence > 1 && base === "review") {
    label = "复审修复结果";
  }
  return clipSummaryText(agent ? `${label}（${agent}）` : label, 100);
}

function runtimeFailureReason(detail: StageFailureDetail): string {
  if (detail.timedOut) {
    return "执行超时";
  }
  if (typeof detail.exitCode === "number") {
    return `退出码 ${detail.exitCode}`;
  }
  if (detail.errorKind) {
    return `执行失败（${detail.errorKind}）`;
  }
  return "执行失败";
}

function runtimeDurationText(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return "";
  }
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function latestLaneAttempt(status: PacketStatus, nodeId: string, laneId: string) {
  return (status.stage_attempts[nodeId] ?? []).filter((attempt) => attempt.lane_id === laneId).at(-1);
}

function runtimeMissingStageSummary(
  status: PacketStatus,
  node: ReturnType<typeof stageNodeForId>,
  options: { agentId: string | null; taskAgent?: string; trace?: SummaryTrace; warning: string; now: string },
): StageSummary {
  const attempts = status.stage_attempts[node.id] ?? [];
  const matching = options.trace?.laneId ? attempts.filter((attempt) => attempt.lane_id === options.trace!.laneId) : attempts;
  const duration = runtimeDurationText(status.stage_timing[node.id]?.duration_ms);
  return buildStageSummary({
    task: runtimeStageTask(node, options.taskAgent),
    outcome: "已完成，详见产物",
    process: clipSummaryText(`完成尝试 ${Math.max(matching.length, 1)} 次${duration ? `，耗时 ${duration}` : ""}`, 200),
  }, {
    sourceRef: null,
    nodeId: node.id,
    agentId: options.agentId,
    generatedAt: options.now,
    origin: "runtime",
    status: "completed",
    ...(options.trace?.laneId ? { laneId: options.trace.laneId } : {}),
    ...(typeof options.trace?.attempt === "number" ? { attempt: options.trace.attempt } : {}),
  });
}

function runtimeMissingStageResult(
  status: PacketStatus,
  node: ReturnType<typeof stageNodeForId>,
  options: { warning: string; now: string; agentId?: string | null; trace?: SummaryTrace; memberCount?: number },
): StageSummary {
  const duration = runtimeDurationText(status.stage_timing[node.id]?.duration_ms);
  const processParts = [
    typeof options.memberCount === "number" && options.memberCount > 0 ? `共 ${options.memberCount} 个成员完成` : "",
    duration ? `耗时 ${duration}` : "",
  ].filter(Boolean);
  return buildStageSummary({
    task: runtimeStageTask(node),
    outcome: "已完成，详见阶段产物",
    ...(processParts.length ? { process: clipSummaryText(processParts.join("，"), 200) } : {}),
  }, {
    sourceRef: null,
    nodeId: node.id,
    agentId: options.agentId ?? null,
    generatedAt: options.now,
    origin: "runtime",
    status: "completed",
    ...(options.trace?.laneId ? { laneId: options.trace.laneId } : {}),
    ...(typeof options.trace?.attempt === "number" ? { attempt: options.trace.attempt } : {}),
  });
}

function runtimeLaneAttemptCount(status: PacketStatus, stage: string, detail: StageFailureDetail): number {
  const attempts = status.stage_attempts[stage] ?? [];
  return attempts.filter((attempt) =>
    attempt.primary_agent === detail.agent || attempt.lane_id === `${stage}:${detail.agent}`
  ).length;
}

function recordFailedStageSummaries(
  runDir: string,
  status: PacketStatus,
  node: ReturnType<typeof stageNodeForId>,
  failedAgent: string,
  exitCode: number | undefined,
  timedOut: boolean,
  context: StageFailureSummaryContext | undefined,
  now: string,
): void {
  const synthesisFailure = context?.synthesisFailure;
  const failures: StageFailureDetail[] = context?.failures?.length
    ? context.failures
    : synthesisFailure
      ? []
      : failedAgent.split(",").map((agent) => agent.trim()).filter(Boolean)
        .map((agent) => ({ agent, actualAgent: agent, exitCode, timedOut }));
  if (failures.length === 0 && !synthesisFailure) {
    failures.push({ agent: failedAgent || "agent", actualAgent: failedAgent || undefined, exitCode, timedOut });
  }
  const failureByAgent = new Map<string, StageFailureDetail>();
  for (const failure of failures) {
    if (!failureByAgent.has(failure.agent)) {
      failureByAgent.set(failure.agent, failure);
    }
  }
  const succeeded = new Set(context?.succeededAgents ?? []);
  const assigned = stageAgents(status, node.id);
  const ordered: string[] = [];
  for (const agent of [...assigned, ...succeeded, ...failureByAgent.keys()]) {
    if (!ordered.includes(agent)) {
      ordered.push(agent);
    }
  }
  const summaries: StageSummary[] = [];
  const warnings: string[] = [];
  const duration = runtimeDurationText(status.stage_timing[node.id]?.duration_ms);
  let successCount = 0;
  for (const laneAgent of ordered) {
    const failure = failureByAgent.get(laneAgent);
    if (failure) {
      const attemptCount = Math.max(1, runtimeLaneAttemptCount(status, node.id, failure));
      const failureAttempt = failedAttempt(status, node.id, failure);
      summaries.push(buildStageSummary({
        task: runtimeStageTask(node, failure.agent),
        outcome: clipSummaryText(`未产出：${runtimeFailureReason(failure)}`, 300),
        process: clipSummaryText(`失败尝试 ${attemptCount} 次${duration ? `，耗时 ${duration}` : ""}`, 200),
      }, {
        sourceRef: null,
        nodeId: node.id,
        agentId: failure.actualAgent ?? failure.agent,
        generatedAt: now,
        origin: "runtime",
        status: failure.timedOut ? "timed_out" : "failed",
        ...(failureAttempt ? { laneId: failureAttempt.lane_id, attempt: failureAttempt.attempt } : {}),
      }));
      continue;
    }
    if (!succeeded.has(laneAgent)) {
      continue;
    }
    successCount += 1;
    const supportsLaneSummary = node.type === "review"
      || ((node.type === "verify" || node.type === "plan" || node.type === "decide") && assigned.length > 1);
    if (!supportsLaneSummary) {
      continue;
    }
    const artifactPath = node.type === "review"
      ? reviewOutputPathForNode(runDir, node, laneAgent)
      : stageFanoutOutputPath(runDir, status, node.id, laneAgent);
    const attempt = completedAttempt(status, node.id, laneAgent);
    const agentId = attempt?.actual_agent ?? laneAgent;
    const parsed = parseStageArtifactSummary(runDir, node, agentId, artifactPath, now, undefined, attemptTrace(attempt));
    if (parsed.summary) {
      summaries.push(parsed.summary);
    } else {
      const warning = `${laneAgent}: ${parsed.warning ?? "invalid stage summary"}`;
      warnings.push(warning);
      summaries.push(runtimeMissingStageSummary(status, node, {
        agentId,
        taskAgent: laneAgent,
        trace: attemptTrace(attempt),
        warning,
        now,
      }));
    }
  }
  const failureDetails = [...failureByAgent.values()];
  const memberCount = successCount + failureDetails.length;
  const failureParts = failureDetails.map((failure) => `${failure.agent} ${runtimeFailureReason(failure)}`);
  const synthesisFailureReason = synthesisFailure ? runtimeFailureReason(synthesisFailure) : "";
  let resultOutcome: string;
  if (synthesisFailure) {
    resultOutcome = `未产出：阶段合成失败（${synthesisFailureReason}）`;
  } else if (successCount > 0 && failureDetails.length > 0) {
    resultOutcome = `部分成员失败：成功 ${successCount} 个，失败 ${failureDetails.length} 个（${failureParts.join("，")}）`;
  } else if (failureDetails.length > 1) {
    resultOutcome = `阶段失败：${failureParts.join("，")}`;
  } else {
    resultOutcome = `未产出：${runtimeFailureReason(failureDetails[0]!)}`;
  }
  const attemptCount = status.stage_attempts[node.id]?.length ?? 0;
  const resultProcess = synthesisFailure
    ? [
        memberCount > 0 ? `共 ${memberCount} 个成员完成` : "",
        `合成尝试 1 次${duration ? `，耗时 ${duration}` : ""}`,
      ].filter(Boolean).join("，")
    : [
        memberCount > 1 ? `共 ${memberCount} 个成员，成功 ${successCount} 个，失败 ${failureDetails.length} 个` : "",
        `尝试 ${Math.max(attemptCount, failureDetails.length, 1)} 次`,
        duration ? `耗时 ${duration}` : "",
      ].filter(Boolean).join("，");
  const resultSummary = buildStageSummary({
    task: runtimeStageTask(node),
    outcome: clipSummaryText(resultOutcome, 300),
    process: clipSummaryText(resultProcess, 200),
  }, {
    sourceRef: null,
    nodeId: node.id,
    agentId: synthesisFailure?.actualAgent ?? null,
    generatedAt: now,
    origin: "runtime",
    status: synthesisFailure
      ? synthesisFailure.timedOut ? "timed_out" : "failed"
      : successCount > 0 && failureDetails.length > 0
        ? "partial"
        : timedOut ? "timed_out" : "failed",
  });
  status.stage_summaries = { ...(status.stage_summaries ?? {}), [node.id]: summaries };
  status.stage_results = { ...(status.stage_results ?? {}), [node.id]: resultSummary };
  const nextWarnings = { ...(status.stage_summary_warnings ?? {}) };
  if (warnings.length > 0) {
    nextWarnings[node.id] = warnings.join("; ");
  } else {
    delete nextWarnings[node.id];
  }
  if (Object.keys(nextWarnings).length > 0) {
    status.stage_summary_warnings = nextWarnings;
  } else {
    delete status.stage_summary_warnings;
  }
  const primaryFailure = synthesisFailure ?? failureDetails[0]!;
  const firstAttempt = failedAttempt(status, node.id, primaryFailure);
  const reason = synthesisFailure
    ? `阶段合成${synthesisFailure.timedOut ? "超时" : "失败"}（${synthesisFailureReason}）`
    : failureParts.length > 1 ? failureParts.join("，") : runtimeFailureReason(primaryFailure);
  const runOutcome = `${timedOut ? "运行超时" : "运行失败"}：${node.id} 阶段未完成（${reason}）`;
  const requestTask = readOptional(path.join(runDir, "request.md"))
    .replace(/^# Request\s*/, "")
    .trim();
  status.summary = buildActivitySummary({
    task: clipSummaryText(requestTask || status.title || runtimeStageTask(node), 100) || "运行任务",
    outcome: clipSummaryText(runOutcome, 300),
    process: clipSummaryText(resultProcess, 200),
  }, {
    source: "runtime",
    origin: "runtime",
    status: timedOut ? "timed_out" : "failed",
    ...(firstAttempt ? { laneId: firstAttempt.lane_id, attempt: firstAttempt.attempt } : {}),
    sourceRef: null,
    nodeId: node.id,
    agentId: primaryFailure.actualAgent ?? primaryFailure.agent,
    generatedAt: now,
  });
  delete status.summary_warning;
}

function failStage(
  runDir: string,
  stage: string,
  agent: string,
  exitCode?: number,
  timedOut = false,
  summaryContext?: StageFailureSummaryContext,
): void {
  const status = loadStatus(runDir);
  const now = touchStatus(status);
  const existingTiming = status.stage_timing[stage];
  const startedAt = existingTiming.started_at ?? now;
  const timing = {
    ...existingTiming,
    started_at: startedAt,
    failed_at: now,
    duration_ms: durationMs(startedAt, now),
    exit_code: exitCode ?? null,
    attempt_count: existingTiming.started_at
      ? existingTiming.attempt_count
      : existingTiming.attempt_count + 1,
  };
  delete timing.completed_at;
  status.stage_timing = {
    ...status.stage_timing,
    [stage]: timing,
  };
  status.run_status = timedOut ? "timed_out" : "failed";
  status.current_stage = stage;
  setStageStatus(status, stage, timedOut ? "timed_out" : "failed");
  recordFailedStageSummaries(
    runDir,
    status,
    stageNodeForId(status, stage),
    agent,
    exitCode,
    timedOut,
    summaryContext,
    now,
  );
  saveStatus(runDir, status);
  appendStageEvent(runDir, "stage.failed", status, stage, {
    agent,
    exit_code: exitCode ?? null,
  });
}

async function invokeAgentForStageAsync(
  runDir: string,
  stage: string,
  agent: string,
  input: Parameters<typeof runAgentCallAsync>[0],
): Promise<AgentCallResult> {
  assertInvocationActive();
  startAgentTiming(runDir, stage, agent);
  let result: Awaited<ReturnType<typeof runAgentCallAsync>>;
  try {
    const attachments = invocationAttachments(loadStatus(runDir).attachments, runDir);
    result = await runAgentCallAsync({ ...input, ...(attachments.length ? { attachments } : {}) });
    assertInvocationActive();
  } catch (error) {
    failAgentTiming(runDir, stage, agent, undefined, agentCallTimingFromError(error));
    throw error;
  }
  const exitCode = result.exitCode;
  if (exitCode === 0) {
    completeAgentTiming(runDir, stage, agent, result.timing);
  } else {
    failAgentTiming(runDir, stage, agent, exitCode, result.timing);
  }
  return result;
}

async function dispatchFanoutAgents(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agents: string[],
  options: DispatchOptions,
  cwd: string,
): Promise<FanoutAgentResult[]> {
  const adapterTimeoutSecs = options.timeoutSecs;
  const configuredAgents = loadAgents(options.configPath, cwd);
  const frozenModes = status.stage_lane_modes?.[stage];
  const fallbackAgents = status.stage_fallbacks[stage]?.agents.map(candidate => candidate.agent) ?? [];
  const canRunReadOnly = (agent: string) => {
    const configured = configuredAgents[agent];
    return Boolean(configured && isReadOnlyCapableAgent(configured));
  };
  const concurrency = status.stage_lane_modes
    ? (fanoutConcurrencyLimit(status) ?? LEGACY_FANOUT_CONCURRENCY)
    : LEGACY_FANOUT_CONCURRENCY;
  // Frozen read-only lanes stay read-only even with a single fanout slot;
  // serial execution must not widen their provider permissions.
  const laneMode = (agent: string): LaneAccessMode => frozenModes?.[agent] === "read"
    && canRunReadOnly(agent)
    && fallbackAgents.every(canRunReadOnly)
    ? "read"
    : "write";
  const pending: Array<{
    agent: string;
    promptPath: string;
    outputPath: string;
    mode: LaneAccessMode;
  }> = [];
  const results: FanoutAgentResult[] = [];
  const deferredLogs: Array<{ agent: string; stdout?: string; stderr?: string }> = [];

  for (const agent of agents) {
    const outputPath = stageFanoutOutputPath(runDir, status, stage, agent);
    if (hasCompletedFanoutOutput(runDir, status, stage, agent, outputPath)) {
      appendEvent(runDir, "stage.agent_reused", {
        stage,
        node_id: stage,
        stage_type: stageNodeForId(status, stage).type,
        agent,
        path: path.relative(runDir, outputPath).split(path.sep).join("/"),
        exit_code: 0,
        timed_out: false,
        duration_ms: 0,
      });
      results.push({
        agent,
        outputPath,
        reused: true,
        exitCode: 0,
        timedOut: false,
        timing: { total_ms: 0 },
      });
      continue;
    }
    const mode = status.stage_lane_modes ? laneMode(agent) : "write";
    const promptPath = writePrompt(runDir, stage, cwd, agent, { outputPath, readOnly: mode === "read" });
    protectCompletedArtifact(status, stage, outputPath);
    mkdirSync(path.dirname(outputPath), { recursive: true });
    pending.push({ agent, promptPath, outputPath, mode });
  }

  // Record the access mode actually resolved for this dispatch, so a lane
  // downgraded to write (for example after its agent config changed) is not
  // still advertised as read in status.json.
  if (status.stage_lane_modes) {
    const nextModes = { ...(status.stage_lane_modes[stage] ?? {}) };
    let changed = false;
    for (const item of pending) {
      if (nextModes[item.agent] !== item.mode) { nextModes[item.agent] = item.mode; changed = true; }
    }
    if (changed) {
      status.stage_lane_modes = { ...status.stage_lane_modes, [stage]: nextModes };
      saveStatus(runDir, status);
      appendEvent(runDir, "stage.lane_modes_resolved", {
        stage, node_id: stage, stage_type: stageNodeForId(status, stage).type, modes: nextModes,
      });
    }
  }

  const runWorker = async ({ agent, promptPath, outputPath, mode }: typeof pending[number]): Promise<FanoutAgentResult> => {
    const node = stageNodeForId(status, stage);
    const relativeOutputPath = path.relative(runDir, outputPath).split(path.sep).join("/");
    try {
      assertInvocationActive();
      appendEvent(runDir, "stage.agent_started", {
        stage: node.id,
        node_id: node.id,
        stage_type: node.type,
        agent,
        path: relativeOutputPath,
        access_mode: mode,
        exit_code: null,
        timed_out: false,
        duration_ms: null,
      });
      const attemptResult = await invokeStageAgentWithFallback(runDir, status, stage, agent, {
        configPath: options.configPath,
        cwd,
        outputPath,
        primaryPromptPath: promptPath,
        requestedTimeoutSecs: adapterTimeoutSecs,
        readOnly: mode === "read",
        deferredLogs,
        permitWaitMs: DEFAULT_PERMIT_WAIT_MS,
      });
      appendEvent(
        runDir,
        attemptResult.success ? "stage.agent_completed" : "stage.agent_failed",
        {
          stage: node.id,
          node_id: node.id,
          stage_type: node.type,
          agent,
          ...(attemptResult.actualAgent === agent ? {} : { actual_agent: attemptResult.actualAgent }),
          path: relativeOutputPath,
          access_mode: mode,
          exit_code: attemptResult.exitCode ?? null,
          timed_out: attemptResult.timedOut ?? false,
          ...(attemptResult.errorKind ? { error_kind: attemptResult.errorKind } : {}),
          ...(attemptResult.permitWaitMs === undefined ? {} : { permit_wait_ms: attemptResult.permitWaitMs }),
          duration_ms: attemptResult.timing?.total_ms ?? null,
        },
      );
      return {
        agent,
        actualAgent: attemptResult.actualAgent,
        outputPath,
        reused: false,
        readOnly: mode === "read",
        exitCode: attemptResult.exitCode,
        error: attemptResult.success ? undefined : attemptResult.error,
        errorKind: attemptResult.errorKind,
        permitWaitMs: attemptResult.permitWaitMs,
        timing: attemptResult.timing,
        usage: attemptResult.usage,
        stdout: attemptResult.stdout,
        stderr: attemptResult.stderr,
        timedOut: attemptResult.timedOut ?? false,
      };
    } catch (error) {
      return {
        agent,
        outputPath,
        reused: false,
        readOnly: mode === "read",
        error,
        timing: agentCallTimingFromError(error),
      };
    }
  };

  // Read lanes run as a shared batch up to the frozen fanout limit. A write
  // lane is an exclusive barrier: it runs alone after earlier read lanes
  // settle, so no write permit waits behind a long model invocation.
  const settled: FanoutAgentResult[] = [];
  let cursor = 0;
  while (cursor < pending.length) {
    const item = pending[cursor]!;
    if (item.mode === "write" || concurrency <= 1) {
      settled.push(await runWorker(item));
      cursor += 1;
      continue;
    }
    const batch: typeof pending = [];
    while (cursor < pending.length && pending[cursor]!.mode === "read") {
      batch.push(pending[cursor]!);
      cursor += 1;
    }
    settled.push(...await mapWithConcurrency(batch, concurrency, runWorker));
  }

  // Read-only providers cannot write final artifacts. Publish every successful
  // in-memory answer only after all lanes settled, so no reviewer can observe
  // another lane's partial output or raw log during the same isolated fanout
  // stage. Read-only lane logs are buffered the same way and flushed here.
  for (const log of deferredLogs) writeAgentLogs(runDir, stage, log.agent, log);
  const publishable = settled.filter(
    result => !result.reused && result.readOnly && result.error === undefined && result.exitCode === 0,
  );
  const published = new Map(
    (await writeProtectedRuntimeOutputs(publishable.map(result => ({
      outputPath: result.outputPath,
      content: result.stdout ?? "",
    })))).map(outcome => [outcome.outputPath, outcome]),
  );
  for (const result of publishable) {
    const outcome = published.get(result.outputPath);
    const error = outcome?.error;
    if (error === undefined) continue;
    // Publication waits for one shared exclusive write permit after the lanes
    // settled. Classify and record that failure instead of letting an
    // unlabelled exception escape the stage.
    const permitError = agentCallPermitError(error);
    const errorKind = permitError?.code ?? "publish_failed";
    const laneId = primaryInvocationForAgent(status, stage, result.agent)?.lane_id ?? `${stage}:${result.agent}`;
    const prior = (loadStatus(runDir).stage_attempts[stage] ?? []).filter(attempt => attempt.lane_id === laneId).at(-1);
    result.error = error;
    result.errorKind = errorKind;
    result.permitWaitMs = permitError?.waitMs;
    result.exitCode = undefined;
    appendEvent(runDir, "stage.agent_publish_failed", {
      stage,
      node_id: stage,
      stage_type: stageNodeForId(status, stage).type,
      agent: result.agent,
      path: path.relative(runDir, result.outputPath).split(path.sep).join("/"),
      error_kind: errorKind,
      ...(permitError?.waitMs === undefined ? {} : { permit_wait_ms: permitError.waitMs }),
    });
    recordStageAttempt(runDir, stage, {
      laneId,
      primaryAgent: result.agent,
      requestedAgent: result.agent,
      actualAgent: prior?.actual_agent ?? result.actualAgent ?? result.agent,
      ...(prior?.fallback_from ? { fallbackFrom: prior.fallback_from } : {}),
      timeoutSeconds: prior?.timeout_seconds ?? null,
      status: "failed",
      startedAt: prior?.started_at ?? new Date().toISOString(),
      completedAt: new Date().toISOString(),
      errorKind,
      error: errorMessage(error),
      permitWaitMs: permitError?.waitMs,
      kind: "publish",
    });
  }

  const settledByAgent = new Map(settled.map((result) => [result.agent, result]));
  return agents.map((agent) =>
    results.find((result) => result.agent === agent) ?? settledByAgent.get(agent) ??
      {
        agent,
        outputPath: stageFanoutOutputPath(runDir, status, stage, agent),
        reused: false,
        error: new Error(`stage '${stage}' did not produce a result for agent '${agent}'`),
      },
  );
}

function startAgentTiming(runDir: string, stage: string, agent: string): void {
  const status = loadStatus(runDir);
  const now = touchStatus(status);
  const stageAgentsTiming = status.agent_timing[stage] ?? {};
  const previous = stageAgentsTiming[agent] ?? { attempt_count: 0 };
  const timing = {
    ...previous,
    started_at: now,
    attempt_count: previous.attempt_count + 1,
  };
  delete timing.completed_at;
  delete timing.failed_at;
  delete timing.duration_ms;
  delete timing.exit_code;
  status.agent_timing = {
    ...status.agent_timing,
    [stage]: {
      ...stageAgentsTiming,
      [agent]: timing,
    },
  };
  saveStatus(runDir, status);
}

function completeAgentTiming(
  runDir: string,
  stage: string,
  agent: string,
  runtimeTiming?: Partial<AgentCallRuntimeTiming>,
): void {
  const status = loadStatus(runDir);
  const now = touchStatus(status);
  const stageAgentsTiming = status.agent_timing[stage] ?? {};
  const existingTiming = stageAgentsTiming[agent] ?? { attempt_count: 0 };
  const startedAt = existingTiming.started_at ?? now;
  const timing = {
    ...existingTiming,
    ...runtimeTiming,
    started_at: startedAt,
    completed_at: now,
    duration_ms: durationMs(startedAt, now),
  };
  delete timing.failed_at;
  delete timing.exit_code;
  status.agent_timing = {
    ...status.agent_timing,
    [stage]: {
      ...stageAgentsTiming,
      [agent]: timing,
    },
  };
  saveStatus(runDir, status);
}

function failAgentTiming(
  runDir: string,
  stage: string,
  agent: string,
  exitCode?: number,
  runtimeTiming?: Partial<AgentCallRuntimeTiming>,
): void {
  const status = loadStatus(runDir);
  const now = touchStatus(status);
  const stageAgentsTiming = status.agent_timing[stage] ?? {};
  const existingTiming = stageAgentsTiming[agent] ?? { attempt_count: 0 };
  const startedAt = existingTiming.started_at ?? now;
  const timing = {
    ...existingTiming,
    ...runtimeTiming,
    started_at: startedAt,
    failed_at: now,
    duration_ms: durationMs(startedAt, now),
    exit_code: exitCode ?? null,
  };
  delete timing.completed_at;
  status.agent_timing = {
    ...status.agent_timing,
    [stage]: {
      ...stageAgentsTiming,
      [agent]: timing,
    },
  };
  saveStatus(runDir, status);
}

function touchStatus(status: PacketStatus): string {
  const now = new Date().toISOString();
  status.updated_at = now;
  return now;
}

function durationMs(startedAt: string, completedAt: string): number {
  const started = Date.parse(startedAt);
  const completed = Date.parse(completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed)) {
    return 0;
  }
  return Math.max(0, completed - started);
}

function recordStageOutput(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agent: string,
  outputPath: string,
  isFanout: boolean,
): void {
  const node = stageNodeForId(status, stage);
  if (node.type === "review") {
    recordRawReviewOutputArtifact(runDir, agent, outputPath, node);
    return;
  }
  if (isFanout) {
    const artifact = fanoutOutputArtifactName(node.id, agent);
    recordArtifact(runDir, artifact, outputPath, "stage-output", node.id, agent);
    appendEvent(runDir, "artifact.written", {
      artifact,
      path: path.relative(runDir, outputPath).split(path.sep).join("/"),
      stage: node.id,
      node_id: node.id,
      stage_type: node.type,
      agent,
    });
    return;
  }
  recordArtifact(runDir, stageArtifactName(status, stage), outputPath, "markdown", node.id, agent);
  appendEvent(runDir, "artifact.written", {
    artifact: stageArtifactName(status, stage),
    path: path.relative(runDir, outputPath).split(path.sep).join("/"),
    stage: node.id,
    node_id: node.id,
    stage_type: node.type,
    agent,
  });
}

async function invokeStageAgentWithFallback(
  runDir: string,
  status: PacketStatus,
  stage: string,
  primaryAgent: string,
  options: {
    configPath?: string;
    cwd: string;
    outputPath: string;
    primaryPromptPath: string;
    requestedTimeoutSecs?: number;
    readOnly?: boolean;
    deferredLogs?: Array<{ agent: string; stdout?: string; stderr?: string }>;
    permitWaitMs?: number;
  },
): Promise<StageAgentAttemptResult> {
  const primaryInvocation = primaryInvocationForAgent(status, stage, primaryAgent);
  const primaryResult = await invokeStageAgentAttempt(runDir, status, stage, {
    configPath: options.configPath,
    cwd: options.cwd,
    agent: primaryAgent,
    primaryAgent,
    requestedAgent: primaryAgent,
    laneId: primaryInvocation?.lane_id ?? `${stage}:${primaryAgent}`,
    outputPath: options.outputPath,
    promptPath: options.primaryPromptPath,
    timeoutSecs: options.requestedTimeoutSecs ?? primaryInvocation?.timeout_seconds ?? undefined,
    readOnly: options.readOnly,
    deferredLogs: options.deferredLogs,
    permitWaitMs: options.permitWaitMs,
  });
  assertInvocationActive();
  if (primaryResult.success) {
    return primaryResult;
  }

  const policy = status.stage_failure_policies[stage];
  if (policy?.mode === "terminal") {
    return primaryResult;
  }
  // Failed lanes share the node-level fallback candidate list and logs. Run
  // fallbacks one at a time after the primary batch settles or fails, even
  // when the failed primaries were read-only lanes running in parallel.
  return withStageFallbackLock(`${runDir}\0${stage}`, async () => {
    const fallback = status.stage_fallbacks[stage];
    const maxAttempts = Math.max(1, fallback?.max_attempts_per_agent ?? 1);
    let lastResult = primaryResult;
    for (const candidate of fallback?.agents ?? []) {
      for (let index = 0; index < maxAttempts; index += 1) {
        assertInvocationActive();
        const promptPath = writePrompt(runDir, stage, options.cwd, candidate.agent, { outputPath: options.outputPath, readOnly: options.readOnly });
        const fallbackResult = await invokeStageAgentAttempt(runDir, status, stage, {
          configPath: options.configPath,
          cwd: options.cwd,
          agent: candidate.agent,
          primaryAgent,
          requestedAgent: candidate.agent,
          fallbackFrom: primaryAgent,
          laneId: `${stage}:${candidate.agent}`,
          outputPath: options.outputPath,
          promptPath,
          timeoutSecs: options.requestedTimeoutSecs ?? candidate.timeout_seconds,
          readOnly: options.readOnly,
          deferredLogs: options.deferredLogs,
          permitWaitMs: options.permitWaitMs,
        });
        assertInvocationActive();
        lastResult = fallbackResult;
        if (fallbackResult.success) {
          return fallbackResult;
        }
      }
    }
    return lastResult;
  });
}

const stageFallbackLocks = new Map<string, Promise<void>>();
async function withStageFallbackLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = stageFallbackLocks.get(key) ?? Promise.resolve();
  const current = previous.then(action, action);
  const barrier = current.then(() => undefined, () => undefined);
  stageFallbackLocks.set(key, barrier);
  void barrier.finally(() => {
    if (stageFallbackLocks.get(key) === barrier) stageFallbackLocks.delete(key);
  });
  return current;
}

async function invokeStageAgentAttempt(
  runDir: string,
  status: PacketStatus,
  stage: string,
  options: {
    configPath?: string;
    cwd: string;
    agent: string;
    primaryAgent: string;
    requestedAgent: string;
    fallbackFrom?: string;
    laneId: string;
    outputPath: string;
    promptPath: string;
    timeoutSecs?: number | null;
    readOnly?: boolean;
    deferredLogs?: Array<{ agent: string; stdout?: string; stderr?: string }>;
    permitWaitMs?: number;
  },
): Promise<StageAgentAttemptResult> {
  assertInvocationActive();
  const startedAt = new Date().toISOString();
  const laneAttempt = nextLaneAttempt(runDir, stage, options.laneId);
  try {
    const nodeType = stageNodeForId(status, stage).type;
    const invocation = nodeType === "review"
      ? await invokeReviewAgentWithSession(runDir, status, stage, {
        ...options,
        attempt: laneAttempt,
        readOnly: options.readOnly,
        deferredLogs: options.deferredLogs,
        permitWaitMs: options.permitWaitMs,
      })
      : await invokeAgentForStageAsync(runDir, stage, options.agent, {
        configPath: options.configPath,
        cwd: options.cwd,
        agentName: options.agent,
        promptFile: options.promptPath,
        ...(options.readOnly ? { readOnly: true } : { outputFile: options.outputPath }),
        timeoutSecs: options.timeoutSecs ?? undefined,
        permitWaitMs: options.permitWaitMs ?? DEFAULT_PERMIT_WAIT_MS,
      });
    if (nodeType !== "review") {
      if (options.readOnly) options.deferredLogs?.push({ agent: options.agent, stdout: invocation.stdout, stderr: invocation.stderr });
      else writeAgentLogs(runDir, stage, options.agent, invocation);
    }
    const statusValue = invocation.exitCode === 0 ? "completed" : invocation.timedOut ? "timed_out" : "failed";
    recordStageAttempt(runDir, stage, {
      laneId: options.laneId,
      primaryAgent: options.primaryAgent,
      requestedAgent: options.requestedAgent,
      actualAgent: options.agent,
      fallbackFrom: options.fallbackFrom,
      timeoutSeconds: options.timeoutSecs ?? null,
      status: statusValue,
      startedAt,
      completedAt: new Date().toISOString(),
      exitCode: invocation.exitCode,
      errorKind: invocation.exitCode === 0 ? undefined : invocation.timedOut ? "timeout" : "exit_code",
      error: invocation.exitCode === 0 ? undefined : `exit code ${invocation.exitCode}`,
      permitWaitMs: invocation.permitWaitMs,
      usage: invocation.usage,
      session: "session" in invocation
        ? invocation.session as ReturnType<typeof reviewerSessionAttemptFields>
        : undefined,
    });
    return {
      primaryAgent: options.primaryAgent,
      actualAgent: options.agent,
      exitCode: invocation.exitCode,
      timing: invocation.timing,
      usage: invocation.usage,
      permitWaitMs: invocation.permitWaitMs,
      stdout: invocation.stdout,
      stderr: invocation.stderr,
      timedOut: invocation.timedOut ?? false,
      success: invocation.exitCode === 0,
    };
  } catch (error) {
    const output = agentCallOutputFromError(error);
    const timing = agentCallTimingFromError(error);
    const permitError = agentCallPermitError(error);
    if (options.readOnly) {
      options.deferredLogs?.push({ agent: options.agent, stdout: output?.stdout, stderr: output?.stderr });
    } else {
      writeAgentLogs(runDir, stage, options.agent, output);
    }
    const timedOut = output?.timedOut ?? isTimeoutError(error);
    const errorKind = permitError?.code ?? (timedOut ? "timeout" : "exception");
    recordStageAttempt(runDir, stage, {
      laneId: options.laneId,
      primaryAgent: options.primaryAgent,
      requestedAgent: options.requestedAgent,
      actualAgent: options.agent,
      fallbackFrom: options.fallbackFrom,
      timeoutSeconds: options.timeoutSecs ?? null,
      status: timedOut ? "timed_out" : "failed",
      startedAt,
      completedAt: new Date().toISOString(),
      errorKind,
      error: errorMessage(error),
      usage: output?.usage,
      permitWaitMs: permitError?.waitMs,
    });
    return {
      primaryAgent: options.primaryAgent,
      actualAgent: options.agent,
      error,
      errorKind,
      permitWaitMs: permitError?.waitMs,
      timing,
      usage: output?.usage,
      stdout: output?.stdout,
      stderr: output?.stderr,
      timedOut,
      success: false,
    };
  }
}

async function invokeReviewAgentWithSession(
  runDir: string,
  status: PacketStatus,
  stage: string,
  options: {
    configPath?: string;
    cwd: string;
    agent: string;
    laneId: string;
    outputPath: string;
    promptPath: string;
    timeoutSecs?: number | null;
    attempt: number;
    readOnly?: boolean;
    deferredLogs?: Array<{ agent: string; stdout?: string; stderr?: string }>;
    permitWaitMs?: number;
  },
): Promise<AgentCallResult & { session: ReturnType<typeof reviewerSessionAttemptFields> }> {
  const agent = resolveAgent(loadAgents(options.configPath, options.cwd), options.agent);
  const adapter = lookupRuntimeAdapter(agent.adapter);
  const scope = safeFrozenScope(status);
  const correctionSessionImpact = status.resolved_reviewer_session_policy?.effective_mode === "interactive_continuous"
    ? reviewerSessionCorrectionImpact(options.cwd)
    : [];
  const sessionStartedAt = Date.now();
  const sessionBudgetMs = options.timeoutSecs === undefined || options.timeoutSecs === null
    ? undefined
    : Math.max(0, options.timeoutSecs * 1_000);
  // Permit waiting is its own budget: it must not consume the adapter and
  // reviewer-session retry budget.
  let accumulatedPermitWaitMs = 0;
  const invokeFresh = async (context?: { timeoutSecs?: number; idempotencyKey?: string }) => {
    const result = await invokeAgentForStageAsync(runDir, stage, options.agent, {
      configPath: options.configPath,
      cwd: options.cwd,
      agentName: options.agent,
      promptFile: options.promptPath,
      ...(options.readOnly ? { readOnly: true } : { outputFile: options.outputPath }),
      timeoutSecs: context?.timeoutSecs ?? options.timeoutSecs ?? undefined,
      permitWaitMs: options.permitWaitMs ?? DEFAULT_PERMIT_WAIT_MS,
      ...(context?.idempotencyKey ? { idempotencyKey: context.idempotencyKey } : {}),
    });
    accumulatedPermitWaitMs += result.permitWaitMs ?? 0;
    return { exitCode: result.exitCode, outputText: result.stdout ?? "", call: result };
  };
  let lastCall: AgentCallResult | undefined;
  const reviewUsages: Array<CallUsage | null | undefined> = [];
  let usedStructuredSessionInvocation = false;
  const result = await invokeReviewerWithSession(runDir, {
    // Read-only lanes always start fresh and independent: resuming a provider
    // session cannot be certified non-writing.
    effectiveMode: options.readOnly ? "independent" : status.resolved_reviewer_session_policy?.effective_mode ?? "independent",
    attemptIdentity: { runId: status.run_id, laneId: options.laneId, attempt: options.attempt },
    prepareResumedPrompt: () => {
      assertInvocationActive();
      writePrompt(runDir, stage, options.cwd, options.agent, { reviewerSessionDelta: true, outputPath: options.outputPath });
    },
    prepareFreshPrompt: () => {
      assertInvocationActive();
      writePrompt(runDir, stage, options.cwd, options.agent, { outputPath: options.outputPath });
    },
    invokeFresh: async (context) => {
      try {
        const fresh = await invokeFresh(context);
        lastCall = fresh.call;
        reviewUsages.push(fresh.call.usage);
        return fresh;
      } catch (error) {
        reviewUsages.push(agentCallOutputFromError(error)?.usage);
        throw error;
      }
    },
    invokeStructured: async (session, context) => {
      usedStructuredSessionInvocation = true;
      try {
        const call = await invokeAgentForStageAsync(runDir, stage, options.agent, {
          configPath: options.configPath,
          cwd: options.cwd,
          agentName: options.agent,
          promptFile: options.promptPath,
          timeoutSecs: context?.timeoutSecs ?? options.timeoutSecs ?? undefined,
          permitWaitMs: options.permitWaitMs ?? DEFAULT_PERMIT_WAIT_MS,
          session,
        });
        accumulatedPermitWaitMs += call.permitWaitMs ?? 0;
        lastCall = call;
        reviewUsages.push(call.usage);
        const structured = call.structuredSessionResult;
        return {
          exitCode: call.exitCode === 0 && !structured?.failure ? 0 : call.exitCode || 1,
          result: structured ?? { outputText: "", failure: {
            classification: "invalid_output" as const,
            message: "provider did not return a structured session result",
            retryable: false,
          } },
        };
      } catch (error) {
        reviewUsages.push(agentCallOutputFromError(error)?.usage);
        throw error;
      }
    },
    sessionDependencies: {
      resolveScope: () => scope,
      supportsStructuredSessions: () => (
        runtimeAdapterSupportsStructuredSessions(adapter.id)
        && scope !== undefined
      ),
      registryKey: (resolvedScope) => reviewerSessionKey(agent, resolvedScope, correctionSessionImpact),
      withLease: async (key, action) => {
        let unavailable = false;
        const lease = await withReviewerSessionLease(key, action, {
          onUnavailable: () => { unavailable = true; },
        });
        return lease.acquired || !unavailable
          ? lease
          : { acquired: false as const, reason: "unavailable" as const };
      },
      read: (key) => {
        const read = readReviewerSession(key);
        const entry = read.status === "available" || read.entry
          ? read.entry
          : undefined;
        if (read.status === "available" && entry) {
          return { kind: "entry" as const, entry: { providerSessionId: entry.provider_session_id, sessionRef: entry.session_ref, epoch: entry.epoch } };
        }
        if (
          entry
          && read.status === "unavailable"
          && (read.reason === "expired_idle" || read.reason === "expired_absolute" || read.reason === "resume_limit")
        ) {
          return {
            kind: "lifecycle" as const,
            entry: { providerSessionId: entry.provider_session_id, sessionRef: entry.session_ref, epoch: entry.epoch },
            reason: read.reason,
          };
        }
        return read.status === "unavailable" && read.reason === "missing"
          ? { kind: "missing" as const }
          : { kind: "unavailable" as const };
      },
      writeFresh: (key, providerSessionId) => {
        const write = upsertReviewerSession({
          key,
          sessionRef: reviewerSessionRef(key),
          providerSessionId,
          invocationFingerprint: reviewerSessionInvocationFingerprint(reviewerSessionInvocation(agent, correctionSessionImpact)),
          summary: scope ? { scopeRef: scope.conversationScopeRef, hostKind: scope.hostKind, reviewerId: agent.id, mode: "interactive_continuous" } : undefined,
        });
        return write.status === "written"
          ? { providerSessionId: write.entry.provider_session_id, sessionRef: write.entry.session_ref, epoch: write.entry.epoch }
          : undefined;
      },
      writeResume: (key, expectedEpoch, providerSessionId) => {
        const write = upsertReviewerSession({
          key,
          sessionRef: reviewerSessionRef(key),
          providerSessionId,
          expectedEpoch,
          successfulResume: true,
          invocationFingerprint: reviewerSessionInvocationFingerprint(reviewerSessionInvocation(agent, correctionSessionImpact)),
        });
        return write.status === "written"
          ? { providerSessionId: write.entry.provider_session_id, sessionRef: write.entry.session_ref, epoch: write.entry.epoch }
          : undefined;
      },
      close: (key, expectedEpoch) => closeReviewerSession(key, { expectedEpoch }).status === "closed",
      sleep: async (delayMs) => { await delay(delayMs, undefined, { signal: invocationSignal() }); },
      jitter: (baseMs) => Math.max(1, Math.round(baseMs * (0.8 + Math.random() * 0.4))),
      remainingBudgetMs: () => sessionBudgetMs === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, sessionBudgetMs - Math.max(0, Date.now() - sessionStartedAt - accumulatedPermitWaitMs)),
      normalizeInvocationException: (error) => {
        assertInvocationActive();
        const output = agentCallOutputFromError(error);
        const timing = agentCallTimingFromError(error);
        return output?.timedOut
          ? { result: { outputText: "", failure: { classification: "timeout" as const, message: "provider session invocation timed out", retryable: false } }, timedOut: true, ...(timing ? { timing } : {}) }
          : { result: { outputText: "", failure: { classification: "configuration_error" as const, message: "provider session invocation failed", retryable: false } }, ...(timing ? { timing } : {}) };
      },
      onEvent: (event, payload) => appendEvent(runDir, event, payload),
    },
  });
  assertInvocationActive();
  if (!usedStructuredSessionInvocation && lastCall) {
    if (options.readOnly) options.deferredLogs?.push({ agent: options.agent, stdout: lastCall.stdout, stderr: lastCall.stderr });
    else writeAgentLogs(runDir, stage, options.agent, lastCall);
  }
  if (result.outputText && !options.readOnly) await writeProtectedRuntimeOutput(options.outputPath, result.outputText);
  const call = lastCall;
  return {
    exitCode: result.exitCode,
    ...(options.readOnly ? { stdout: call?.stdout ?? result.outputText, ...(call?.stderr === undefined ? {} : { stderr: call.stderr }) } : {}),
    ...(call?.permitWaitMs === undefined ? {} : { permitWaitMs: call.permitWaitMs }),
    timing: result.timing
      ? {
          config_load_ms: result.timing.config_load_ms ?? 0,
          adapter_spawn_ms: result.timing.adapter_spawn_ms ?? 0,
          agent_total_ms: result.timing.agent_total_ms ?? 0,
          total_ms: result.timing.total_ms ?? 0,
          ...(result.timing.first_output_ms === undefined ? {} : { first_output_ms: result.timing.first_output_ms }),
        }
      : call?.timing ?? { config_load_ms: 0, adapter_spawn_ms: 0, agent_total_ms: 0, total_ms: 0 },
    ...(result.timedOut === undefined
      ? call?.timedOut === undefined ? {} : { timedOut: call.timedOut }
      : { timedOut: result.timedOut }),
    usage: combineCallUsage(reviewUsages),
    session: reviewerSessionAttemptFields(result.session),
  };
}

function safeFrozenScope(status: PacketStatus): ResolvedReviewerSessionScope | undefined {
  const scope = status.resolved_host_scope;
  if (!scope?.conversation_scope_ref || scope.scope_source === "missing") return undefined;
  return {
    hostKind: scope.host_kind,
    conversationScopeRef: scope.conversation_scope_ref,
    workspaceId: scope.workspace_id,
    worktreeId: scope.worktree_id,
    scopeSource: scope.scope_source,
  };
}

function reviewerSessionInvocation(
  agent: ReturnType<typeof resolveAgent>,
  correctionSessionImpact: string[] = [],
) {
  return {
    command: agent.command,
    args: agent.args,
    permissionMode: "workspace-aware",
    contextMode: `workspace-aware:context=${agent.context_level ?? "full"}`,
    reviewerPersonaVersion: "v1",
    promptSchemaVersion: "v1",
    adapterPluginVersion: "v1",
    providerCliVersion: "unknown",
    environmentVariableNames: agent.env.map((entry) => entry.split("=", 1)[0] ?? ""),
    correctionSessionImpact,
  };
}

/**
 * Explicit instruction-impact correction lifecycle is fingerprinted by safe
 * id/impact/status labels. Retaining superseded records prevents a later
 * removal from resurrecting an older provider session; free text is excluded.
 */
function reviewerSessionCorrectionImpact(cwd: string): string[] {
  return listCorrections({}, cwd)
    .map(({ record }) => ({ id: record.id, impact: record.session_impact ?? "data", status: record.status }))
    .filter(({ impact }) => impact === "persona" || impact === "system")
    .sort((left, right) => left.id.localeCompare(right.id) || left.status.localeCompare(right.status))
    .map(({ id, impact, status }) => `${status}:${impact}:${id}`);
}

function reviewerSessionKey(
  agent: ReturnType<typeof resolveAgent>,
  scope: ResolvedReviewerSessionScope,
  correctionSessionImpact: string[] = [],
): string {
  return sessionRegistryKey({
    conversationScopeRef: scope.conversationScopeRef,
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    agentId: agent.id,
    adapterId: agent.adapter,
    model: agent.model ?? "current",
    reasoningEffort: agent.reasoning_effort ?? "none",
    invocation: reviewerSessionInvocation(agent, correctionSessionImpact),
  });
}

function reviewerSessionAttemptFields(session: Awaited<ReturnType<typeof invokeReviewerWithSession>>["session"]) {
  return {
    ...(session.mode ? { sessionMode: session.mode } : {}),
    ...(session.sessionRef ? { sessionRef: session.sessionRef } : {}),
    ...(session.conversationScopeRef ? { conversationScopeRef: session.conversationScopeRef } : {}),
    ...(session.scopeSource ? { scopeSource: session.scopeSource } : {}),
    hermetic: session.hermetic,
    ...(session.nonHermeticReason ? { nonHermeticReason: session.nonHermeticReason } : {}),
    registryWrite: session.registryWrite,
  };
}

function recordStageAttempt(
  runDir: string,
  stage: string,
  input: {
    laneId: string;
    primaryAgent: string;
    requestedAgent: string;
    actualAgent: string;
    fallbackFrom?: string;
    timeoutSeconds: number | null;
    status: "completed" | "failed" | "timed_out";
    startedAt: string;
    completedAt: string;
    exitCode?: number;
    errorKind?: string;
    error?: string;
    permitWaitMs?: number;
    session?: ReturnType<typeof reviewerSessionAttemptFields>;
    usage?: CallUsage;
    kind?: "publish";
  },
): void {
  const status = loadStatus(runDir);
  const attempts = status.stage_attempts[stage] ?? [];
  const laneAttempt = attempts.filter((attempt) => attempt.lane_id === input.laneId).length + 1;
  const agentAttempt = attempts.filter((attempt) => attempt.actual_agent === input.actualAgent).length + 1;
  status.stage_attempts = {
    ...status.stage_attempts,
    [stage]: [
      ...attempts,
      {
        lane_id: input.laneId,
        primary_agent: input.primaryAgent,
        requested_agent: input.requestedAgent,
        actual_agent: input.actualAgent,
        ...(input.fallbackFrom ? { fallback_from: input.fallbackFrom } : {}),
        lane_attempt: laneAttempt,
        attempt: agentAttempt,
        timeout_seconds: input.timeoutSeconds,
        status: input.status,
        started_at: input.startedAt,
        completed_at: input.completedAt,
        ...(input.exitCode === undefined ? {} : { exit_code: input.exitCode }),
        ...(input.errorKind ? { error_kind: input.errorKind } : {}),
        ...(input.permitWaitMs === undefined ? {} : { permit_wait_ms: input.permitWaitMs }),
        ...(input.error ? { error: input.error } : {}),
        ...(input.kind ? { attempt_kind: input.kind } : {}),
        ...(input.usage ? { usage: input.usage } : {}),
        ...(input.session ? {
          session_mode: input.session.sessionMode,
          ...(input.session.sessionRef ? { session_ref: input.session.sessionRef } : {}),
          ...(input.session.conversationScopeRef ? { conversation_scope_ref: input.session.conversationScopeRef } : {}),
          ...(input.session.scopeSource ? { scope_source: input.session.scopeSource } : {}),
          hermetic: input.session.hermetic,
          ...(input.session.nonHermeticReason ? { non_hermetic_reason: input.session.nonHermeticReason } : {}),
          registry_write: input.session.registryWrite,
        } : {}),
      },
    ],
  };
  (status as typeof status & { usage_summary?: ReturnType<typeof summarizeRunUsage> }).usage_summary = summarizeRunUsage(status.stage_attempts);
  saveStatus(runDir, status);
}

/** Caller holds the run mutation lock; reload keeps configured retries in one lane unique. */
function nextLaneAttempt(runDir: string, stage: string, laneId: string): number {
  const current = loadStatus(runDir);
  return (current.stage_attempts[stage] ?? []).filter((attempt) => attempt.lane_id === laneId).length + 1;
}

function primaryInvocationForAgent(status: PacketStatus, stage: string, agent: string) {
  return status.stage_invocations[stage]?.find((invocation) =>
    invocation.kind === "primary" && invocation.agent === agent
  );
}

/** A controller call follows the same timeout resolution as member calls: dispatch/policy value first, then the frozen lane timeout. */
function controllerCallTimeoutSecs(
  status: PacketStatus,
  stage: string,
  agent: string,
  requestedTimeoutSecs: number | undefined,
): number | undefined {
  if (requestedTimeoutSecs !== undefined) return requestedTimeoutSecs;
  const invocations = status.stage_invocations[stage] ?? [];
  const synthesis = invocations.find((invocation) => invocation.kind === "synthesis" && invocation.agent === agent);
  return (synthesis ?? primaryInvocationForAgent(status, stage, agent))?.timeout_seconds ?? undefined;
}

function stageAttemptFailureError(stage: string, result: StageAgentAttemptResult): Error {
  if (result.timedOut) {
    return new Error(`stage '${stage}' timed out for agent '${result.actualAgent}'`);
  }
  if (result.exitCode !== undefined && result.exitCode !== 0) {
    return new Error(
      `stage '${stage}' failed for agent '${result.actualAgent}' with exit code ${result.exitCode}`,
    );
  }
  return result.error instanceof Error
    ? result.error
    : new Error(`stage '${stage}' failed for agent '${result.actualAgent}'`);
}

function fanoutSuccesses(results: FanoutAgentResult[]): FanoutAgentResult[] {
  return results.filter((result) => !fanoutResultFailed(result));
}

function fanoutFailures(results: FanoutAgentResult[]): FanoutAgentResult[] {
  return results.filter(fanoutResultFailed);
}

function fanoutResultFailed(result: FanoutAgentResult): boolean {
  return result.error !== undefined || result.exitCode !== 0;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const normalizedLimit = Number.isFinite(limit) ? Math.floor(limit) : items.length;
  const effectiveLimit = Math.max(1, Math.min(normalizedLimit || items.length, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failure: unknown;
  let failed = false;

  async function runNext(): Promise<void> {
    while (!failed && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index]!);
      } catch (error) {
        failed = true;
        failure ??= error;
      }
    }
  }

  await Promise.all(Array.from({ length: effectiveLimit }, () => runNext()));
  if (failed) throw failure;
  return results;
}

function writeAgentLogs(
  runDir: string,
  stage: string,
  agent: string,
  output?: { stdout?: string; stderr?: string },
): void {
  const logDir = path.join(runDir, "logs", stage);
  const filePrefix = path.join(logDir, safeAgentId(agent));
  if (output?.stdout) {
    writeFileAtomic(`${filePrefix}.stdout.log`, output.stdout);
  }
  if (output?.stderr) {
    writeFileAtomic(`${filePrefix}.stderr.log`, output.stderr);
  }
}

function fanoutFailureError(stage: string, failure: FanoutAgentResult): Error {
  if (failure.exitCode !== undefined && failure.exitCode !== 0) {
    return new Error(
      `stage '${stage}' failed for agent '${failure.agent}' with exit code ${failure.exitCode}`,
    );
  }
  return failure.error instanceof Error
    ? failure.error
    : new Error(`stage '${stage}' failed for agent '${failure.agent}'`);
}

function writeVerificationAggregate(
  runDir: string,
  status: PacketStatus,
  stage: string,
  results: FanoutAgentResult[],
): void {
  const node = stageNodeForId(status, stage);
  const outputPath = canonicalStageOutputPath(runDir, status, stage);
  protectCompletedArtifact(status, stage, outputPath);
  const artifact = stageArtifactName(status, stage);
  const sections = [
    "# Verification",
    "",
    "## Fanout Summary",
    "",
    ...results.map((result) => `- ${result.agent}: ${verificationResultStatus(result)}`),
    "",
    "## Per-Agent Evidence",
    "",
    ...results.flatMap((result) => verificationEvidenceSection(result)),
  ];
  writeFileAtomic(outputPath, sections.join("\n").trimEnd() + "\n");
  recordArtifact(runDir, artifact, outputPath, "markdown", node.id, "agentmesh");
  appendEvent(runDir, "artifact.written", {
    artifact,
    path: path.relative(runDir, outputPath).split(path.sep).join("/"),
    stage: node.id,
    node_id: node.id,
    stage_type: node.type,
    agent: "agentmesh",
  });
}

function verificationResultStatus(result: FanoutAgentResult): string {
  if (!fanoutResultFailed(result)) {
    return result.reused ? "completed (reused)" : "completed";
  }
  if (result.exitCode !== undefined) {
    return `failed (exit ${result.exitCode})`;
  }
  return `failed (${errorMessage(result.error)})`;
}

function verificationEvidenceSection(result: FanoutAgentResult): string[] {
  const content = readOptional(result.outputPath).trimEnd();
  const body = content || `No successful evidence artifact was produced for ${result.agent}.`;
  return [`### ${result.agent}`, "", body, ""];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTimeoutError(error: unknown): boolean {
  const payload = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  return (
    payload.code === "ETIMEDOUT" ||
    payload.cause?.code === "ETIMEDOUT" ||
    /timed out|ETIMEDOUT/i.test(String(payload.message ?? error))
  );
}

async function synthesizeFanoutStage(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agents: string[],
  options: DispatchOptions,
  cwd: string,
): Promise<void> {
  assertInvocationActive();
  const node = stageNodeForId(status, stage);
  const controllerAgent = agents[0];
  const timeoutSecs = controllerCallTimeoutSecs(status, stage, controllerAgent, options.timeoutSecs);
  const promptPath = writeSynthesisPrompt(runDir, status, node.id, controllerAgent, agents, cwd);
  const outputPath = canonicalStageOutputPath(runDir, status, node.id);
  protectCompletedArtifact(status, stage, outputPath);
  mkdirSync(path.dirname(outputPath), { recursive: true });
  let exitCode: number;
  const startedAt = new Date().toISOString();
  try {
    const call = await invokeAgentForStageAsync(runDir, stage, controllerAgent, {
      configPath: options.configPath,
      cwd,
      agentName: controllerAgent,
      promptFile: promptPath,
      outputFile: outputPath,
      timeoutSecs,
    });
    exitCode = call.exitCode;
    recordStageAttempt(runDir, stage, {
      laneId: `${node.id}:synthesis`, primaryAgent: controllerAgent, requestedAgent: controllerAgent,
      actualAgent: controllerAgent, timeoutSeconds: timeoutSecs ?? null,
      status: exitCode === 0 ? "completed" : "failed", startedAt, completedAt: new Date().toISOString(),
      exitCode, ...(exitCode === 0 ? {} : { errorKind: "exit_code", error: `exit code ${exitCode}` }), usage: call.usage,
    });
  } catch (error) {
    const output = agentCallOutputFromError(error);
    recordStageAttempt(runDir, stage, {
      laneId: `${node.id}:synthesis`, primaryAgent: controllerAgent, requestedAgent: controllerAgent,
      actualAgent: controllerAgent, timeoutSeconds: timeoutSecs ?? null,
      status: output?.timedOut ? "timed_out" : "failed", startedAt, completedAt: new Date().toISOString(),
      errorKind: output?.timedOut ? "timeout" : "exception", error: errorMessage(error), usage: output?.usage,
    });
    failStage(runDir, stage, controllerAgent, undefined, Boolean(output?.timedOut), {
      succeededAgents: agents,
      synthesisFailure: {
        agent: controllerAgent,
        actualAgent: controllerAgent,
        timedOut: Boolean(output?.timedOut),
        errorKind: output?.timedOut ? "timeout" : "exception",
      },
    });
    throw error;
  }
  if (exitCode !== 0) {
    failStage(runDir, stage, controllerAgent, exitCode, false, {
      succeededAgents: agents,
      synthesisFailure: {
        agent: controllerAgent,
        actualAgent: controllerAgent,
        exitCode,
        errorKind: "exit_code",
      },
    });
    throw new Error(
      `stage '${stage}' synthesis failed for agent '${controllerAgent}' with exit code ${exitCode}`,
    );
  }
  recordStageOutput(runDir, status, stage, controllerAgent, outputPath, false);
}

function localFanoutStageSummary(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agents: string[],
): { summary?: StageSummary } {
  const node = stageNodeForId(status, stage);
  const members: Array<{ agent: string; content: { task: string; outcome: string; process?: string } }> = [];
  for (const agent of agents) {
    const text = readOptional(stageFanoutOutputPath(runDir, status, stage, agent));
    const parsed = extractStageSummary(text);
    if (!parsed.content) return {};
    members.push({ agent, content: parsed.content });
  }
  if (members.length === 0) return {};
  const task = runtimeStageTask(node);
  // Share the fixed summary budgets across members so an early long verdict
  // cannot truncate later members' blocking findings away.
  const joinMemberField = (field: "outcome" | "process", max: number) => {
    const separator = "；";
    const pieceBudget = Math.max(8, Math.floor((max - separator.length * (members.length - 1)) / members.length));
    const pieces = members.map((member) => {
      const text = field === "outcome" ? member.content.outcome : member.content.process ?? "";
      if (!text) return "";
      const prefix = `${member.agent}: `;
      return `${prefix}${clipSummaryText(text, Math.max(1, pieceBudget - prefix.length))}`;
    }).filter(Boolean);
    return clipSummaryText(pieces.join(separator), max);
  };
  const outcome = joinMemberField("outcome", 300);
  const outcomePieces = members.some((member) => member.content.process);
  const process = outcomePieces
    ? joinMemberField("process", 200)
    : clipSummaryText(`共 ${members.length} 个成员完成`, 200);
  const content = { task, outcome, process };
  const outputPath = path.join(runDir, "outputs", node.id, "stage-summary.md");
  mkdirSync(path.dirname(outputPath), { recursive: true });
  const markdown = [
    "# Stage Summary",
    "",
    `- Task: ${task}`,
    `- Outcome: ${outcome}`,
    `- Process: ${process}`,
    "",
    "```agentmesh-stage-summary",
    JSON.stringify(content),
    "```",
    "",
  ].join("\n");
  writeFileAtomic(outputPath, markdown);
  const relativeOutput = relativePacketPath(runDir, outputPath);
  return {
    summary: buildStageSummary(content, {
      sourceRef: relativeOutput,
      nodeId: node.id,
      agentId: null,
      generatedAt: new Date().toISOString(),
      origin: "aggregator",
      status: "completed",
    }),
  };
}

async function synthesizeFanoutStageSummary(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agents: string[],
  options: DispatchOptions,
  cwd: string,
): Promise<{ summary?: StageSummary; warning?: string }> {
  assertInvocationActive();
  const node = stageNodeForId(status, stage);
  const controllerAgent = agents[0];
  if (!controllerAgent) {
    return { warning: "stage summary skipped: no controller agent is assigned" };
  }
  // Prefer a deterministic local aggregate of the structured member summaries;
  // only fall back to a controller model call when any member summary is missing or invalid.
  const localSummary = localFanoutStageSummary(runDir, status, stage, agents);
  if (localSummary.summary) return { summary: localSummary.summary };
  const outputPath = path.join(runDir, "outputs", node.id, "stage-summary.md");
  const promptPath = path.join(runDir, "prompts", node.id, "stage-summary.md");
  const relativeOutput = relativePacketPath(runDir, outputPath);
  mkdirSync(path.dirname(outputPath), { recursive: true });
  mkdirSync(path.dirname(promptPath), { recursive: true });
  const prompt = [
    ...synthesisBaseSections(runDir, status, node.id, controllerAgent, cwd),
    "## Fanout Outputs",
    "",
    ...agents.flatMap((agent) => synthesisFanoutOutputSection(runDir, status, node.id, agent)),
    "## Synthesis Instructions",
    "",
    "Synthesize one concise stage-level result from the member outputs above.",
    "Aggregate shared conclusions, material disagreements, and the key next action; do not copy raw outputs wholesale.",
    "Use the request language.",
    "",
    stageSummaryContractSection(relativeOutput),
    "",
  ].join("\n").trimEnd() + "\n";
  writeFileAtomic(promptPath, prompt);
  const readOnly = loadStatus(runDir).stage_lane_modes?.[stage]?.[controllerAgent] === "read";
  const laneId = `${node.id}:stage-summary`;
  const startedAt = new Date().toISOString();
  const timeoutSecs = controllerCallTimeoutSecs(status, stage, controllerAgent, options.timeoutSecs);
  const timeoutSeconds = timeoutSecs ?? null;
  let call: AgentCallResult;
  try {
    assertInvocationActive();
    const attachments = invocationAttachments(loadStatus(runDir).attachments, runDir);
    call = await runAgentCallAsync({
      configPath: options.configPath,
      cwd,
      agentName: controllerAgent,
      promptFile: promptPath,
      ...(readOnly ? { readOnly: true } : { outputFile: outputPath }),
      timeoutSecs,
      ...(attachments.length ? { attachments } : {}),
    });
    assertInvocationActive();
  } catch (error) {
    const output = agentCallOutputFromError(error);
    recordStageAttempt(runDir, stage, {
      laneId,
      primaryAgent: controllerAgent,
      requestedAgent: controllerAgent,
      actualAgent: controllerAgent,
      timeoutSeconds,
      status: output?.timedOut ? "timed_out" : "failed",
      startedAt,
      completedAt: new Date().toISOString(),
      errorKind: output?.timedOut ? "timeout" : "exception",
      error: errorMessage(error),
      usage: output?.usage,
    });
    if (invocationInterrupted()) throw error;
    return { warning: boundSummaryWarning(`stage summary failed: ${errorMessage(error)}`) };
  }
  const completedAt = new Date().toISOString();
  if (call.exitCode !== 0) {
    recordStageAttempt(runDir, stage, {
      laneId,
      primaryAgent: controllerAgent,
      requestedAgent: controllerAgent,
      actualAgent: controllerAgent,
      timeoutSeconds,
      status: "failed",
      startedAt,
      completedAt,
      exitCode: call.exitCode,
      errorKind: "exit_code",
      error: `exit code ${call.exitCode}`,
      usage: call.usage,
    });
    return {
      warning: boundSummaryWarning(`stage summary failed for agent '${controllerAgent}' with exit code ${call.exitCode}`),
    };
  }
  recordStageAttempt(runDir, stage, {
    laneId,
    primaryAgent: controllerAgent,
    requestedAgent: controllerAgent,
    actualAgent: controllerAgent,
    timeoutSeconds,
    status: "completed",
    startedAt,
    completedAt,
    exitCode: call.exitCode,
    permitWaitMs: call.permitWaitMs,
    usage: call.usage,
  });
  const outputText = readOnly ? call.stdout ?? "" : readOptional(outputPath);
  if (readOnly && outputText) {
    writeFileAtomic(outputPath, outputText);
  }
  const parsed = extractStageSummary(outputText);
  if (!parsed.content) {
    return { warning: boundSummaryWarning(parsed.warning ?? "stage summary is invalid") };
  }
  const aggregateAttempt = (loadStatus(runDir).stage_attempts[node.id] ?? [])
    .filter((attempt) => attempt.lane_id === laneId && attempt.status === "completed")
    .at(-1);
  return {
    summary: buildStageSummary(parsed.content, {
      sourceRef: relativeOutput,
      nodeId: node.id,
      agentId: controllerAgent,
      generatedAt: completedAt,
      origin: "aggregator",
      status: "completed",
      ...(aggregateAttempt ? { laneId: aggregateAttempt.lane_id, attempt: aggregateAttempt.attempt } : {}),
    }),
  };
}

function writeSynthesisPrompt(
  runDir: string,
  status: PacketStatus,
  stage: string,
  controllerAgent: string,
  agents: string[],
  cwd: string,
): string {
  const node = stageNodeForId(status, stage);
  const sections = [
    ...synthesisBaseSections(runDir, status, node.id, controllerAgent, cwd),
    "## Fanout Outputs",
    "",
    ...agents.flatMap((agent) => synthesisFanoutOutputSection(runDir, status, node.id, agent)),
    "## Synthesis Instructions",
    "",
    synthesisInstructions(status, node.id),
    "",
  ];
  const promptPath = path.join(runDir, "prompts", node.id, "synthesis.md");
  const prompt = sections.join("\n").trimEnd() + "\n";
  const artifactName = `prompt_${node.id}_synthesis`;
  writeFileAtomic(promptPath, prompt);
  recordArtifact(
    runDir,
    artifactName,
    promptPath,
    "prompt",
    node.id,
    controllerAgent,
  );
  recordPromptByteMetric(runDir, artifactName, promptPath, prompt, node.id, controllerAgent, "synthesis");
  return promptPath;
}

function synthesisFanoutOutputSection(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agent: string,
): string[] {
  const outputPath = stageFanoutOutputPath(runDir, status, stage, agent);
  const sourcePath = path.relative(runDir, outputPath).split(path.sep).join("/");
  return [
    `### ${agent}`,
    "",
    boundedSynthesisFanoutOutput(
      readOptional(outputPath),
      sourcePath,
      FANOUT_OUTPUT_PROMPT_CONTENT_MAX_BYTES,
    ),
    "",
  ];
}

function boundedSynthesisFanoutOutput(
  content: string,
  source: string,
  maxBytes: number,
): string {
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
    `> AgentMesh synthesis prompt truncated fanout output ${source}: showing ${excerptBytes}/${originalBytes} bytes. Full candidate output remains in ${source}.`,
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
  const omission = "\n\n> AgentMesh omitted middle candidate content; the full output remains in its packet source.\n\n";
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

function synthesisBaseSections(
  runDir: string,
  _status: PacketStatus,
  stage: string,
  controllerAgent: string,
  cwd: string,
): string[] {
  // Re-read after fanout lanes settle so release-summary refreshes never save stale status.
  const status = loadStatus(runDir);
  const node = stageNodeForId(status, stage);
  if (isReleaseGateWorkflow(status) && (node.type === "review" || node.type === "decide")) {
    refreshReleaseEvidenceSummary(runDir, status);
  }
  const request = readOptional(path.join(runDir, "request.md"));
  const assignment = readOptional(path.join(runDir, "assignment.toml"));
  const context = readOptional(path.join(runDir, "context.md"));
  const attachments = status.attachments ?? [];
  const releaseSummary = readOptional(path.join(runDir, "release-summary.md"));
  const sections = [
    "# AgentMesh Synthesis",
    "",
    `Stage: ${node.id}`,
    `Stage Type: ${node.type}`,
    `Packet Directory: ${packetDisplayPath(runDir, cwd)}`,
    `Agent: ${controllerAgent}`,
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
  if (releaseSummary.trim()) {
    sections.push("## Release Summary", "", releaseSummaryPromptContent(releaseSummary), "");
  }
  if (isReleaseGateWorkflow(status) && (node.type === "review" || node.type === "decide")) {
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
  if (node.type === "decide") {
    sections.push(decisionSummaryContractSection(stageArtifactFile(status, node.id)), "");
  }
  if (node.type === "plan") {
    sections.push(stageSummaryContractSection(stageArtifactFile(status, node.id)), "");
  }
  return sections.filter((section) => section.length > 0);
}

function synthesisInstructions(status: PacketStatus, stage: string): string {
  const node = stageNodeForId(status, stage);
  if (node.type === "plan") {
    return [
      "Synthesize one canonical `plan.md` from the candidate plans above.",
      "Prefer concrete, low-risk execution steps and preserve source attribution for important trade-offs.",
      "Do not copy the raw outputs wholesale unless the exact wording is needed as evidence.",
    ].join(" ");
  }
  if (node.type === "decide") {
    const instructions = [
      `Synthesize one canonical \`${stageArtifactFile(status, node.id)}\` from the candidate decisions above.`,
      "Record the final decision, accepted or rejected evidence, skipped verification, residual risk, and any required next action.",
    ];
    if (isReleaseVerdictNode(status, node.id)) {
      instructions.push(
        "Include exactly one non-fenced verdict line: `Verdict: ready`, `Verdict: not_ready`, or `Verdict: needs_decision`.",
      );
    }
    instructions.push(
      `End the artifact with exactly one \`agentmesh-summary\` fenced JSON block as specified in the Decision Summary Contract.`,
    );
    return instructions.join(" ");
  }
  return "Synthesize one canonical stage artifact from the fanout outputs above.";
}

function supportsFanoutStage(stage: string): boolean {
  return stage === "plan" || stage === "review" || stage === "verify" || stage === "decide";
}

function requiresFanoutSynthesis(stage: string): boolean {
  return stage === "plan" || stage === "decide";
}

function fanoutOutputArtifactName(stage: string, agent: string): string {
  return `output_${stage}_${safeAgentId(agent)}`;
}

function fanoutCompletionArtifactName(stage: string, agent: string): string {
  if (stage === "review") {
    return reviewArtifactName(agent);
  }
  return fanoutOutputArtifactName(stage, agent);
}

function hasCompletedFanoutOutput(
  runDir: string,
  status: PacketStatus,
  stage: string,
  agent: string,
  outputPath: string,
): boolean {
  if (!existsSync(outputPath)) {
    return false;
  }
  const node = stageNodeForId(status, stage);
  const artifact = loadArtifacts(runDir)[
    node.type === "review"
      ? reviewArtifactName(agent, node)
      : fanoutCompletionArtifactName(node.id, agent)
  ];
  const relativeOutputPath = path.relative(runDir, outputPath).split(path.sep).join("/");
  return artifact?.stage === node.id && artifact.agent === agent && artifact.path === relativeOutputPath;
}

function assertPredecessorsCompleted(
  status: PacketStatus,
  stage: string,
  action = "dispatch",
): void {
  for (const node of stageNodes(status)) {
    if (node.id === stage) {
      return;
    }
    if (!stageIsCompleted(status, node.id)) {
      throw new Error(
        `cannot ${action} ${stage} before predecessor stage '${node.id}' is completed`,
      );
    }
  }
}

function appendStageEvent(
  runDir: string,
  event: string,
  status: PacketStatus,
  stage: string,
  fields: Record<string, unknown> = {},
): void {
  const node = stageNodeForId(status, stage);
  appendEvent(runDir, event, {
    stage: node.id,
    node_id: node.id,
    stage_type: node.type,
    ...fields,
  });
}

function assertAgentsAvailable(
  agentNames: string[],
  configPath?: string,
  cwd = process.cwd(),
): void {
  const configuredAgents = loadAgents(configPath, cwd);
  for (const agentName of agentNames) resolveAgent(configuredAgents, agentName);
}
