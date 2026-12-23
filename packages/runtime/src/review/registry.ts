import {
  CURRENT_SCHEMA_VERSION,
  REVIEWER_EXPECTED_OUTPUT_FORMAT,
  type ReviewerRegistry,
  type ReviewerRegistryEntry,
} from "@agentmesh/core";
import { loadAgentsWithSources, type AgentConfig } from "../adapters.js";

export function buildReviewerRegistry(configPath?: string): ReviewerRegistry {
  const agents = Object.values(loadAgentsWithSources(configPath));
  return {
    schema_version: CURRENT_SCHEMA_VERSION,
    expected_output_format: REVIEWER_EXPECTED_OUTPUT_FORMAT,
    reviewers: agents.map(reviewerEntryFromAgent).sort(compareReviewers),
  };
}

function reviewerEntryFromAgent(agent: AgentConfig): ReviewerRegistryEntry {
  return {
    schema_version: CURRENT_SCHEMA_VERSION,
    id: agent.id,
    label: agent.label,
    adapter_target: agent.adapter,
    expected_output_format: REVIEWER_EXPECTED_OUTPUT_FORMAT,
    availability: { state: "available", reason: "all configured agents can review" },
    capability_profiles: [],
    ...(agent.source_layer ? { source_layer: agent.source_layer } : {}),
    ...(agent.source_path ? { source_path: agent.source_path } : {}),
  };
}


function compareReviewers(left: ReviewerRegistryEntry, right: ReviewerRegistryEntry): number {
  const availabilityOrder = { available: 0, unknown: 1, unavailable: 2 };
  return (
    availabilityOrder[left.availability.state] -
      availabilityOrder[right.availability.state] ||
    left.id.localeCompare(right.id)
  );
}
