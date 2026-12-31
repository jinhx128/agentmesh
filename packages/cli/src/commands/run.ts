import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ReviewSessionModeSchema,
  expandWorkflowDefinition,
  isReleaseGateWorkflow,
  type ReviewSessionMode,
} from "@agentmesh/core";
import { normalizeAgents } from "@agentmesh/runtime/src/adapters.js";
import { isReadOnlyCapableAgent } from "@agentmesh/runtime/src/adapters/read-only.js";
import { configProvenanceForRun, loadConfig, loadConfigWithSources } from "@agentmesh/runtime/src/config.js";
import { resolveExecutionPolicyForRun } from "@agentmesh/runtime/src/flow/execution-policy.js";
import {
  attachStageArtifact,
  buildStagePrompt,
  createFlowRun,
  dispatchFlowStage,
  flowEvents,
  flowStatus,
  resumeFlow,
  retryFlowStage,
} from "@agentmesh/runtime/src/flow/index.js";
import { summarizeRunUsage } from "@agentmesh/runtime/src/flow/usage-summary.js";
import type { HostScopeInput, ResolvedReviewerSessionPolicy } from "@agentmesh/runtime/src/flow/types.js";
import { reserveTimestampedId } from "@agentmesh/runtime/src/generated-id.js";
import { workspaceCompatibilityDiagnostics } from "@agentmesh/runtime/src/packet/compatibility.js";
import { loadArtifacts, loadStatus, resolveRunDirectory } from "@agentmesh/runtime/src/packet/io.js";
import { withRunMutationLock } from "@agentmesh/runtime/src/packet/lock.js";
import { runsDirectory } from "@agentmesh/runtime/src/packet/location.js";
import { validatePacket } from "@agentmesh/runtime/src/packet/validate.js";
import { assertMcpResourceCount, assertMcpResourceServersConfigured, parseMcpResourceSpecs } from "@agentmesh/runtime/src/mcp/resource.js";
import { validateCorrectionId } from "@agentmesh/runtime/src/corrections/index.js";
import { resolveReviewReleasePolicyForWorkflow, reviewAgentIdsFromPolicy } from "@agentmesh/runtime/src/review/policy.js";
import { getWorkflow, loadWorkflowFile, workflowSearchDirs, type Workflow } from "@agentmesh/runtime/src/workflow/registry.js";
import { optionValue, optionValues, positionalArgs, readOptionFile, optionalInteger, hasOptionWithoutValue } from "../flags.js";
import { recordCliWorkspaceActivity } from "../workspace-activity.js";
import { readArtifactCommand } from "./conversations.js";

const HOST_KINDS = ["codex", "claude-code", "antigravity", "opencode", "studio-desktop", "headless-cli", "unknown"] as const;
const SCOPE_PATTERN = /^amscope_v1:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const JSON_FLAGS = new Set(["--user-gate", "--include-spec", "--json"]);
const CREATE_VALUE_OPTIONS = new Set([
  "--workflow", "--workflow-file", "--require", "--assign", "--task", "--task-file", "--title", "--run-id",
  "--timeout-seconds", "--review-session-mode", "--host-kind", "--conversation-scope", "--context-file",
  "--diff-file", "--verification-file", "--scope", "--mcp-resource", "--exclude-correction", "--file", "--attachment",
]);

export async function runCommand(args: string[], configPath?: string): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === "create") return createRun(rest, configPath);
  if (subcommand === "dispatch") return mutate(rest, configPath, "dispatch");
  if (subcommand === "retry") return mutate(rest, configPath, "retry");
  if (subcommand === "resume") return mutate(rest, configPath, "resume");
  if (subcommand === "prompt") return prompt(rest);
  if (subcommand === "attach") return attach(rest);
  if (subcommand === "status") return status(rest);
  if (subcommand === "events") return events(rest);
  if (subcommand === "artifacts") return artifacts(rest);
  if (subcommand === "validate") return validate(rest);
  if (subcommand === "read") return readArtifactCommand(rest);
  console.error("usage: agentmesh run create|dispatch|retry|resume|prompt|attach|status|events|artifacts|read|validate ...");
  return 2;
}

