import {
  CURRENT_PACKET_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION, REVIEW_SESSION_MODES, ReviewSessionModeSchema,
  STAGE_TYPES, StageFailurePolicySchema, WORKFLOW_RECIPE_SCHEMA_VERSION, deriveStageNodes,
  type ReviewSessionMode, type StageFailurePolicy, type StageNode, type StageType,
} from "./index.js";

export const WORKFLOW_REQUIREMENTS = ["reproduce", "verify", "handoff"] as const;
export type WorkflowRequirement = (typeof WORKFLOW_REQUIREMENTS)[number];

export const BUILTIN_WORKFLOW_IDS = {
  IMPLEMENTATION_PLAN: "w-4963ede2",
  REVIEW_GATE: "w-9d94d0db",
  GUIDED_DELIVERY: "w-f43236a0",
  RESEARCH_SPIKE: "w-218be11e",
  RELEASE_CHECK: "w-67ef1b1f",
} as const;
export type BuiltinWorkflowId = (typeof BUILTIN_WORKFLOW_IDS)[keyof typeof BUILTIN_WORKFLOW_IDS];

export interface WorkflowDefinition {
  workflowId: string;
  name: string;
  stages: StageType[];
  requirements: WorkflowRequirement[];
  supportedRequirements: WorkflowRequirement[];
  enforcedRequirements: WorkflowRequirement[];
  description: string;
  whenToUse: string[];
  packetArtifacts: string[];
  qualityGates: string[];
  reviewSessionMode: ReviewSessionMode;
  releaseGate: boolean;
}

export const BUILTIN_WORKFLOW_DEFINITIONS: readonly WorkflowDefinition[] = [
  {
    workflowId: BUILTIN_WORKFLOW_IDS.IMPLEMENTATION_PLAN,
    name: "Implementation Plan",
    stages: ["plan", "decide"],
    requirements: [],
    supportedRequirements: [],
    enforcedRequirements: [],
    description: "Turn a request into a scoped implementation plan before any agent starts changing files.",
    whenToUse: ["The task needs a plan or role assignment before execution."],
    packetArtifacts: ["request.md", "assignment.toml", "plan.md", "decision.md"],
    qualityGates: [
      "The plan states goals, scope, non-goals, risks, verification, and handoff criteria.",
      "The decision records whether the plan is approved, revised, or blocked.",
    ],
    reviewSessionMode: "auto",
    releaseGate: false,
  },
  {
    workflowId: BUILTIN_WORKFLOW_IDS.REVIEW_GATE,
    name: "Review Gate",
    stages: ["review", "decide"],
    requirements: [],
    supportedRequirements: [],
    enforcedRequirements: [],
    description: "Collect independent reviews, then merge, verify, and classify findings.",
    whenToUse: ["A diff, plan, or deliverable needs reviewer evidence before a decision."],
    packetArtifacts: ["request.md", "assignment.toml", "reviews/<reviewer>.md", "findings.md", "decision.md"],
    qualityGates: [
      "Reviewer outputs are read-only inputs until the decider checks them against facts.",
      "Findings are classified as accepted, rejected, or needing a decision.",
    ],
    reviewSessionMode: "independent",
    releaseGate: false,
  },
  {
    workflowId: BUILTIN_WORKFLOW_IDS.GUIDED_DELIVERY,
    name: "Task Delivery",
    stages: ["plan", "execute", "review", "decide"],
    requirements: [],
    supportedRequirements: ["reproduce", "verify"],
    enforcedRequirements: [],
    description: "Deliver a requested artifact through planned work, review, and decision synthesis.",
    whenToUse: ["A feature, fix, document, configuration, or other deliverable needs traceable execution and review."],
    packetArtifacts: ["request.md", "plan.md", "handoff.md", "reviews/<reviewer>.md", "findings.md", "decision.md"],
    qualityGates: [
      "The plan identifies the deliverable, scope, non-goals, risks, and verification approach.",
      "Review inspects the delivered artifact and consumes any required verification evidence.",
    ],
    reviewSessionMode: "auto",
    releaseGate: false,
  },
  {
    workflowId: BUILTIN_WORKFLOW_IDS.RESEARCH_SPIKE,
    name: "Research and Handoff",
    stages: ["plan", "execute", "decide"],
    requirements: [],
    supportedRequirements: ["handoff"],
    enforcedRequirements: [],
    description: "Investigate an uncertain technical question or package current state for another executor.",
    whenToUse: ["The next step depends on evidence, or work pauses and must be resumed without private chat history."],
    packetArtifacts: ["request.md", "plan.md", "handoff.md", "decision.md"],
    qualityGates: [
      "Research states facts, assumptions, evidence, timebox, and recommendation.",
      "Handoff records current state, file scope, verified items, unverified items, risk, and next step.",
    ],
    reviewSessionMode: "auto",
    releaseGate: false,
  },
  {
    workflowId: BUILTIN_WORKFLOW_IDS.RELEASE_CHECK,
    name: "Release Check",
    stages: ["review", "decide"],
    requirements: [],
    supportedRequirements: [],
    enforcedRequirements: [],
    description: "Run a final independent readiness review over tests, evidence, documentation, and known risk.",
    whenToUse: ["A change is ready to merge, publish, or hand to another maintainer."],
    packetArtifacts: [
      "request.md", "status.json", "events.jsonl", "artifacts.toml",
      "release-summary.md", "findings.md", "decision.md",
    ],
    qualityGates: [
      "The decision lists verified commands, skipped checks, open risks, and one release verdict.",
      "Known blockers remain visible. Only ready permits a passing release check.",
    ],
    reviewSessionMode: "independent",
    releaseGate: true,
  },
];

