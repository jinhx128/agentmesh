import assert from "node:assert/strict";
import test from "node:test";
import { listRuntimeAdapters, lookupRuntimeAdapter } from "../packages/runtime/src/adapters/registry.js";
import { detectSupportedProviderClis } from "../packages/runtime/src/adapters/provider-cli-diagnostics.js";
import { modelDiscoveryHook } from "../packages/runtime/src/adapters/models.js";
import { expectedSkillFilesForTarget } from "../packages/skills/src/verify.js";

test("Cursor is removed from advertised adapters and CLI discovery", () => {
  assert.equal(listRuntimeAdapters().some(adapter => adapter.id === "cursor-agent"), false);
  assert.throws(() => lookupRuntimeAdapter("cursor"), /unknown adapter/);
  assert.throws(() => lookupRuntimeAdapter("cursor-agent"), /unknown adapter/);
  assert.equal(modelDiscoveryHook("cursor").status, "unsupported");
  const tools = detectSupportedProviderClis({ enabled: false }).tools;
  assert.equal(tools.some(tool => String(tool.tool) === "cursor"), false);
  assert.throws(() => expectedSkillFilesForTarget("cursor" as never), /unsupported skill/);
});