async function createRun(args: string[], configPath?: string): Promise<number> {
  if (args.includes("--help")) { console.log("usage: agentmesh run create --workflow <id>|--workflow-file <path> [--require reproduce|verify|handoff ...] [--assign <node>=<agent> ...] --task <text>|--task-file <path> [--file <path> ...] [--attachment <id> ...] [--context-file <path> ...] [--title <title>] [--run-id <id>]"); return 0; }
  const optionError = validateCreateOptions(args);
  if (optionError) { console.error(optionError); return 2; }
  if (hasOptionWithoutValue(args, "--file")) { console.error("--file requires a path"); return 2; }
  if (hasOptionWithoutValue(args, "--attachment")) { console.error("--attachment requires a handle"); return 2; }
  if (hasOptionWithoutValue(args, "--timeout-seconds")) { console.error("--timeout-seconds requires a value"); return 2; }
  const cwd = process.cwd();
  const workflowId = optionValue(args, "--workflow"), workflowFile = optionValue(args, "--workflow-file");
  if (Boolean(workflowId) === Boolean(workflowFile)) { console.error("--workflow and --workflow-file are mutually exclusive"); return 2; }
  if (positionalArgs(args).length !== 0) { console.error("unexpected positional argument for run create"); return 2; }
  let workflow: Workflow;
  try { workflow = workflowId ? getWorkflow(workflowId, workflowSearchDirs(cwd, configPath)) : loadWorkflowFile(workflowFile!, cwd); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 2; }
  let expanded;
  try { expanded = expandWorkflowDefinition(workflow, optionValues(args, "--require")); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 2; }
  const nodeIds = expanded.stages.map((_, index, all) => nodeIdFor(all, index));
  const assignments = resolveAssignments(workflow.assignments, optionValues(args, "--assign"), nodeIds);
  if (typeof assignments === "string") { console.error(assignments); return 2; }
  const configLoadStartedAt = Date.now();
  const resolvedConfig = loadOptionalConfigWithSources(configPath);
  const runtimeTiming = { config_load_ms: Math.max(0, Date.now() - configLoadStartedAt) };
  const policy = resolveReviewReleasePolicyForWorkflow(workflow.workflowId, resolvedConfig, expanded.requirements, workflow.copyOf);
  for (const [nodeId, agents] of Object.entries(assignments)) {
    if (nodeId === "review" || nodeId.startsWith("review_")) {
      const required = reviewAgentIdsFromPolicy(policy);
      if (required.length) assignments[nodeId] = unique([...(agents ?? []), ...required]);
    }
  }
  const missing = nodeIds.filter((id) => !(assignments[id]?.length));
  if (missing.length) { console.error(`missing node assignments: ${missing.join(", ")}`); return 2; }
  const task = resolveTask(args);
  if (typeof task === "string") { console.error(task); return 2; }
  const reviewerSession = resolveReviewerSessionRunInput(args, workflow.reviewSessionMode);
  if (typeof reviewerSession === "string") { console.error(reviewerSession); return 2; }
  const executionPolicy = resolveExecutionPolicyForRun(resolvedConfig);
  const userGate = Boolean(args.includes("--user-gate") || executionPolicy?.require_user_gate);
  const decide = assignments.decide ?? [];
  if (userGate && (decide.length !== 1 || decide[0] !== "current")) { console.error("--user-gate or execution_policy.require_user_gate requires --assign decide=current"); return 2; }
  const runId = optionValue(args, "--run-id") ?? reserveTimestampedId("workflow", runsDirectory(cwd)).id;
  let mcpResources;
  try {
    mcpResources = parseMcpResourceSpecs(optionValues(args, "--mcp-resource"));
    assertMcpResourceCount(mcpResources);
    if (mcpResources.length) assertMcpResourceServersConfigured(mcpResources, resolvedConfig?.config ?? loadConfig(configPath));
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 2; }
  const workflowSource = workflowFile ? temporaryWorkflowSource(workflow.path!, workflow) : undefined;
  try {
    const runDir = await createFlowRun({
      plan: null, execute: null, review: [], decide: null, stageAssignments: assignments,
      requirements: expanded.requirements, releaseGate: workflow.releaseGate, task: task.task,
      title: optionValue(args, "--title"), runId, userGate, workflow: workflow.workflowId, workflowSource,
      workflowCompatibility: workflowSource ? workflowCompatibilityForRun(workflow) : undefined, stages: expanded.stages,
      workflowFailurePolicy: workflow.failurePolicy, workflowFallback: workflow.fallback,
      agentTimeoutSeconds: agentTimeoutsForConfig(resolvedConfig), timeoutSeconds: optionalInteger(args, "--timeout-seconds"),
      configuredAgentIds: configuredAgentIdsForConfig(resolvedConfig), disabledAgentIds: disabledAgentIdsForConfig(resolvedConfig), readOnlyCapableAgents: readOnlyCapableAgentsForConfig(resolvedConfig), contextFiles: optionValues(args, "--context-file"),
      attachmentFiles: optionValues(args, "--file"),
      attachmentIds: optionValues(args, "--attachment"),
      diffFile: optionValue(args, "--diff-file"), verificationFile: optionValue(args, "--verification-file"),
      scopes: optionValues(args, "--scope"), mcpResources, mcpServers: resolvedConfig?.config.mcp_servers,
      contextPolicy: resolvedConfig?.config.context_policy, reviewReleasePolicy: policy, reviewerSessionPolicy: reviewerSession.policy,
      hostScopeInput: reviewerSession.hostScopeInput, executionPolicy,
      configProvenance: configProvenanceForRun(resolvedConfig, new Date().toISOString()), runtimeTiming, includeSpec: args.includes("--include-spec"),
      excludeCorrections: optionValues(args, "--exclude-correction").map(validateCorrectionId),
    }, cwd);
    recordCliWorkspaceActivity(cwd); console.log(`Run: ${runId}`); console.log(`Packet: ${runDir}`); return 0;
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 2; }
}