export function isWorkflowRequirement(value: unknown): value is WorkflowRequirement {
  return typeof value === "string" && (WORKFLOW_REQUIREMENTS as readonly string[]).includes(value);
}

export function uniqueWorkflowRequirements(values: readonly unknown[], label = "requirements"): WorkflowRequirement[] {
  const result: WorkflowRequirement[] = [];
  for (const value of values) {
    if (!isWorkflowRequirement(value)) throw new Error(`${label}: unsupported requirement '${String(value)}'`);
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

export function expandWorkflowDefinition(
  definition: WorkflowDefinition,
  requested: readonly unknown[] = [],
): { stages: StageType[]; requirements: WorkflowRequirement[]; enforcedRequirements: WorkflowRequirement[] } {
  const additions = uniqueWorkflowRequirements(requested);
  const enforced = uniqueWorkflowRequirements(definition.enforcedRequirements, "enforced requirements");
  for (const requirement of [...enforced, ...definition.requirements, ...additions]) {
    if (!definition.supportedRequirements.includes(requirement)) {
      throw new Error(`workflow ${definition.workflowId} does not support requirement '${requirement}'`);
    }
  }
  const requirements = uniqueWorkflowRequirements([...enforced, ...definition.requirements, ...additions]);
  const stages = [...definition.stages];
  if (requirements.includes("verify") && !stages.includes("verify")) {
    const executables = stages.flatMap((stage, index) => stage === "execute" ? [index] : []);
    const reviewIndex = stages.indexOf("review");
    if (executables.length !== 1 || reviewIndex !== executables[0] + 1) {
      throw new Error(`workflow ${definition.workflowId} cannot insert verify: exactly one execute immediately before review is required`);
    }
    stages.splice(reviewIndex, 0, "verify");
  }
  deriveStageNodes(stages);
  return { stages, requirements, enforcedRequirements: enforced };
}

export function canonicalStageArtifact(stage: StageType): string {
  const artifacts: Record<StageType, string> = {
    plan: "plan.md",
    execute: "handoff.md",
    verify: "verification.md",
    review: "findings.md",
    decide: "decision.md",
  };
  return artifacts[stage];
}

export function isReleaseGateWorkflow(state: { workflow_release_gate?: boolean; workflow?: string }): boolean {
  return state.workflow_release_gate ?? state.workflow === BUILTIN_WORKFLOW_IDS.RELEASE_CHECK;
}

export interface WorkflowFailurePolicyConfig {
  stage_types: Partial<Record<StageType, StageFailurePolicy>>;
  nodes: Record<string, StageFailurePolicy>;
}

export interface ValidatedWorkflowDocument {
  name?: string;
  schemaVersion: typeof CURRENT_SCHEMA_VERSION;
  workflowRecipeVersion: typeof WORKFLOW_RECIPE_SCHEMA_VERSION;
  compatiblePacketSchemaVersions: (typeof CURRENT_PACKET_SCHEMA_VERSION)[];
  reviewSessionMode: ReviewSessionMode;
  stages: StageType[];
  stageNodes: StageNode[];
  requirements: WorkflowRequirement[];
  supportedRequirements: WorkflowRequirement[];
  enforcedRequirements: WorkflowRequirement[];
  releaseGate: boolean;
  assignments: Record<string, string[]>;
  description: string;
  whenToUse: string[];
  packetArtifacts: string[];
  qualityGates: string[];
  failurePolicy: WorkflowFailurePolicyConfig;
  fallback: WorkflowFallbackConfig;
  copyOf?: string;
  recipeSource?: string;
}

const WORKFLOW_FIELDS = new Set([
  "schema_version", "workflow_recipe_version", "compatible_packet_schema_versions", "name", "stages",
  "description", "when_to_use", "packet_artifacts", "quality_gates", "user_gate", "recipe_source",
  "failure_policy", "review_session_mode", "requirements", "supported_requirements", "enforced_requirements",
  "release_gate", "assignments", "fallback", "copy_of",
]);

/** Shared validation for file and HTTP projections. File identity and I/O remain caller-owned. */
export function validateWorkflowDocument(payload: Record<string, unknown>, label: string): ValidatedWorkflowDocument {
  for (const [key, value] of Object.entries(payload)) {
    if (!WORKFLOW_FIELDS.has(key)) throw new Error(`workflow ${label}: unknown top-level field: ${key}`);
    if (isRecord(value) && !["failure_policy", "assignments", "fallback"].includes(key)) {
      throw new Error(`workflow ${label}: sections are not supported: ${key}`);
    }
  }
  if (payload.schema_version !== CURRENT_SCHEMA_VERSION) throw new Error(`workflow ${label}: schema_version must be ${CURRENT_SCHEMA_VERSION}`);
  if (payload.workflow_recipe_version !== WORKFLOW_RECIPE_SCHEMA_VERSION) throw new Error(`workflow ${label}: workflow_recipe_version must be ${WORKFLOW_RECIPE_SCHEMA_VERSION}`);
  const compatible = payload.compatible_packet_schema_versions;
  if (!Array.isArray(compatible) || compatible.length !== 1 || compatible[0] !== CURRENT_PACKET_SCHEMA_VERSION) {
    throw new Error(`workflow ${label}: compatible_packet_schema_versions must equal [${CURRENT_PACKET_SCHEMA_VERSION}]`);
  }
  const review = ReviewSessionModeSchema.safeParse(payload.review_session_mode ?? "auto");
  if (!review.success) throw new Error(`workflow ${label}: review_session_mode must be one of ${REVIEW_SESSION_MODES.join(", ")}`);
  if (!Object.hasOwn(payload, "stages")) throw new Error(`workflow ${label}: stages must be present and be a list of strings`);
  const stages = requiredStringArray(payload, "stages", label);
  let stageNodes: StageNode[];
  try { stageNodes = deriveStageNodes(stages); }
  catch (error) { throw new Error(`workflow ${label}: ${error instanceof Error ? error.message : String(error)}`); }
  const stageTypes = stages as StageType[];
  const packetArtifacts = requiredStringArray(payload, "packet_artifacts", label);
  const requirements = requirementValues(payload.requirements, "requirements", label);
  const supportedRequirements = requirementValues(payload.supported_requirements, "supported_requirements", label);
  const enforcedRequirements = requirementValues(payload.enforced_requirements, "enforced_requirements", label);
  for (const requirement of [...requirements, ...enforcedRequirements]) if (!supportedRequirements.includes(requirement)) {
    throw new Error(`workflow ${label}: requirement '${requirement}' is not supported`);
  }
  if (payload.release_gate !== undefined && typeof payload.release_gate !== "boolean") throw new Error(`workflow ${label}: release_gate must be a boolean`);
  const effectiveRequirements = uniqueWorkflowRequirements([...enforcedRequirements, ...requirements]);
  const effectiveStages = [...stageTypes];
  if (effectiveRequirements.includes("verify") && !effectiveStages.includes("verify")) {
    const executes = effectiveStages.flatMap((stage, index) => stage === "execute" ? [index] : []);
    const reviewIndex = effectiveStages.indexOf("review");
    if (executes.length !== 1 || reviewIndex !== executes[0] + 1) throw new Error(`workflow ${label}: requirement 'verify' requires exactly one execute immediately before review`);
    effectiveStages.splice(reviewIndex, 0, "verify");
  }
  const effectiveNodes = deriveStageNodes(effectiveStages);
  const artifactSet = new Set(packetArtifacts);
  for (const stage of new Set(effectiveStages)) {
    const artifact = canonicalStageArtifact(stage);
    if (!artifactSet.has(artifact)) throw new Error(`workflow ${label}: packet_artifacts missing canonical artifact ${artifact} for ${stage}`);
  }
  if (payload.release_gate === true) {
    const decisions = effectiveNodes.filter((node) => node.type === "decide");
    if (decisions.length !== 1 || effectiveNodes.at(-1)?.type !== "decide") throw new Error(`workflow ${label}: release workflow must end with exactly one decide node`);
  }
  const copyOf = optionalStringValue(payload.copy_of);
  if (copyOf) {
    const source = BUILTIN_WORKFLOW_DEFINITIONS.find((item) => item.workflowId === copyOf);
    if (!source) throw new Error(`workflow ${label}: copy_of must reference a current built-in workflow`);
    if ((payload.release_gate === true) !== source.releaseGate) throw new Error(`workflow ${label}: copy cannot change release_gate`);
    if (source.reviewSessionMode === "independent" && review.data !== "independent") throw new Error(`workflow ${label}: copy cannot relax independent review`);
    for (const requirement of source.enforcedRequirements) if (!enforcedRequirements.includes(requirement)) throw new Error(`workflow ${label}: copy cannot remove enforced requirement '${requirement}'`);
  }
  const description = requiredString(payload, "description", label);
  const whenToUse = requiredStringArray(payload, "when_to_use", label);
  const qualityGates = requiredStringArray(payload, "quality_gates", label);
  const recipeSource = optionalStringValue(payload.recipe_source);
  const name = optionalStringValue(payload.name);
  return {
    ...(name ? { name } : {}),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    workflowRecipeVersion: WORKFLOW_RECIPE_SCHEMA_VERSION,
    compatiblePacketSchemaVersions: [CURRENT_PACKET_SCHEMA_VERSION],
    reviewSessionMode: review.data,
    stages: stageTypes,
    stageNodes,
    requirements,
    supportedRequirements,
    enforcedRequirements,
    releaseGate: payload.release_gate === true,
    assignments: validateAssignments(payload.assignments, effectiveNodes, label),
    description,
    whenToUse,
    packetArtifacts,
    qualityGates,
    failurePolicy: validateFailurePolicy(payload.failure_policy, effectiveNodes, label),
    fallback: validateFallback(payload.fallback, effectiveNodes, label),
    ...(copyOf ? { copyOf } : {}),
    ...(recipeSource ? { recipeSource } : {}),
  };
}

function validateAssignments(value: unknown, nodes: StageNode[], label: string): Record<string, string[]> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`workflow ${label}: assignments must be a table`);
  const result: Record<string, string[]> = {};
  for (const [nodeId, raw] of Object.entries(value)) {
    if (!nodes.some((node) => node.id === nodeId)) throw new Error(`workflow ${label}: assignments references unknown node '${nodeId}'`);
    if (!Array.isArray(raw) || raw.some((agent) => typeof agent !== "string" || !agent.trim())) throw new Error(`workflow ${label}: assignments.${nodeId} must be a list of agent ids`);
    const agents = raw.map((agent) => (agent as string).trim());
    if (new Set(agents).size !== agents.length) throw new Error(`workflow ${label}: assignments.${nodeId} contains a duplicate agent`);
    if (agents.includes("current") && agents.length !== 1) throw new Error(`workflow ${label}: assignments.${nodeId} cannot mix current with worker agents`);
    result[nodeId] = agents;
  }
  return result;
}

