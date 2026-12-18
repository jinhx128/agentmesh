import assert from "node:assert/strict";
import test from "node:test";
import { BUILTIN_WORKFLOW_DEFINITIONS } from "@agentmesh/core";
import type { StudioCatalogWorkflow } from "../apps/studio-web/src/api/catalog.js";
import { parseTomlDocument } from "../packages/runtime/src/toml.js";
import { buildWorkflowTomlFromManualFields, workflowToManualFields } from "../apps/studio-web/src/features/catalog/manual-fields.js";

test("Studio manual workflow round-trip preserves real definitions, requirements and assignments", () => {
  for (const definition of BUILTIN_WORKFLOW_DEFINITIONS) {
    const catalog: StudioCatalogWorkflow = { workflowId: definition.workflowId, name: definition.name, source: "builtin", stages: [...definition.stages], description: definition.description, whenToUse: [...definition.whenToUse], packetArtifacts: [...definition.packetArtifacts], qualityGates: [...definition.qualityGates], requirements: [...definition.requirements], supportedRequirements: [...definition.supportedRequirements], enforcedRequirements: [...definition.enforcedRequirements], releaseGate: definition.releaseGate, reviewSessionMode: definition.reviewSessionMode, assignments: definition.workflowId === "w-f43236a0" ? { review_2: ["opus", "deepseek"] } : {} };
    const parsed = parseTomlDocument(buildWorkflowTomlFromManualFields(workflowToManualFields(catalog)), definition.workflowId, "round trip");
    assert.deepEqual(parsed.stages, definition.stages);
    assert.deepEqual(parsed.supported_requirements, definition.supportedRequirements);
    assert.equal(parsed.release_gate, definition.releaseGate);
    assert.equal(parsed.review_session_mode, definition.reviewSessionMode);
    assert.equal(parsed.copy_of, definition.workflowId);
    if (definition.workflowId === "w-f43236a0") assert.deepEqual({ ...(parsed.assignments as Record<string, unknown>) }, { review_2: ["opus", "deepseek"] });
  }
});