async function mutate(args: string[], configPath: string | undefined, action: "dispatch" | "retry" | "resume"): Promise<number> {
  if (args.includes("--stage")) { console.error("--stage was removed; use --node <node>"); return 2; }
  const run = positionalArgs(args)[0], node = optionValue(args, "--node");
  if (hasOptionWithoutValue(args, "--timeout-secs")) { console.error("--timeout-secs requires a value"); return 2; }
  if (!run || (action === "dispatch" && !node) || (args.includes("--node") && (!node || node.startsWith("--")))) {
    console.error(`usage: agentmesh run ${action} <run>${action === "dispatch" ? " --node <node|all>" : " [--node <node>]"} [--timeout-secs <n>]`); return 2;
  }
  const options = { configPath, timeoutSecs: optionalInteger(args, "--timeout-secs") }, cwd = process.cwd();
  const result = action === "dispatch" ? await dispatchFlowStage(run, node!, options, cwd)
    : action === "retry" ? await retryFlowStage(run, node, options, cwd) : await resumeFlow(run, node, options, cwd);
  recordCliWorkspaceActivity(cwd);
  if (result.dispatched.length) console.log(`Dispatched: ${result.dispatched.join(", ")}`);
  if (result.awaitingCurrent) console.log(`Awaiting current: ${result.awaitingCurrent}`);
  if (!result.dispatched.length && !result.awaitingCurrent) console.log("Nothing to dispatch");
  return 0;
}

function prompt(args: string[]): number {
  const run = positionalArgs(args)[0], node = optionValue(args, "--node");
  if (!run || !node || args.includes("--stage")) { console.error("usage: agentmesh run prompt <run> --node <node>"); return 2; }
  const runDir = resolveRunDirectory(run), status = loadStatus(runDir);
  const promptText = isReleaseGateWorkflow(status) && ["review", "decide"].includes(status.stage_nodes.find((item) => item.id === node)?.type ?? "")
    ? withRunMutationLock(runDir, `run.prompt:${node}`, () => buildStagePrompt(runDir, node))
    : buildStagePrompt(runDir, node);
  process.stdout.write(promptText); return 0;
}

function attach(args: string[]): number {
  const cwd = process.cwd(), run = positionalArgs(args)[0], node = optionValue(args, "--node");
  const text = optionValue(args, "--text") ?? readOptionFile(args, "--file");
  if (!run || !node || text === undefined || args.includes("--stage")) { console.error("usage: agentmesh run attach <run> --node <node> [--text <text>|--file <path>] [--agent <id-or-current>]"); return 2; }
  console.log(`Attached: ${attachStageArtifact(run, node, text, optionValue(args, "--agent") ?? "current", cwd)}`);
  recordCliWorkspaceActivity(cwd); return 0;
}

