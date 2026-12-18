import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BUILTIN_WORKFLOW_DEFINITIONS,
  BUILTIN_WORKFLOW_IDS,
  CURRENT_PACKET_SCHEMA_VERSION,
  CURRENT_SCHEMA_VERSION,
  REVIEW_SESSION_MODES,
  ReviewSessionModeSchema,
  STAGE_TYPES,
  StageFailurePolicySchema,
  type StageFailurePolicy,
  type StageNode,
  type StageType,
  type ReviewSessionMode,
  WORKFLOW_RECIPE_SCHEMA_VERSION,
  deriveStageNodes,
  validateWorkflowDocument,
  type WorkflowRequirement,
  type WorkflowFallbackConfig,
} from "@agentmesh/core";
import { parseTomlDocument } from "../toml.js";

const USER_WORKFLOW_DIR = path.join(".config", "agentmesh", "workflows");
export const REVIEW_GATE_RECIPE_SOURCE = "docs/workflows/review-gate.toml";
const GENERATED_WORKFLOW_ID_PATTERN = /^w-[0-9a-f]{8}$/;
const LEGACY_TEMPORARY_WORKFLOW_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const MAX_WORKFLOW_ID_GENERATION_ATTEMPTS = 64;
const WORKFLOW_TOP_LEVEL_FIELDS = new Set([
  "schema_version",
  "workflow_recipe_version",
  "compatible_packet_schema_versions",
  "name",
  "stages",
  "description",
  "when_to_use",
  "packet_artifacts",
  "quality_gates",
  "user_gate",
  "recipe_source",
  "failure_policy",
  "review_session_mode",
  "requirements",
  "supported_requirements",
  "enforced_requirements",
  "release_gate",
  "assignments",
]);
const FAILURE_POLICY_FIELDS = new Set(["stage_types", "nodes"]);
const FAILURE_POLICY_OBJECT_FIELDS = new Set(["mode", "max_fallback_agents"]);
export type WorkflowSource = "builtin" | "user" | "temporary";
export type WorkflowIdGenerator = () => string;

export interface WorkflowRegistryDirectory {
  source: "user";
  path: string;
}

export interface Workflow {
  workflowId: string;
  name: string;
  schemaVersion: typeof CURRENT_SCHEMA_VERSION;
  workflowRecipeVersion: typeof WORKFLOW_RECIPE_SCHEMA_VERSION;
  compatiblePacketSchemaVersions: (typeof CURRENT_PACKET_SCHEMA_VERSION)[];
  reviewSessionMode: ReviewSessionMode;
  releaseGate: boolean;
  stages: StageType[];
  requirements: WorkflowRequirement[];
  supportedRequirements: WorkflowRequirement[];
  enforcedRequirements: WorkflowRequirement[];
  assignments: Record<string, string[]>;
  stageNodes: StageNode[];
  description: string;
  whenToUse: string[];
  packetArtifacts: string[];
  qualityGates: string[];
  failurePolicy: WorkflowFailurePolicyConfig;
  fallback: WorkflowFallbackConfig;
  copyOf?: string;
  source: WorkflowSource;
  recipeSource?: string;
  path?: string;
}

export interface WorkflowFailurePolicyConfig {
  stage_types: Partial<Record<StageType, StageFailurePolicy>>;
  nodes: Record<string, StageFailurePolicy>;
}

export const BUILTIN_WORKFLOWS: readonly Workflow[] = BUILTIN_WORKFLOW_DEFINITIONS.map((definition) =>
  defineWorkflow({
    workflowId: definition.workflowId,
    name: definition.name,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    workflowRecipeVersion: WORKFLOW_RECIPE_SCHEMA_VERSION,
    compatiblePacketSchemaVersions: [CURRENT_PACKET_SCHEMA_VERSION],
    reviewSessionMode: definition.reviewSessionMode,
    releaseGate: definition.releaseGate,
    stages: [...definition.stages],
    requirements: [...definition.requirements],
    supportedRequirements: [...definition.supportedRequirements],
    enforcedRequirements: [...definition.enforcedRequirements],
    assignments: {},
    fallback: { stage_types: {}, nodes: {} },
    description: definition.description,
    whenToUse: [...definition.whenToUse],
    packetArtifacts: [...definition.packetArtifacts],
    qualityGates: [...definition.qualityGates],
    source: "builtin",
    ...(definition.workflowId === BUILTIN_WORKFLOW_IDS.REVIEW_GATE
      ? { recipeSource: REVIEW_GATE_RECIPE_SOURCE }
      : {}),
  }),
);

export function workflowSearchDirs(
  _cwd = process.cwd(),
  _configPath?: string,
): WorkflowRegistryDirectory[] {
  const dirs: WorkflowRegistryDirectory[] = [{ source: "user", path: path.join(os.homedir(), USER_WORKFLOW_DIR) }];
  return dedupeWorkflowDirs(dirs);
}

export function workflowRegistryDirForWrite(
  _cwd = process.cwd(),
  _configPath?: string,
): string {
  return workflowRegistryDirsForWrite().at(-1)?.path
    ?? path.join(os.homedir(), USER_WORKFLOW_DIR);
}

