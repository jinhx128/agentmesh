import assert from "node:assert/strict";
import test from "node:test";
import { validateConversationProfile } from "../packages/runtime/src/conversations/profile-validation.js";
import { supportsConversationControlTool } from "../packages/runtime/src/conversations/provider.js";
import { conversationTools } from "../packages/runtime/src/conversations/tools.js";

const catalog = async () => ({ models: ["gpt-5.5", "claude-sonnet-5"], reasoningEfforts: ["none"] });

test("conversation creation rejects installed but non-executable provider profiles", async () => {
  await assert.rejects(
    validateConversationProfile({ toolId: "codex-cli", model: "gpt-5.5", reasoningEffort: "none" }, catalog, async () => {}),
    /UNSUPPORTED_PROFILE/,
  );
});

test("conversation creation accepts a catalogued executable provider profile", async () => {
  let prepared = false;
  const profile = { toolId: "claude-code-cli" as const, model: "claude-sonnet-5", reasoningEffort: "none" };
  assert.deepEqual(await validateConversationProfile(profile, catalog, async () => { prepared = true; }), profile);
  assert.equal(prepared, true);
});

test("conversation creation rejects uncatalogued models before provider preparation", async () => {
  let prepared = false;
  await assert.rejects(
    validateConversationProfile({ toolId: "claude-code-cli", model: "missing", reasoningEffort: "none" }, catalog, async () => { prepared = true; }),
    /UNSUPPORTED_PROFILE/,
  );
  assert.equal(prepared, false);
});

test("conversation tool catalog exposes detected providers and marks unsupported protocols", () => {
  assert.equal(supportsConversationControlTool("claude-code-cli"), true);
  assert.equal(supportsConversationControlTool("codex-cli"), false);
  const tools = conversationTools().tools;
  assert.ok(tools.some(tool => tool.id === "claude-code-cli" && tool.supported));
  assert.ok(tools.filter(tool => tool.id !== "claude-code-cli").every(tool => !tool.supported));
});