function status(args: string[]): number {
  const json = args.includes("--json"), run = positionalArgs(args)[0];
  if (!run || args.some((arg) => arg.startsWith("--") && arg !== "--json")) { console.error("usage: agentmesh run status <run> [--json]"); return 2; }
  const value = flowStatus(run);
  const usage = summarizeRunUsage(value.stage_attempts);
  if (json) { console.log(JSON.stringify({ ...value, usage }, null, 2)); return 0; }
  const nodes = value.stage_nodes.map((node) => node.id);
  console.log(`Run: ${value.run_id}`); console.log(`Title: ${value.title ?? "-"}`); console.log(`Run Status: ${value.run_status}`);
  console.log(`Current Node: ${value.current_stage ?? "(none)"}`); console.log(`Nodes: ${nodes.join(", ")}`);
  console.log(`Completed: ${nodes.filter((id) => value.stage_status[id] === "completed").join(", ") || "(none)"}`);
  const mainUsage = usage.input_coverage === "complete" && usage.input_total !== null && usage.output_total !== null
    ? `${usage.input_total} input, ${usage.output_total} output`
    : `partial (${usage.measured_attempts}/${usage.recorded_attempts} recorded stage attempts measured)`;
  const auxiliaryUsage = usage.auxiliary_recorded_attempts > 0
    ? usage.auxiliary_input_coverage === "complete" && usage.auxiliary_input_total !== null && usage.auxiliary_output_total !== null
      ? `; auxiliary ${usage.auxiliary_input_total} input, ${usage.auxiliary_output_total} output`
      : `; auxiliary partial (${usage.auxiliary_measured_attempts}/${usage.auxiliary_recorded_attempts} measured)`
    : "";
  console.log(`Usage: ${mainUsage}${auxiliaryUsage}`);
  return 0;
}

function events(args: string[]): number {
  const json = args.includes("--json"), run = positionalArgs(args)[0];
  if (!run || args.some((arg) => arg.startsWith("--") && arg !== "--json")) { console.error("usage: agentmesh run events <run> [--json]"); return 2; }
  const value = flowEvents(run);
  if (json) console.log(JSON.stringify(value, null, 2)); else for (const event of value) console.log(`${event.timestamp}\t${event.event}`);
  return 0;
}

function artifacts(args: string[]): number {
  const json = args.includes("--json"), run = positionalArgs(args)[0];
  if (!run || args.some((arg) => arg.startsWith("--") && arg !== "--json")) { console.error("usage: agentmesh run artifacts <run> [--json]"); return 2; }
  const value = loadArtifacts(resolveRunDirectory(run));
  if (json) { console.log(JSON.stringify(value, null, 2)); return 0; }
  for (const [name, artifact] of Object.entries(value)) console.log([name, artifact.stage, artifact.kind, artifact.path, artifact.agent ?? ""].join("\t"));
  return 0;
}

function validate(args: string[]): number {
  if (args.includes("--workspace")) {
    if (args.some((arg) => arg !== "--workspace" && arg !== "--json")) { console.error("usage: agentmesh run validate --workspace [--json]"); return 2; }
    console.log(JSON.stringify(workspaceCompatibilityDiagnostics(process.cwd(), { entrypoint: "cli" }), null, 2)); return 0;
  }
  const json = args.includes("--json"), run = positionalArgs(args)[0];
  if (!run || args.some((arg) => arg.startsWith("--") && arg !== "--json")) { console.error("usage: agentmesh run validate <run> [--json]"); return 2; }
  const result = validatePacket(run);
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (result.ok) { console.log(`Run OK: ${result.runDir}`); console.log(`Artifacts: ${result.artifactCount}`); console.log(`Events: ${result.eventCount}`); }
  else { console.error(`Run invalid: ${result.runDir}`); for (const error of result.errors) console.error(`- ${error}`); }
  return result.ok ? 0 : 1;
}

function validateCreateOptions(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (JSON_FLAGS.has(arg)) continue;
    if (!CREATE_VALUE_OPTIONS.has(arg)) return `unsupported run create option: ${arg}`;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) return `${arg} requires a value`;
    index += 1;
  }
  return undefined;
}

function resolveTask(args: string[]): { task: string } | string {
  if (args.includes("--task") && args.includes("--task-file")) return "--task and --task-file are mutually exclusive";
  const task = optionValue(args, "--task") ?? readOptionFile(args, "--task-file");
  return task ? { task } : "--task or --task-file is required";
}

function resolveAssignments(saved: Record<string, string[]>, raw: string[], nodeIds: string[]): Record<string, string[]> | string {
  const result: Record<string, string[]> = {}, valid = new Set(nodeIds), overridden = new Set<string>();
  for (const nodeId of nodeIds) result[nodeId] = [...(saved[nodeId] ?? [])];
  for (const nodeId of Object.keys(saved)) if (!valid.has(nodeId)) return `unknown assignment node: ${nodeId}`;
  for (const item of raw) {
    const parts = item.split("=");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return "--assign must be <node>=<agent>";
    const [nodeId, agentId] = parts as [string, string];
    if (!valid.has(nodeId)) return `unknown assignment node: ${nodeId}`;
    if (!overridden.has(nodeId)) { result[nodeId] = []; overridden.add(nodeId); }
    if ((agentId === "current" && result[nodeId]!.length) || (result[nodeId]!.includes("current") && agentId !== "current")) return `assignments.${nodeId} cannot combine current with workers`;
    if (result[nodeId]!.includes(agentId)) return `assignments.${nodeId} contains duplicate agent '${agentId}'`;
    result[nodeId]!.push(agentId);
  }
  return result;
}

