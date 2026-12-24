import { createLegacyConversation } from './helpers/legacy-conversation.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import {createConversationApi} from '../packages/runtime/src/conversations/api.js';
import {NativeConversationRunner} from '../packages/runtime/src/conversations/native-runner.js';
import {freezeConversationTurn} from '../packages/runtime/src/conversations/lifecycle.js';
import {conversationContext} from '../packages/runtime/src/conversations/context.js';
import {runRuntimeService} from '../packages/runtime/src/service/server.js';
import {ConversationClient} from '../packages/sdk/src/client.js';
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
// Fake CLIs record their calls in fixture directories under the system temporary directory.
allowFixtureWrites(os.tmpdir());

test("a member session's route covers the tool, model and service route only, by hashed parts", async () => {
  const { routeIdentity, routeSnapshot } = await import("../packages/runtime/src/conversations/route-identity.js");
  const { mkdtempSync, rmSync, writeFileSync, renameSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"); const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "am-route-"));
  try {
    const config = path.join(dir, "config.toml");
    const write = (text: string) => { writeFileSync(config + ".new", text); renameSync(config + ".new", config); };
    write('model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://a.example/v1"\nenv_key = "CORP_KEY"\n[projects."/x"]\ntrust_level = "trusted"\n');
    const env = { OPENAI_BASE_URL: "https://o.example", CORP_KEY: "k1", PATH: "/bin", SSH_AUTH_SOCK: "/tmp/a", CLAUDE_PID: "1" };
    const codex = (overrides: Record<string, string | undefined> = {}, model = "m") => routeIdentity({ toolId: "codex-cli", model, env: { ...env, ...overrides }, files: [config] });
    const base = codex();
    assert.deepEqual(Object.keys(base.parts), ["env:CORP_KEY", "env:OPENAI_BASE_URL", `file:${config}`, "model", "tool"]);
    assert.ok(Object.values(base.parts).every(value => /^[0-9a-f]{16}$/.test(value)) && !JSON.stringify(base).includes("k1"), "only hashes");
    assert.equal(codex({ PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/b", CLAUDE_PID: "2", UNRELATED: "x" }).hash, base.hash, "unrelated environment does not route");
    assert.notEqual(codex({ CORP_KEY: "k2" }).hash, base.hash, "the key named by env_key routes");
    assert.notEqual(codex({}, "other").hash, base.hash);
    const routeWithArgs = (args: string[]) => routeIdentity({ toolId: "codex-cli", model: "m", env, files: [config], args });
    assert.notEqual(routeWithArgs(["-c", "model_provider=other"]).hash, routeWithArgs(["-c", "model_provider=corp"]).hash);
    assert.equal(routeWithArgs(["-c", "model_provider=corp"]).hash, routeWithArgs(["-c", "model_provider=corp"]).hash);
    // A CLI rewriting its own trust entries, or an editor saving with a new inode, keeps the route.
    write('model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://a.example/v1"\nenv_key = "CORP_KEY"\n[projects."/y"]\ntrust_level = "trusted"\n');
    assert.equal(codex().hash, base.hash);
    write('model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://b.example/v1"\nenv_key = "CORP_KEY"\n');
    assert.notEqual(codex().hash, base.hash, "a different endpoint is another route");
    // A missing file routes like one without routing settings.
    const missing = path.join(dir, "absent.json"), present = path.join(dir, "present.json");
    writeFileSync(present, JSON.stringify({ theme: "dark" }));
    assert.equal(routeIdentity({ toolId: "claude-code-cli", model: "m", env: {}, files: [missing] }).parts[`file:${missing}`],
      routeIdentity({ toolId: "claude-code-cli", model: "m", env: {}, files: [present] }).parts[`file:${present}`]);
    // OpenCode reads provider keys from the environment and its JSONC config.
    const jsonc = path.join(dir, "opencode.jsonc");
    writeFileSync(jsonc, '{\n  // comment\n  "provider": { "x": { "options": { "apiKey": "{env:X_SECRET}" } } },\n}\n');
    const open = routeIdentity({ toolId: "opencode-cli", model: "x/m", env: { X_SECRET: "s", DEEPSEEK_API_KEY: "d", HOME: "/h" }, files: [jsonc] });
    assert.deepEqual(Object.keys(open.parts).filter(key => key.startsWith("env:")), ["env:DEEPSEEK_API_KEY", "env:X_SECRET"]);
    const { conversationRouteFiles } = await import("../packages/runtime/src/conversations/provider.js");
    assert.deepEqual(conversationRouteFiles("claude-code-cli", { CLAUDE_CONFIG_DIR: "/custom/claude" }), ["/custom/claude/settings.json"]);
    assert.deepEqual(routeSnapshot({ toolId: "claude-code-cli", model: "m", env: {}, files: [missing] }).launchSettings, {}, "a missing Claude settings file is still an explicit snapshot");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("route details name a changed key, ignore key order, and refuse an unreadable settings file", async () => {
  const { routeIdentity, routeSnapshot, RouteConfigUnreadableError } = await import("../packages/runtime/src/conversations/route-identity.js");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"); const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "am-route-detail-"));
  try {
    const file = path.join(dir, "settings.json"), read = () => routeIdentity({ toolId: "claude-code-cli", model: "m", env: {}, files: [file] });
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "secret-1", ANTHROPIC_BASE_URL: "https://a.example" } }));
    const before = read();
    assert.equal(JSON.stringify(before).includes("secret-1"), false, "details never carry values");
    assert.ok(before.details[`file:${file}#env.ANTHROPIC_AUTH_TOKEN`] && before.details[`file:${file}#env.ANTHROPIC_BASE_URL`]);
    // Swapping key order changes the file-level part but no routing key.
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://a.example", ANTHROPIC_AUTH_TOKEN: "secret-1" } }));
    const reordered = read();
    assert.notEqual(reordered.hash, before.hash);
    assert.deepEqual(reordered.details, before.details);
    // A rotated credential changes exactly its own key.
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://a.example", ANTHROPIC_AUTH_TOKEN: "secret-2" } }));
    const rotated = read();
    assert.notEqual(rotated.details[`file:${file}#env.ANTHROPIC_AUTH_TOKEN`], before.details[`file:${file}#env.ANTHROPIC_AUTH_TOKEN`]);
    assert.equal(rotated.details[`file:${file}#env.ANTHROPIC_BASE_URL`], before.details[`file:${file}#env.ANTHROPIC_BASE_URL`]);
    // The launch inherits the same snapshot the identity was computed from.
    const snapshot = routeSnapshot({ toolId: "claude-code-cli", model: "m", env: {}, files: [file] });
    assert.deepEqual(snapshot.launchSettings, { env: { ANTHROPIC_BASE_URL: "https://a.example", ANTHROPIC_AUTH_TOKEN: "secret-2" } });
    // A half-written file is a typed, retryable failure, never a new route.
    writeFileSync(file, "{\"env\":");
    assert.throws(read, error => error instanceof RouteConfigUnreadableError && error.code === "PROVIDER_ROUTE_CONFIG_UNREADABLE");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("host agent session variables never reach a member CLI", async () => {
  const { buildAgentProcessEnv } = await import("../packages/runtime/src/process-env.js");
  const env = buildAgentProcessEnv(undefined, { platform: "linux", baseEnv: { PATH: "/bin", CLAUDECODE: "1", CLAUDE_PID: "9", BAGGAGE: "b", CLAUDE_CODE_SESSION_ID: "s",
    CLAUDE_CODE_MESSAGING_TOKEN: "t", CLAUDE_AGENT_SDK_VERSION: "1", XPC_SERVICE_NAME: "application.x.1.2", CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "https://a" } });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "PATH"]);
});
