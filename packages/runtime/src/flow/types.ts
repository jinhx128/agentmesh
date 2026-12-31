import type { McpResourceSpec } from "../mcp/resource.js";
import type {
  ReviewSessionMode,
  StageFailurePolicy,
  StageType,
} from "@agentmesh/core";
import type {
  ConfigProvenance,
  ContextPolicyConfig,
} from "../config.js";
import type { ResolvedReviewReleasePolicy } from "../review/policy.js";
import type { ResolvedExecutionPolicy } from "./execution-policy.js";

export interface RuntimeTimingInput {
  config_load_ms?: number;
  mcp_connect_ms?: number;
  mcp_cache_hits?: number;
  mcp_cache_misses?: number;
  total_ms?: number;
}

export interface HostScopeInput {
  hostKind?: string;
  nativeConversationId?: string;
  propagatedScopeToken?: string;
}

export interface ResolvedReviewerSessionPolicy {
  requested_mode: ReviewSessionMode;
  effective_mode: "interactive_continuous" | "independent";
  source: "workflow" | "profile" | "cli" | "fallback";
}

export interface FlowRunInput {
  plan: string | null;
  execute: string | null;
  review: string[];
  decide: string | null;
  stageAssignments?: Record<string, string[]>;
  requirements?: Array<"reproduce" | "verify" | "handoff">;
  releaseGate?: boolean;
  task: string;
  runId: string;
  title?: string;
  userGate?: boolean;
  workflow?: string;
  workflowSource?: Record<string, unknown>;
  workflowCompatibility?: WorkflowCompatibilityInput;
  preset?: string;
  presetSource?: Record<string, unknown>;
  workflowFailurePolicy?: FailurePolicyConfig;
  workflowFallback?: FallbackRoutingConfig;
  presetFailurePolicy?: FailurePolicyConfig;
  agentTimeoutSeconds?: Record<string, number>;
  timeoutSeconds?: number;
  configuredAgentIds?: ReadonlySet<string>;
  disabledAgentIds?: ReadonlySet<string>;
  stages?: string[];
  contextFiles?: string[];
  /** User files staged into the run packet and delivered to each stage. */
  attachmentFiles?: string[];
  attachmentIds?: string[];
  diffFile?: string;
  verificationFile?: string;
  scopes?: string[];
  mcpResources?: McpResourceSpec[];
  mcpServers?: Record<string, Record<string, unknown>>;
  contextPolicy?: ContextPolicyConfig;
  reviewReleasePolicy?: ResolvedReviewReleasePolicy;
  reviewerSessionPolicy?: ResolvedReviewerSessionPolicy;
  hostScopeInput?: HostScopeInput;
  /** Internal resolver seam; production callers use the protected default key path. */
  hostScopeOptions?: { hmacKeyPath?: string };
  executionPolicy?: ResolvedExecutionPolicy;
  /** Agents whose configured adapter/profile can enforce read-only fanout lanes. */
  readOnlyCapableAgents?: ReadonlySet<string>;
  configProvenance?: ConfigProvenance;
  runtimeTiming?: RuntimeTimingInput;
  includeSpec?: boolean;
  excludeCorrections?: string[];
}

export interface FailurePolicyConfig {
  stage_types: Partial<Record<StageType, StageFailurePolicy>>;
  nodes: Record<string, StageFailurePolicy>;
}

export interface FallbackConfig {
  agents?: string[];
  max_attempts_per_agent?: number;
  timeout_seconds?: number;
  stage_types: Partial<Record<StageType, FallbackStageTypeConfig>>;
}

export interface FallbackStageTypeConfig {
  agents?: string[];
  inherit_common?: boolean;
  max_attempts_per_agent?: number;
  timeout_seconds?: number;
}

export interface FallbackNodeConfig extends FallbackStageTypeConfig {
  inherit_stage_type?: boolean;
}

export interface FallbackRoutingConfig extends FallbackConfig {
  nodes?: Record<string, FallbackNodeConfig>;
}

export interface WorkflowCompatibilityInput {
  source: string;
  schemaVersion: number;
  workflowRecipeVersion: number;
  compatiblePacketSchemaVersions: number[];
}

export interface DispatchOptions {
  /** Cancels this dispatch and its invocations; never persisted. */
  signal?: AbortSignal;
  /** In-memory admission gate before each provider call, including fallback and synthesis. */
  beforeInvocation?: () => Promise<void>;
  configPath?: string;
  entrypoint?: string;
  timeoutSecs?: number;
}

export interface DispatchResult {
  runDir: string;
  dispatched: string[];
  awaitingCurrent?: string;
}