function nodeIdFor(stages: readonly string[], index: number): string {
  const type = stages[index]!, occurrence = stages.slice(0, index + 1).filter((item) => item === type).length;
  return occurrence === 1 ? type : `${type}_${occurrence}`;
}

function unique(values: string[]): string[] { return [...new Set(values)]; }

function resolveReviewerSessionRunInput(args: string[], workflowMode: ReviewSessionMode): { policy: ResolvedReviewerSessionPolicy; hostScopeInput?: HostScopeInput } | string {
  const raw = optionValue(args, "--review-session-mode");
  if (args.includes("--review-session-mode") && (!raw || raw.startsWith("--"))) return "--review-session-mode requires a value";
  const parsed = raw === undefined ? undefined : ReviewSessionModeSchema.safeParse(raw);
  if (parsed && !parsed.success) return "--review-session-mode must be auto, interactive_continuous, or independent";
  const mode = parsed?.success ? parsed.data : workflowMode;
  const hostKind = optionValue(args, "--host-kind");
  if (hostKind !== undefined && !HOST_KINDS.includes(hostKind as (typeof HOST_KINDS)[number])) return `--host-kind must be one of ${HOST_KINDS.join(", ")}`;
  const token = optionValue(args, "--conversation-scope");
  if (token !== undefined && !SCOPE_PATTERN.test(token)) return "--conversation-scope must use the form amscope_v1:<RFC4122 UUID>";
  const effectiveMode = workflowMode === "independent" || mode === "independent" ? "independent" : "interactive_continuous";
  return { policy: { requested_mode: mode, effective_mode: effectiveMode, source: workflowMode === "independent" || raw === undefined ? "workflow" : "cli" }, ...(hostKind || token ? { hostScopeInput: { ...(hostKind ? { hostKind } : {}), ...(token ? { propagatedScopeToken: token } : {}) } } : {}) };
}

function configuredAgentIdsForConfig(resolvedConfig: ReturnType<typeof loadConfigWithSources> | undefined): ReadonlySet<string> {
  return new Set(resolvedConfig ? Object.values(normalizeAgents(resolvedConfig.config)).map(agent => agent.id) : []);
}

function disabledAgentIdsForConfig(resolvedConfig: ReturnType<typeof loadConfigWithSources> | undefined): ReadonlySet<string> {
  return new Set(resolvedConfig ? Object.values(normalizeAgents(resolvedConfig.config)).filter(agent => agent.disabled).map(agent => agent.id) : []);
}

function readOnlyCapableAgentsForConfig(resolvedConfig: ReturnType<typeof loadConfigWithSources> | undefined): ReadonlySet<string> {
  if (!resolvedConfig) return new Set();
  return new Set(Object.values(normalizeAgents(resolvedConfig.config))
    .filter(agent => isReadOnlyCapableAgent(agent))
    .map(agent => agent.id));
}

function agentTimeoutsForConfig(resolvedConfig: ReturnType<typeof loadConfigWithSources> | undefined): Record<string, number> {
  if (!resolvedConfig) return {};
  return Object.fromEntries(Object.values(normalizeAgents(resolvedConfig.config)).flatMap((agent) => agent.timeout_seconds === undefined ? [] : [[agent.id, agent.timeout_seconds]]));
}

function temporaryWorkflowSource(workflowPath: string, workflow: Workflow): Record<string, unknown> {
  return { source: "temporary", path: path.resolve(workflowPath), hash: `sha256:${createHash("sha256").update(readFileSync(workflowPath)).digest("hex")}`, schema_version: workflow.schemaVersion, workflow_recipe_version: workflow.workflowRecipeVersion, compatible_packet_schema_versions: workflow.compatiblePacketSchemaVersions };
}

function workflowCompatibilityForRun(workflow: Workflow) {
  return { source: "temporary", schemaVersion: workflow.schemaVersion, workflowRecipeVersion: workflow.workflowRecipeVersion, compatiblePacketSchemaVersions: workflow.compatiblePacketSchemaVersions };
}

function loadOptionalConfigWithSources(configPath?: string): ReturnType<typeof loadConfigWithSources> | undefined {
  try { return loadConfigWithSources(configPath); }
  catch (error) { if (error instanceof Error && error.message.startsWith("no config found")) return undefined; throw error; }
}