export interface WorkflowFallbackConfig {
  agents?: string[];
  max_attempts_per_agent?: number;
  timeout_seconds?: number;
  stage_types: Partial<Record<StageType, Omit<WorkflowFallbackConfig, "stage_types" | "nodes"> & { inherit_common?: boolean }>>;
  nodes: Record<string, Omit<WorkflowFallbackConfig, "stage_types" | "nodes"> & { inherit_common?: boolean; inherit_stage_type?: boolean }>;
}

function validateFallback(value: unknown, nodes: StageNode[], label: string): WorkflowFallbackConfig {
  if (value === undefined) return { stage_types: {}, nodes: {} };
  if (!isRecord(value)) throw new Error(`workflow ${label}: fallback must be a table`);
  const allowed = new Set(["agents", "max_attempts_per_agent", "timeout_seconds", "stage_types", "nodes"]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`workflow ${label}: unknown fallback field '${key}'`);
  validateFallbackValues({ ...(value.agents === undefined ? {} : { agents: value.agents }), ...(value.max_attempts_per_agent === undefined ? {} : { max_attempts_per_agent: value.max_attempts_per_agent }), ...(value.timeout_seconds === undefined ? {} : { timeout_seconds: value.timeout_seconds }) }, `workflow ${label}: fallback`);
  const stageTypes: WorkflowFallbackConfig["stage_types"] = {};
  if (value.stage_types !== undefined) {
    if (!isRecord(value.stage_types)) throw new Error(`workflow ${label}: fallback.stage_types must be a table`);
    for (const [stage, entry] of Object.entries(value.stage_types)) {
      if (!STAGE_TYPES.includes(stage as StageType)) throw new Error(`workflow ${label}: fallback.stage_types references unsupported stage '${stage}'`);
      if (!isRecord(entry)) throw new Error(`workflow ${label}: fallback.stage_types.${stage} must be a table`);
      if (entry.inherit_stage_type !== undefined) throw new Error(`workflow ${label}: fallback.stage_types.${stage}.inherit_stage_type is not supported`);
      validateFallbackValues(entry, `workflow ${label}: fallback.stage_types.${stage}`);
      if (entry.inherit_common !== undefined && typeof entry.inherit_common !== "boolean") throw new Error(`workflow ${label}: fallback.stage_types.${stage}.inherit_common must be a boolean`);
      stageTypes[stage as StageType] = { ...fallbackValues(entry), ...(entry.inherit_common === undefined ? {} : { inherit_common: entry.inherit_common }) };
    }
  }
  const nodeEntries: WorkflowFallbackConfig["nodes"] = {};
  if (value.nodes !== undefined) {
    if (!isRecord(value.nodes)) throw new Error(`workflow ${label}: fallback.nodes must be a table`);
    for (const [nodeId, entry] of Object.entries(value.nodes)) {
      if (!nodes.some((node) => node.id === nodeId)) throw new Error(`workflow ${label}: fallback.nodes references unknown node '${nodeId}'`);
      if (!isRecord(entry)) throw new Error(`workflow ${label}: fallback.nodes.${nodeId} must be a table`);
      const { inherit_common: common, inherit_stage_type: stage, ...rest } = entry;
      validateFallbackValues(rest, `workflow ${label}: fallback.nodes.${nodeId}`);
      if (common !== undefined && typeof common !== "boolean") throw new Error(`workflow ${label}: fallback.nodes.${nodeId}.inherit_common must be a boolean`);
      if (stage !== undefined && typeof stage !== "boolean") throw new Error(`workflow ${label}: fallback.nodes.${nodeId}.inherit_stage_type must be a boolean`);
      nodeEntries[nodeId] = { ...fallbackValues(rest), ...(common === undefined ? {} : { inherit_common: common }), ...(stage === undefined ? {} : { inherit_stage_type: stage }) };
    }
  }
  const common = fallbackValues(value);
  return { ...common, stage_types: stageTypes, nodes: nodeEntries };
}

