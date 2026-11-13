import assert from "node:assert/strict";
import test from "node:test";
import * as tools from "../packages/runtime/src/conversations/tools.js";
import { validateConversationProfile } from "../packages/runtime/src/conversations/profile-validation.js";
import { memberReasoningEfforts } from "../apps/studio-web/src/features/workspaces/model.js";

function discover(toolId: string, models: string[], output: unknown, status = 0) {
  const read = (tools as any).conversationReasoningEfforts;
  assert.equal(typeof read, "function");
  return read(toolId, "/fixture/tool", models, (args: string[]) => ({ status, stdout: args[0] === "--version" ? "opencode v2.2.6" : typeof output === "string" ? output : JSON.stringify(output) })).modelReasoningEfforts;
}

test("failed OpenCode reasoning metadata is distinguished from a model without variants", () => {
  const read = tools.conversationReasoningEfforts as any;
  const failed = read("opencode-cli", "/fixture/tool", ["p/a"], (args: string[]) => ({ status: args[0] === "--version" ? 0 : 1, stdout: args[0] === "--version" ? "opencode v2.2.6" : "" }));
  assert.match(failed.diagnostic ?? "", /强度.*读取失败.*刷新/);
});

test("Codex reasoning comes from each visible model instead of a fixed tool-wide list", () => {
  const value = discover("codex-cli", ["new", "old", "custom"], { models: [
    { slug: "new", supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }, { effort: "low" }] },
    { slug: "old", supported_reasoning_levels: [{ effort: "high" }] },
    { slug: "custom", visibility: "hide", supported_reasoning_levels: [{ effort: "max" }] },
  ] });
  assert.deepEqual(value, { new: ["none", "low", "ultra"], old: ["none", "high"], custom: ["none"] });
});

test("OpenCode 2 reads enabled provider/model variants and preserves native xhigh", () => {
  const value = discover("opencode-cli", ["p/a", "q/a", "p/b"], { data: [
    { providerID: "p", id: "a", enabled: true, variants: [{ id: "xhigh" }, { id: "max" }, { id: "custom-budget" }, { id: "bad#id" }] },
    { providerID: "q", id: "a", enabled: true, variants: [{ id: "low" }] },
    { providerID: "p", id: "b", enabled: false, variants: [{ id: "high" }] },
  ] });
  assert.deepEqual(value, { "p/a": ["none", "xhigh", "max", "custom-budget"], "q/a": ["none", "low"], "p/b": ["none"] });
});

test("reasoning discovery falls back to tool default on failed or malformed catalogs", () => {
  for (const tool of ["codex-cli", "opencode-cli"]) {
    assert.deepEqual(discover(tool, ["a"], "invalid"), { a: ["none"] });
    assert.deepEqual(discover(tool, ["a"], {}, 1), { a: ["none"] });
  }
  assert.deepEqual(discover("claude-code-cli", ["a"], "--effort <level> Reasoning (low, medium, high, xhigh, max)"), { a: ["none", "low", "medium", "high", "xhigh", "max"] });
});

test("profile validation rejects another model's effort before provider preparation", async () => {
  let prepared = false;
  const catalog = async () => ({ models: ["a", "b"], reasoningEfforts: ["none", "high", "ultra"], modelReasoningEfforts: { a: ["none", "high"], b: ["none", "ultra"] } });
  await assert.rejects(validateConversationProfile({ toolId: "codex-cli", model: "a", reasoningEffort: "ultra" }, catalog, async () => { prepared = true; }), /UNSUPPORTED_PROFILE/);
  assert.equal(prepared, false);
  const profile = { toolId: "codex-cli", model: "b", reasoningEffort: "ultra" };
  assert.deepEqual(await validateConversationProfile(profile, catalog, async () => {}), profile);
});

test("member selector uses the selected model and keeps old tool-wide catalogs compatible", () => {
  const catalog = { toolId: "codex-cli", models: ["a", "b"], reasoningEfforts: ["none", "high", "ultra"], modelReasoningEfforts: { a: ["none", "high"], b: ["none", "ultra"] } };
  assert.deepEqual(memberReasoningEfforts(catalog, "a"), ["none", "high"]);
  assert.deepEqual(memberReasoningEfforts(catalog, "b"), ["none", "ultra"]);
  assert.deepEqual(memberReasoningEfforts(catalog, "unknown"), ["none"]);
  assert.deepEqual(memberReasoningEfforts(catalog, ""), ["none"]);
  assert.deepEqual(memberReasoningEfforts(undefined, "a"), ["none"]);
  assert.deepEqual(memberReasoningEfforts({ toolId: "legacy", models: ["a"], reasoningEfforts: ["none", "low"] }, "a"), ["none", "low"]);
});
