import type { StudioCatalogWorkflow } from "../../api/catalog.js";
import { isString } from "./catalog-helpers.js";

export interface WorkflowManualFields {
  name: string;
  stages: string;
  description: string;
  whenToUse: string;
  packetArtifacts: string;
  qualityGates: string;
  requirements: string;
  supportedRequirements: string;
  enforcedRequirements: string;
  releaseGate: boolean;
  reviewSessionMode: string;
  copyOf: string;
  assignments: string;
  failurePolicy?: string;
  fallback?: string;
}

export const MAX_FANOUT_AGENTS = 6;

const MAX_EXECUTE_AGENTS = 1;

export function buildWorkflowTomlFromManualFields(fields: WorkflowManualFields): string {
  const stages = parseListField(fields.stages);
  const workflowName = fields.name.trim();
  const whenToUse = parseListField(fields.whenToUse);
  const packetArtifacts = parseListField(fields.packetArtifacts);
  const qualityGates = parseListField(fields.qualityGates);
  const lines = [
    "schema_version = 1",
    "workflow_recipe_version = 1",
    "compatible_packet_schema_versions = [2]",
    `name = ${tomlString(workflowName)}`,
    `stages = ${tomlArray(stages)}`,
    `description = ${tomlString(fields.description.trim())}`,
    `when_to_use = ${tomlArray(whenToUse.length > 0 ? whenToUse : [`使用 ${workflowName} 工作流。`])}`,
    `packet_artifacts = ${tomlArray(packetArtifacts.length > 0 ? packetArtifacts : defaultPacketArtifacts(stages))}`,
    `quality_gates = ${tomlArray(qualityGates.length > 0 ? qualityGates : ["完成后记录决策和风险。"])}`,
    `requirements = ${tomlArray(parseListField(fields.requirements))}`,
    `supported_requirements = ${tomlArray(parseListField(fields.supportedRequirements))}`,
    `enforced_requirements = ${tomlArray(parseListField(fields.enforcedRequirements))}`,
    `release_gate = ${fields.releaseGate ? "true" : "false"}`,
    `review_session_mode = ${JSON.stringify(fields.reviewSessionMode || "auto")}`,
    ...(fields.copyOf ? [`copy_of = ${JSON.stringify(fields.copyOf)}`] : []),
    `failure_policy = ${fields.failurePolicy?.trim() || "{ stage_types = {}, nodes = {} }"}`,
    `fallback = ${fields.fallback?.trim() || "{ stage_types = {}, nodes = {} }"}`,
    "",
  ];
  const assignments = normalizeStageAssignments(fields.assignments);
  if (assignments.length > 0) {
    lines.push("[assignments]");
    for (const [nodeId, agents] of assignments) lines.push(`${nodeId} = ${tomlArray(agents)}`);
    lines.push("");
  }
  return lines.join("\n");
}

export function emptyWorkflowManualFields(): WorkflowManualFields {
  return {
    name: "",
    stages: "plan, review, decide",
    description: "",
    whenToUse: "",
    packetArtifacts: "",
    qualityGates: "",
    requirements: "",
    supportedRequirements: "",
    enforcedRequirements: "",
    releaseGate: false,
    reviewSessionMode: "auto", copyOf: "",
    assignments: "",
  };
}

export function workflowToManualFields(workflow: StudioCatalogWorkflow): WorkflowManualFields {
  return {
    name: workflow.name,
    stages: workflow.stages.join(", "),
    description: workflow.description ?? `${workflow.name} 工作流。`,
    whenToUse: (workflow.whenToUse ?? []).join("\n"),
    packetArtifacts: (workflow.packetArtifacts ?? []).join("\n"),
    qualityGates: (workflow.qualityGates ?? []).join("\n"),
    requirements: (workflow.requirements ?? []).join(", "),
    supportedRequirements: (workflow.supportedRequirements ?? []).join(", "),
    enforcedRequirements: (workflow.enforcedRequirements ?? []).join(", "),
    releaseGate: workflow.releaseGate ?? false,
    copyOf: workflow.source === "builtin" ? workflow.workflowId : workflow.copyOf ?? "",
    reviewSessionMode: workflow.reviewSessionMode ?? "auto",
    failurePolicy: workflow.failurePolicy ? inlineToml(workflow.failurePolicy) : undefined,
    fallback: workflow.fallback ? inlineToml(workflow.fallback) : undefined,
    assignments: Object.entries(workflow.assignments ?? {}).map(([nodeId, agents]) => `${nodeId} = ${agents.join(", ")}`).join("\n"),
  };
}

export function maxAgentsForStageAssignment(stageId: string): number {
  return stageId === "execute" || stageId.startsWith("execute_")
    ? MAX_EXECUTE_AGENTS
    : MAX_FANOUT_AGENTS;
}

export function limitSelection(values: string[], maxValues: number): string[] {
  return values.slice(0, maxValues);
}

function normalizeAgentSelection(value: unknown): string[] {
  if (Array.isArray(value)) return uniqueStrings(value.map((item) => typeof item === "string" ? item.trim() : "").filter(Boolean));
  return typeof value === "string" ? parseListField(value) : [];
}

function normalizeStageAssignments(value: unknown): Array<[string, string[]]> {
  if (typeof value === "string") {
    return parseStageAssignmentLines(value);
  }
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value)
    .map(([stageId, agents]) => [stageId, normalizeAgentSelection(agents)] as [string, string[]])
    .filter(([stageId, agents]) => stageId.trim().length > 0 && agents.length > 0);
}

export function parseListField(value: string): string[] {
  return uniqueStrings(value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean));
}

function parseStageAssignmentLines(value: string): Array<[string, string[]]> {
  const assignments: Array<[string, string[]]> = [];
  for (const line of value.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const separatorIndex = firstAssignmentSeparator(trimmed);
    if (separatorIndex === -1) {
      continue;
    }
    const nodeId = trimmed.slice(0, separatorIndex).trim();
    const agents = parseListField(trimmed.slice(separatorIndex + 1));
    if (nodeId && agents.length > 0) {
      assignments.push([nodeId, agents]);
    }
  }
  return assignments;
}

function firstAssignmentSeparator(value: string): number {
  const equalsIndex = value.indexOf("=");
  const colonIndex = value.indexOf(":");
  if (equalsIndex === -1) {
    return colonIndex;
  }
  if (colonIndex === -1) {
    return equalsIndex;
  }
  return Math.min(equalsIndex, colonIndex);
}

function inlineToml(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(inlineToml).join(", ")}]`;
  if (isRecord(value)) return `{ ${Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `${/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)} = ${inlineToml(item)}`).join(", ")} }`;
  return JSON.stringify(String(value));
}

const CANONICAL_STAGE_ARTIFACTS: Record<string, string> = {
  plan: "plan.md",
  execute: "handoff.md",
  verify: "verification.md",
  review: "findings.md",
  decide: "decision.md",
};

function defaultPacketArtifacts(stages: string[]): string[] {
  return uniqueStrings([
    "request.md",
    ...stages.map((stage) => CANONICAL_STAGE_ARTIFACTS[stage]).filter(isString),
  ]);
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: string[]): string {
  return `[${values.map(tomlString).join(", ")}]`;
}

export function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

export function sourceNameFromId(value: string, fallback: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
  return `${slug || fallback}.toml`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
