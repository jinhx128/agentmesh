import assert from "node:assert/strict";
import test from "node:test";
import { validateConversationProfile } from "../packages/runtime/src/conversations/profile-validation.js";
import { supportsConversationControlTool } from "../packages/runtime/src/conversations/provider.js";
import { conversationTools } from "../packages/runtime/src/conversations/tools.js";

const catalog = async () => ({ models: ["gpt-5.5", "claude-sonnet-5"], reasoningEfforts: ["none"] });

test("an unreadable model catalog is unavailable rather than an unsupported profile", async () => {
  for (const diagnosticCode of ["PROFILE_UNAVAILABLE", "PROVIDER_AUTH_REQUIRED"]) {
    let prepared = false;
    await assert.rejects(validateConversationProfile({ toolId: "antigravity-cli", model: "gemini-3.8-flash-medium", reasoningEffort: "medium", contextLevel: "lean" },
      async () => ({ models: [], reasoningEfforts: ["none"], diagnostic: "读取失败", diagnosticCode }), async () => { prepared = true; }),
      new RegExp(`^Error: ${diagnosticCode}$`));
    assert.equal(prepared, false);
  }
});

test("conversation creation rejects context levels the isolated adapter cannot guarantee before probing", async () => {
  let catalogued = false;
  await assert.rejects(validateConversationProfile({ toolId: "antigravity-cli", model: "gemini-3.8-flash-medium", reasoningEffort: "medium", contextLevel: "skills" }, async () => { catalogued = true; return catalog(); }, async () => {}), /CONTEXT_LEVEL_UNSUPPORTED/);
  assert.equal(catalogued, false);
});

test("conversation creation rejects providers without a verified session protocol", async () => {
  await assert.rejects(
    validateConversationProfile({ toolId: "cursor-agent", model: "gpt-5.5", reasoningEffort: "none" }, catalog, async () => {}),
    /UNSUPPORTED_PROFILE/,
  );
});

test("conversation creation accepts a catalogued executable provider profile", async () => {
  let prepared = false;
  const profile = { toolId: "claude-code-cli" as const, model: "claude-sonnet-5", reasoningEffort: "none" };
  assert.deepEqual(await validateConversationProfile(profile, catalog, async () => { prepared = true; }), profile);
  assert.equal(prepared, true);
});

test("conversation creation accepts catalogued Codex and OpenCode profiles", async () => {
  for (const toolId of ["codex-cli", "opencode-cli"] as const) {
    let prepared = false;
    const profile = { toolId, model: "gpt-5.5", reasoningEffort: "none" };
    assert.deepEqual(await validateConversationProfile(profile, catalog, async () => { prepared = true; }), profile);
    assert.equal(prepared, true);
  }
});

test("conversation creation rejects uncatalogued models before provider preparation", async () => {
  let prepared = false;
  await assert.rejects(
    validateConversationProfile({ toolId: "claude-code-cli", model: "missing", reasoningEffort: "none" }, catalog, async () => { prepared = true; }),
    /UNSUPPORTED_PROFILE/,
  );
  assert.equal(prepared, false);
});

test("profile validation preserves CLI protocol incompatibility instead of reporting an invalid model", async () => {
  await assert.rejects(validateConversationProfile(
    { toolId: "opencode-cli", model: "gpt-5.5", reasoningEffort: "none" }, catalog,
    async () => { throw new Error("CONTROL_PROVIDER_UNVERIFIED"); },
  ), /^Error: CONTROL_PROVIDER_UNVERIFIED$/);
});

test("profile validation sanitizes unexpected provider failures as unavailable", async () => {
  await assert.rejects(validateConversationProfile(
    { toolId: "opencode-cli", model: "gpt-5.5", reasoningEffort: "none" }, catalog,
    async () => { throw new Error("private config contents"); },
  ), /^Error: PROFILE_UNAVAILABLE$/);
});

test("conversation tool catalog exposes detected providers and marks unsupported protocols", () => {
  assert.equal(supportsConversationControlTool("claude-code-cli"), true);
  assert.equal(supportsConversationControlTool("codex-cli"), true);
  assert.equal(supportsConversationControlTool("opencode-cli"), true);
  assert.equal(supportsConversationControlTool("cursor-agent"), false);
  assert.equal(supportsConversationControlTool("antigravity-cli"), true);
  const tools = conversationTools().tools;
  assert.ok(tools.some(tool => tool.id === "claude-code-cli" && tool.supported));
  assert.ok(tools.some(tool => tool.id === "codex-cli" && tool.supported));
  assert.ok(tools.some(tool => tool.id === "opencode-cli" && tool.supported));
  assert.ok(tools.some(tool => tool.id === "antigravity-cli" && tool.supported));
  assert.ok(!tools.some(tool => tool.id === "cursor-agent"));
});