function fallbackValues(value: Record<string, unknown>): Omit<WorkflowFallbackConfig, "stage_types" | "nodes"> {
  return {
    ...(value.agents === undefined ? {} : { agents: [...value.agents as string[]] }),
    ...(value.max_attempts_per_agent === undefined ? {} : { max_attempts_per_agent: value.max_attempts_per_agent as number }),
    ...(value.timeout_seconds === undefined ? {} : { timeout_seconds: value.timeout_seconds as number }),
  };
}

function validateFallbackValues(value: Record<string, unknown>, label: string): void {
  const allowed = new Set(["agents", "max_attempts_per_agent", "timeout_seconds", "inherit_common", "inherit_stage_type"]);
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`${label}: unknown field '${key}'`);
  if (value.agents !== undefined && (!Array.isArray(value.agents) || value.agents.some((agent) => typeof agent !== "string" || !agent.trim()))) throw new Error(`${label}.agents must be a list of agent ids`);
  if (value.max_attempts_per_agent !== undefined && (!Number.isInteger(value.max_attempts_per_agent) || (value.max_attempts_per_agent as number) < 1 || (value.max_attempts_per_agent as number) > 2)) throw new Error(`${label}.max_attempts_per_agent must be between 1 and 2`);
  if (value.timeout_seconds !== undefined && (!Number.isInteger(value.timeout_seconds) || (value.timeout_seconds as number) < 30 || (value.timeout_seconds as number) > 3600)) throw new Error(`${label}.timeout_seconds must be between 30 and 3600`);
}