export function workflowRegistryDirsForWrite(): WorkflowRegistryDirectory[] {
  return [{ source: "user", path: path.join(os.homedir(), USER_WORKFLOW_DIR) }];
}

export function findRegistryWorkflow(
  workflowId: string,
  _cwd = process.cwd(),
  _configPath?: string,
): Workflow | undefined {
  const workflows = loadRegistryWorkflows(
    workflowRegistryDirsForWrite(),
  ).filter((workflow) => workflow.workflowId === workflowId);
  if (workflows.length > 1) {
    throw new Error(`multiple user workflows found with id: ${workflowId}`);
  }
  return workflows[0];
}

export function generateWorkflowRegistrationId(
  existingWorkflowIds: Iterable<string>,
  generator: WorkflowIdGenerator = defaultWorkflowIdGenerator,
): string {
  const existing = new Set(existingWorkflowIds);
  for (let attempt = 0; attempt < MAX_WORKFLOW_ID_GENERATION_ATTEMPTS; attempt += 1) {
    const candidate = generator();
    if (!GENERATED_WORKFLOW_ID_PATTERN.test(candidate)) {
      throw new Error(`generated workflow id must match w-xxxxxxxx: ${candidate}`);
    }
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  throw new Error(`could not generate a unique workflow id after ${MAX_WORKFLOW_ID_GENERATION_ATTEMPTS} attempts`);
}

export function listWorkflows(workflowDirs = workflowSearchDirs()): Workflow[] {
  const seenIds = new Set(BUILTIN_WORKFLOWS.map((workflow) => workflow.workflowId));
  const workflows = [...BUILTIN_WORKFLOWS];
  for (const workflow of loadRegistryWorkflows(workflowDirs)) {
    if (seenIds.has(workflow.workflowId)) {
      throw new Error(`duplicate workflow id '${workflow.workflowId}' in ${workflow.path}`);
    }
    workflows.push(workflow);
    seenIds.add(workflow.workflowId);
  }
  return workflows.sort(compareWorkflows);
}

export function getWorkflow(
  workflowId: string,
  workflowDirs = workflowSearchDirs(),
): Workflow {
  const workflows = listWorkflows(workflowDirs);
  const workflow = workflows.find((item) => item.workflowId === workflowId);
  if (!workflow) {
    const known = workflows.map((item) => item.workflowId).join(", ");
    throw new Error(`unknown workflow: ${workflowId}; known workflows: ${known}`);
  }
  return workflow;
}

export function loadWorkflowFile(
  workflowPath: string,
  cwd = process.cwd(),
  options: { workflowId?: string } = {},
): Workflow {
  const resolvedPath = path.isAbsolute(workflowPath)
    ? path.resolve(workflowPath)
    : path.resolve(cwd, workflowPath);
  return loadWorkflowToml(resolvedPath, "temporary", options.workflowId);
}

export function formatWorkflow(workflow: Workflow): string {
  const requiredFlags = workflow.stages.map((stage) => `--assign ${stage}=<agent>`).join("\n");
  const lines = [
    `# ${workflow.name}`,
    "",
    `ID: ${workflow.workflowId}`,
    `Source: ${workflow.source}`,
    `Stages: ${workflow.stages.join(", ")}`,
    `Node assignments:\n${requiredFlags}`,
    "",
    "Agent requirements:",
    "",
    "- Any registered AgentMesh agent with the required stage capability.",
    "- Workflows do not require Codex; Claude/Antigravity/OpenCode-only teams can use the same workflow.",
    "",
    "Description:",
    workflow.description,
    "",
  ];
  if (workflow.path) {
    lines.push("Workflow file:", workflow.path, "");
  }
  if (workflow.recipeSource) {
    lines.push("Recipe source:", workflow.recipeSource, "");
  }
  lines.push(
    "Version metadata:",
    "",
    `- schema_version: ${workflow.schemaVersion}`,
    `- workflow_recipe_version: ${workflow.workflowRecipeVersion}`,
    `- compatible_packet_schema_versions: ${workflow.compatiblePacketSchemaVersions.join(", ")}`,
    "",
  );
  lines.push(...formatBullets("When to use", workflow.whenToUse));
  lines.push(...formatBullets("Packet artifacts", workflow.packetArtifacts));
  lines.push(...formatBullets("Quality gates", workflow.qualityGates));
  return `${lines.join("\n").trimEnd()}\n`;
}

function loadRegistryWorkflows(workflowDirs: WorkflowRegistryDirectory[]): Workflow[] {
  return workflowDirs.flatMap((directory) =>
    iterWorkflowFiles(directory.path).map((workflowPath) =>
      loadWorkflowToml(workflowPath, directory.source),
    ),
  );
}

function iterWorkflowFiles(directory: string): string[] {
  if (!isDirectory(directory)) {
    return [];
  }
  return readdirSync(directory)
    .filter((entry) => entry.endsWith(".toml"))
    .sort()
    .map((entry) => path.join(directory, entry));
}

function loadWorkflowToml(
  workflowPath: string,
  source: Exclude<WorkflowSource, "builtin">,
  workflowIdOverride?: string,
): Workflow {
  const payload = parseTomlDocument(readFileSync(workflowPath, { encoding: "utf-8" }), workflowPath, "invalid workflow TOML");
  const document = validateWorkflowDocument(payload, workflowPath);
  const workflowId = validateWorkflowId(workflowIdOverride ?? workflowIdFromPath(workflowPath), workflowPath, source);
  return defineWorkflow({
    workflowId,
    name: document.name ?? titleFromId(workflowId),
    schemaVersion: document.schemaVersion,
    workflowRecipeVersion: document.workflowRecipeVersion,
    compatiblePacketSchemaVersions: document.compatiblePacketSchemaVersions,
    reviewSessionMode: document.reviewSessionMode,
    stages: document.stages,
    requirements: document.requirements,
    supportedRequirements: document.supportedRequirements,
    enforcedRequirements: document.enforcedRequirements,
    releaseGate: document.releaseGate,
    assignments: document.assignments,
    description: document.description,
    whenToUse: document.whenToUse,
    packetArtifacts: document.packetArtifacts,
    qualityGates: document.qualityGates,
    failurePolicy: document.failurePolicy,
    fallback: document.fallback,
    ...(document.copyOf ? { copyOf: document.copyOf } : {}),
    source,
    path: workflowPath,
    ...(document.recipeSource ? { recipeSource: document.recipeSource } : {}),
  });
}

function defineWorkflow(
  workflow: Omit<Workflow, "stageNodes" | "failurePolicy" | "fallback" | "reviewSessionMode" | "releaseGate" | "requirements" | "supportedRequirements" | "enforcedRequirements"> & {
    failurePolicy?: WorkflowFailurePolicyConfig;
    fallback?: WorkflowFallbackConfig;
    reviewSessionMode?: ReviewSessionMode;
    releaseGate?: boolean;
    requirements?: WorkflowRequirement[];
    supportedRequirements?: WorkflowRequirement[];
    enforcedRequirements?: WorkflowRequirement[];
    assignments?: Record<string, string[]>;
  },
): Workflow {
  const {
    failurePolicy = emptyFailurePolicy(),
    reviewSessionMode = "auto",
    releaseGate = false,
    requirements = [],
    supportedRequirements = [],
    enforcedRequirements = [],
    assignments = {},
    fallback = { stage_types: {}, nodes: {} },
    ...rest
  } = workflow;
  return {
    ...rest,
    failurePolicy,
    reviewSessionMode,
    releaseGate,
    requirements,
    supportedRequirements,
    enforcedRequirements,
    assignments,
    fallback,
    stageNodes: deriveStageNodes(rest.stages),
  };
}

function emptyFailurePolicy(): WorkflowFailurePolicyConfig {
  return { stage_types: {}, nodes: {} };
}

function workflowVersionMetadata(): Pick<
  Workflow,
  "schemaVersion" | "workflowRecipeVersion" | "compatiblePacketSchemaVersions"
> {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    workflowRecipeVersion: WORKFLOW_RECIPE_SCHEMA_VERSION,
    compatiblePacketSchemaVersions: [CURRENT_PACKET_SCHEMA_VERSION],
  };
}

function validateWorkflowId(
  workflowId: string,
  workflowPath: string,
  _source: Exclude<WorkflowSource, "builtin">,
): string {
  if (Object.values(BUILTIN_WORKFLOW_IDS).includes(workflowId as never)) throw new Error(`workflow ${workflowPath}: built-in workflow id cannot be used by a user or temporary file`);
  if (!LEGACY_TEMPORARY_WORKFLOW_ID_PATTERN.test(workflowId)) {
    throw new Error(
      `workflow ${workflowPath}: id must start with a letter and contain only letters, numbers, underscore, or dash`,
    );
  }
  return workflowId;
}

function workflowIdFromPath(workflowPath: string): string {
  return path.basename(workflowPath, ".toml");
}


function defaultWorkflowIdGenerator(): string {
  return `w-${randomBytes(4).toString("hex")}`;
}

function titleFromId(workflowId: string): string {
  return workflowId.replaceAll("-", " ").replaceAll("_", " ").replace(/\b\w/g, (char) =>
    char.toUpperCase(),
  );
}

function compareWorkflows(left: Workflow, right: Workflow): number {
  const sourceOrder: Record<WorkflowSource, number> = {
    builtin: 0,
    user: 1,
    temporary: 2,
  };
  return (
    sourceOrder[left.source] - sourceOrder[right.source] ||
    left.workflowId.localeCompare(right.workflowId)
  );
}

function formatBullets(heading: string, values: string[]): string[] {
  return [heading, "", ...values.map((value) => `- ${value}`), ""];
}

function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function dedupeWorkflowDirs(dirs: WorkflowRegistryDirectory[]): WorkflowRegistryDirectory[] {
  const seen = new Set<string>();
  const deduped: WorkflowRegistryDirectory[] = [];
  for (const directory of dirs) {
    const resolved = path.resolve(directory.path);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      deduped.push({ ...directory, path: resolved });
    }
  }
  return deduped;
}