function validateFailurePolicy(value: unknown, nodesAllowed: StageNode[], label: string): WorkflowFailurePolicyConfig {
  if (value === undefined) return { stage_types: {}, nodes: {} };
  if (!isRecord(value)) throw new Error(`workflow ${label}: failure_policy must be a table`);
  for (const key of Object.keys(value)) if (!["stage_types", "nodes"].includes(key)) throw new Error(`workflow ${label}: unknown failure_policy field '${key}'; expected stage_types or nodes`);
  const stagePolicies: Partial<Record<StageType, StageFailurePolicy>> = {};
  if (value.stage_types !== undefined) {
    if (!isRecord(value.stage_types)) throw new Error(`workflow ${label}: failure_policy.stage_types must be a table`);
    for (const [stage, policy] of Object.entries(value.stage_types)) {
      if (!STAGE_TYPES.includes(stage as StageType)) throw new Error(`workflow ${label}: unknown failure_policy stage type '${stage}'; valid stage types: ${STAGE_TYPES.join(", ")}`);
      stagePolicies[stage as StageType] = parseFailurePolicyObject(policy, `workflow ${label}: failure_policy.stage_types.${stage}`);
    }
  }
  const nodes: Record<string, StageFailurePolicy> = {};
  if (value.nodes !== undefined) {
    if (!isRecord(value.nodes)) throw new Error(`workflow ${label}: failure_policy.nodes must be a table`);
    for (const [nodeId, policy] of Object.entries(value.nodes)) {
      if (!nodesAllowed.some((node) => node.id === nodeId)) throw new Error(`workflow ${label}: unknown failure_policy node id '${nodeId}'; valid node ids: ${nodesAllowed.map((node) => node.id).join(", ")}`);
      nodes[nodeId] = parseFailurePolicyObject(policy, `workflow ${label}: failure_policy.nodes.${nodeId}`);
    }
  }
  return { stage_types: stagePolicies, nodes };
}

function parseFailurePolicyObject(value: unknown, label: string): StageFailurePolicy {
  if (!isRecord(value)) throw new Error(`${label} must be a table`);
  for (const key of Object.keys(value)) if (!["mode", "max_fallback_agents"].includes(key)) throw new Error(`${label}: unknown ${label.replace(/^workflow [^:]+: /, "")} field: ${key}`);
  const parsed = StageFailurePolicySchema.safeParse(value);
  if (!parsed.success) throw new Error(`${label} ${parsed.error.issues[0]?.message ?? "is invalid"}`);
  return parsed.data;
}

function requiredString(payload: Record<string, unknown>, key: string, label: string): string {
  const value = optionalStringValue(payload[key]);
  if (!value) throw new Error(`workflow ${label}: ${key} must be a non-empty string`);
  return value;
}

function requiredStringArray(payload: Record<string, unknown>, key: string, label: string): string[] {
  let values: string[];
  try { values = stringValues(payload[key], key === "stages"); } catch (error) { throw new Error(`workflow ${label}: ${key} ${error instanceof Error ? error.message : String(error)}`); }
  if (values.length === 0 && !(key === "stages" && Array.isArray(payload[key]))) throw new Error(`workflow ${label}: ${key} must be a non-empty list of strings`);
  return values;
}

function requirementValues(value: unknown, key: string, label: string): WorkflowRequirement[] {
  if (value === undefined) return [];
  try { return uniqueWorkflowRequirements(stringValues(value), `workflow ${label}: ${key}`); }
  catch (error) { if (error instanceof Error && error.message.startsWith(`workflow ${label}`)) throw error; throw new Error(`workflow ${label}: ${key} ${error instanceof Error ? error.message : String(error)}`); }
}

function stringValues(value: unknown, allowEmpty = false): string[] {
  if (value === undefined && allowEmpty) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new Error("must be a list of non-empty strings");
  return value.map((item) => (item as string).trim());
}

function optionalStringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
