import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nativeLaunch, nativeNetworkPlan, nativeWebAllowed, type NativeLaunchInput } from "../packages/runtime/src/conversations/native/launch.js";
import { withContextWindow } from "../packages/runtime/src/conversations/native/usage.js";
import { claudeOutcome, nativeOutcome } from "../packages/runtime/src/conversations/native/events.js";
import { acquireWorkspaceWrite, activeWorkspaceWriters, workspaceHolders } from "../packages/runtime/src/conversations/native/workspace-lock.js";
import { withWriteBoundary, writeBoundaryAvailable } from "../packages/runtime/src/conversations/native/boundary.js";
import { effectiveCommandNetwork, stepCommandNetwork } from "../packages/runtime/src/conversations/permission-settings.js";

/** A private home, workspace and member state directory; the user's real home is never read. */
function fixture(body: (f: { root: string; home: string; cwd: string; state: string; input: (over: Partial<NativeLaunchInput>) => NativeLaunchInput }) => void) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-native-tools-"))), oldHome = process.env.HOME;
  const home = path.join(root, "home"), cwd = path.join(root, "workspace"), state = path.join(root, "state");
  for (const dir of [home, cwd, state, path.join(home, ".codex"), path.join(home, ".claude")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(home, ".codex", "config.toml"), "[mcp_servers.docs]\ncommand = \"docs\"\n");
  writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" }, hooks: { Stop: [] } }));
  process.env.HOME = home;
  const input = (over: Partial<NativeLaunchInput>): NativeLaunchInput => ({ toolId: "codex-cli", command: "/usr/bin/true", model: "m", effort: "high", cwd, session: { mode: "fresh", sessionId: "s-1" },
    state, level: "workspace-write", network: true, userExtensions: false, baseEnv: { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: path.join(home, ".codex") }, prompt: "hello", ...over });
  try { body({ root, home, cwd, state, input }); } finally { process.env.HOME = oldHome; rmSync(root, { recursive: true, force: true }); }
}

/** What the worker is told: its start line. */
const start = (launch: { stdin: string }) => JSON.parse(launch.stdin.trim());

test("command network follows the team level, member overrides and what each tool can enforce", () => {
  assert.deepEqual(nativeNetworkPlan("codex-cli", "full-access", false), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("codex-cli", "workspace-write", false), { network: false, runnable: true });
  assert.deepEqual(nativeNetworkPlan("codex-cli", "read-only", true), { network: false, runnable: true });
  assert.deepEqual(nativeNetworkPlan("claude-code-cli", "workspace-write", false), { network: false, runnable: true });
  assert.deepEqual(nativeNetworkPlan("opencode-cli", "workspace-write", false), { network: true, runnable: false });
  assert.deepEqual(nativeNetworkPlan("antigravity-cli", "read-only", false), { network: true, runnable: false });
  assert.deepEqual(nativeNetworkPlan("opencode-cli", "workspace-write", true), { network: true, runnable: true });
  // Without an explicit choice every level asks for the network; only Codex's read-only sandbox keeps commands offline.
  assert.deepEqual(nativeNetworkPlan("codex-cli", "workspace-write", undefined), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("claude-code-cli", "read-only", undefined), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("opencode-cli", "read-only", undefined), { network: true, runnable: true });
  assert.deepEqual(nativeNetworkPlan("codex-cli", "read-only", undefined), { network: false, runnable: true });
  const value: any = { participants: [{ id: "a", enabled: true }, { id: "b", enabled: true, commandNetwork: false }] };
  // Network is no longer a session choice: stored values are ignored and every member asks for it.
  assert.equal(effectiveCommandNetwork(value, "a", "workspace-write"), true);
  assert.equal(effectiveCommandNetwork(value, "a", "full-access"), true);
  assert.equal(effectiveCommandNetwork(value, "b", "workspace-write"), true);
  assert.equal(effectiveCommandNetwork({ ...value, commandNetwork: false }, "a", "workspace-write"), true);
  assert.equal(effectiveCommandNetwork({ ...value, commandNetwork: false }, "b", "full-access"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "full-access" }, "a", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "workspace-write" }, "a", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "workspace-write" }, "b", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "read-only" }, "a", "read-only"), true);
  assert.equal(stepCommandNetwork({ ...value, permissionMode: "full-access" }, "b", "full-access"), true);
  // Looking things up on the web follows what the person allowed, not whether the tool can keep commands offline.
  assert.equal(nativeWebAllowed("read-only", true), true); assert.equal(nativeWebAllowed("read-only", undefined), false);
  assert.equal(nativeWebAllowed("workspace-write", undefined), true); assert.equal(nativeWebAllowed("workspace-write", false), false);
  assert.equal(nativeWebAllowed("full-access", false), true);
});

test("Codex runs its own sandbox per level, keeps temporary files private and turns extensions and MCP off", () => fixture(({ cwd, state, input }) => {
  const write = nativeLaunch(input({ network: false }));
  const spec = start(write).spec;
  assert.equal(spec.sandbox, "workspace-write"); assert.equal(spec.approvalPolicy, "never");
  assert.ok(spec.config.includes("sandbox_workspace_write.network_access=false") && spec.config.includes("sandbox_workspace_write.exclude_slash_tmp=true"));
  assert.ok(spec.config.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify([realpathSync(state)])}`));
  assert.ok(spec.config.includes("mcp_servers.docs.enabled=false") && spec.config.includes("skills.include_instructions=false"));
  assert.ok(spec.config.includes('web_search="disabled"'), "offline: no web search");
  assert.ok(start(nativeLaunch(input({ level: "read-only", network: false, web: true }))).spec.config.includes('web_search="live"'),
    "read-only Codex keeps its commands offline but may still search the web when the member is allowed online");
  assert.equal(write.env.TMPDIR, path.join(state, "tmp") + "/");
  assert.equal(write.env.CODEX_HOME, path.join(state, "codex-home"));
  assert.equal(write.network, false); assert.equal(write.bounded, false);
  assert.equal(start(write).cwd, cwd); assert.equal(start(write).prompt, "hello");
  assert.equal(start(nativeLaunch(input({ level: "read-only" }))).spec.sandbox, "read-only");
  const full = start(nativeLaunch(input({ level: "full-access", network: false, userExtensions: true })));
  assert.equal(full.spec.sandbox, "danger-full-access"); assert.equal(full.spec.config.includes("skills.include_instructions=false"), false);
  // Asking first: Codex asks before every change, and a command the person approves still cannot leave the workspace.
  if (writeBoundaryAvailable()) {
    const confirm = nativeLaunch(input({ confirm: true }));
    assert.equal(start(confirm).spec.approvalPolicy, "untrusted"); assert.equal(start(confirm).confirm, true);
    assert.equal(confirm.bounded, true); assert.equal(confirm.command, "/usr/bin/sandbox-exec");
  }
  assert.equal(start(nativeLaunch(input({ level: "read-only", confirm: true }))).confirm, false, "read-only members never ask");
}));

test("Claude keeps only the model route from user settings and uses its Bash sandbox only for offline commands", () => fixture(({ state, input }) => {
  const offline = nativeLaunch(input({ toolId: "claude-code-cli", network: false }));
  const spec = start(offline).spec;
  assert.equal(spec.permissionMode, "acceptEdits"); assert.deepEqual(spec.allowedTools, ["Bash"]); assert.deepEqual(spec.disallowedTools, ["Task", "Agent", "WebSearch", "WebFetch"]);
  // Online, web search and page fetching are the member's own tools; offline they are off, like its commands.
  const onlineSpec = start(nativeLaunch(input({ toolId: "claude-code-cli", level: "read-only", network: true }))).spec;
  assert.deepEqual(onlineSpec.allowedTools, ["WebSearch", "WebFetch"]); assert.deepEqual(onlineSpec.disallowedTools, ["Task", "Agent"]);
  // Online, the domain lookup Claude runs against api.anthropic.com before each fetch is skipped; offline it never fetches.
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).skipWebFetchPreflight, true);
  nativeLaunch(input({ toolId: "claude-code-cli", network: false }));
  assert.deepEqual(spec.extraArgs, { "disable-slash-commands": null });
  const settings = JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8"));
  assert.deepEqual(settings.env, { ANTHROPIC_BASE_URL: "https://example.invalid" });
  assert.equal(settings.skipWebFetchPreflight, undefined, "offline: no page fetching to configure");
  assert.equal(settings.hooks, undefined);
  assert.equal(settings.sandbox.enabled, true); assert.equal(settings.sandbox.autoAllowBashIfSandboxed, true);
  assert.deepEqual(settings.sandbox.network.allowedDomains, []);
  assert.equal(offline.env.CLAUDE_CONFIG_DIR, path.join(state, "claude"));
  assert.equal(offline.env.CLAUDE_CODE_TMPDIR, path.join(state, "tmp"));
  assert.equal(offline.bounded, false);
  if (writeBoundaryAvailable()) {
    const online = nativeLaunch(input({ toolId: "claude-code-cli", network: true }));
    assert.equal(online.bounded, true);
    assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).sandbox, undefined);
  }
  // Read-only offline also needs Claude's sandbox (the outer boundary cannot block network), which then denies workspace writes.
  const readOnlyOffline = nativeLaunch(input({ toolId: "claude-code-cli", level: "read-only", network: false }));
  assert.equal(start(readOnlyOffline).spec.permissionMode, "plan");
  assert.deepEqual(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).sandbox.filesystem, { denyWrite: [input({}).cwd] });
  const full = nativeLaunch(input({ toolId: "claude-code-cli", level: "full-access" }));
  assert.equal(full.bounded, false); assert.equal(start(full).spec.permissionMode, "bypassPermissions");
  // Asking first: Claude's default mode routes every edit and command to the person; sandboxed Bash is not auto-allowed.
  const confirm = nativeLaunch(input({ toolId: "claude-code-cli", network: false, confirm: true }));
  assert.equal(start(confirm).spec.permissionMode, "default"); assert.deepEqual(start(confirm).spec.allowedTools, []);
  assert.equal(JSON.parse(readFileSync(path.join(state, "claude-settings.json"), "utf8")).sandbox.autoAllowBashIfSandboxed, false);
  assert.equal(start(nativeLaunch(input({ toolId: "claude-code-cli", session: { mode: "resume", sessionId: "c-1" } }))).session.mode, "resume");
}));

test("OpenCode runs its own acp inside the write boundary with its working directory and per-level permissions", { skip: !writeBoundaryAvailable() }, () => fixture(({ home, cwd, input }) => {
  mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ providers: {
    "zz-tokenhub": { models: { "deepseek-flash": { limit: { context: 1048576 } }, "glm-5.3-flash": { limit: { context: 1000000 } } } } } }));
  // 1.x configs keep providers under `provider`; both shapes supply the window its ACP usage omits.
  writeFileSync(path.join(home, ".config", "opencode", "opencode.jsonc"), "{\n  // trailing commas are accepted\n  \"provider\": { \"legacy\": { \"models\": { \"m\": { \"limit\": { \"context\": 65536, }, }, }, }, },\n}\n");
  const launch = nativeLaunch(input({ toolId: "opencode-cli", level: "read-only", model: "provider/model" }));
  assert.equal(launch.command, "/usr/bin/sandbox-exec"); assert.equal(launch.bounded, true);
  assert.deepEqual(start(launch).spec.args, ["acp"]); assert.equal(start(launch).spec.agent, "agentmesh");
  assert.deepEqual(start(launch).spec.contextWindows, { "zz-tokenhub/deepseek-flash": 1048576, "zz-tokenhub/glm-5.3-flash": 1000000, "legacy/m": 65536 });
  assert.equal(launch.env.PWD, cwd);
  const content = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.websearch, "random", "web search uses OpenCode's own 'allow' answer instead of asking again");
  assert.ok(content.agents.agentmesh.permissions.some((rule: any) => rule.action === "edit" && rule.effect === "deny"));
  assert.ok(content.policies.some((rule: any) => rule.action === "mcp.use" && rule.effect === "deny"));
  assert.equal(launch.network, true);
  assert.equal(content.policies.some((rule: any) => rule.action === "websearch.use"), false, "online: OpenCode keeps its own web search");
  const full = nativeLaunch(input({ toolId: "opencode-cli", level: "full-access" }));
  assert.equal(full.bounded, false);
  assert.equal(JSON.parse(full.env.OPENCODE_CONFIG_CONTENT).agents.agentmesh.permissions.some((rule: any) => rule.action === "edit"), false);
  const confirm = JSON.parse(nativeLaunch(input({ toolId: "opencode-cli", confirm: true })).env.OPENCODE_CONFIG_CONTENT).agents.agentmesh.permissions;
  assert.deepEqual(confirm.filter((rule: any) => rule.effect === "ask").map((rule: any) => rule.action), ["edit", "shell"]);
}));

test("the write boundary blocks writes outside the allowed directories but not reads or commands", { skip: !writeBoundaryAvailable() }, () => fixture(({ root, cwd }) => {
  writeFileSync(path.join(root, "readable.txt"), "ok");
  const run = (script: string) => { const launch = withWriteBoundary({ command: "/bin/sh", args: ["-c", script] }, [cwd]); return spawnSync(launch.command, launch.args, { encoding: "utf8" }); };
  assert.equal(run(`echo inside > ${JSON.stringify(path.join(cwd, "a.txt"))}`).status, 0);
  assert.equal(existsSync(path.join(cwd, "a.txt")), true);
  assert.notEqual(run(`echo outside > ${JSON.stringify(path.join(root, "b.txt"))}`).status, 0);
  assert.equal(existsSync(path.join(root, "b.txt")), false);
  assert.equal(run(`cat ${JSON.stringify(path.join(root, "readable.txt"))}`).stdout, "ok");
}));

test("worker results and Claude's stream become a reply, its native session and the tools it used", () => {
  const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
  const claude = claudeOutcome(lines({ type: "system", subtype: "init", session_id: "c-1" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "a.txt" }] } },
    { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "c-1" }));
  assert.deepEqual([claude.sessionId, claude.text, claude.tools[0].kind, claude.tools[0].status], ["c-1", "ok", "command", "succeeded"]);
  const done = nativeOutcome("codex-cli", lines({ event: "agentmesh.session", sessionId: "t-1" }, { event: "agentmesh.outcome", sessionId: "t-1", text: "hi", tools: [{ kind: "edit", title: "x", status: "denied" }] }));
  assert.deepEqual([done.sessionId, done.text, done.tools[0].status, done.failure], ["t-1", "hi", "denied", undefined]);
  const cancelled = nativeOutcome("antigravity-cli", lines({ event: "agentmesh.session", sessionId: "g-2" }));
  assert.deepEqual([cancelled.sessionId, !!cancelled.failure], ["g-2", true], "a cancelled call still names the session it opened");
  assert.equal(nativeOutcome("opencode-cli", lines({ event: "agentmesh.outcome", text: "", tools: [], failure: "SESSION_NOT_FOUND" })).failure, "SESSION_NOT_FOUND");
});

test("OpenCode's configured model limit supplies the context window its ACP usage omits", () => {
  const windows = { "zz-tokenhub/deepseek-flash": 1048576 };
  assert.deepEqual(withContextWindow({ inputTokens: 34600 }, "zz-tokenhub/deepseek-flash", windows), { inputTokens: 34600, contextWindow: 1048576 });
  assert.deepEqual(withContextWindow({ inputTokens: 1, contextWindow: 8192 }, "zz-tokenhub/deepseek-flash", windows), { inputTokens: 1, contextWindow: 8192 }, "a window the tool reports wins");
  assert.deepEqual(withContextWindow({ inputTokens: 1 }, "zz-tokenhub/unknown", windows), { inputTokens: 1 });
  assert.deepEqual(withContextWindow({ inputTokens: 1 }, "zz-tokenhub/deepseek-flash", undefined), { inputTokens: 1 });
});

test("writers to one workspace take turns and are told who holds it; other workspaces never wait", async () => {
  const holder: { label: string; waitingForPerson?: boolean } = { label: "Claude（确认提醒测试）" };
  const first = await acquireWorkspaceWrite("/w1", undefined, holder);
  // Full access no longer waits for writers in unrelated workspaces.
  const other = await acquireWorkspaceWrite("/w2", undefined, { label: "Codex（另一个会话）" });
  holder.waitingForPerson = true;
  let told: string[] = [], second = false;
  const waiting = acquireWorkspaceWrite("/w1", undefined, { label: "gpt" }, holders => { told = holders.map(h => h.label + (h.waitingForPerson ? "·等确认" : "")); })
    .then(release => { second = true; return release; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(second, false); assert.deepEqual(told, ["Claude（确认提醒测试）·等确认"]);
  assert.deepEqual(workspaceHolders("/w1").map(h => h.label), ["Claude（确认提醒测试）"]);
  first(); const release = await waiting; assert.equal(second, true);
  const controller = new AbortController(), blocked = acquireWorkspaceWrite("/w1", controller.signal);
  controller.abort(); await assert.rejects(blocked);
  release(); other();
  assert.equal(activeWorkspaceWriters(), 0);
});

test("the coordinator is told who can look things up online and to let them search from their own angle", async () => {
  const { conversationPrompt } = await import("../packages/runtime/src/conversations/prompt.js");
  const { conversationContext } = await import("../packages/runtime/src/conversations/context.js");
  const at = new Date().toISOString();
  const root: any = { id: "root", sequence: 1, createdAt: at, text: "原神恰斯卡强度如何？", addressedParticipantIds: ["g", "c", "o"], status: "running",
    routing: { mode: "coordinated", version: 2, coordinatorParticipantId: "g", coordinatorSource: "primary" } };
  const value: any = { id: "conv", workspaceId: "w", title: "t", state: "active", permissionMode: "read-only", revision: 1,
    participants: [{ id: "g", name: "gpt", enabled: true, toolId: "codex-cli" }, { id: "c", name: "claude", enabled: true, toolId: "claude-code-cli", commandNetwork: true },
      { id: "o", name: "glm", enabled: true, toolId: "opencode-cli", commandNetwork: false }],
    transport: { queue: { frozen: false }, messages: [root], events: [] }, historyGrants: [],
    executions: [{ id: "x", rootMessageId: "root", ownerParticipantId: "g", revision: 1, state: "active", budget: { calls: 1, maxCalls: 8, elapsedMs: 0, maxDurationMs: 1800000 }, delegations: [], resultMessageId: null, closingMessageId: null }] };
  const turn: any = { id: "t", messageId: "root", participantId: "g", executionId: "x", permissionMode: "read-only", profile: { toolId: "codex-cli" } };
  let text: string;
  try { text = conversationPrompt(value, turn, conversationContext(value, "g", 128 * 1024, "root")); } catch (error) { return assert.fail(String(error)); }
  assert.match(text, /let each member who can reach the network look it up themselves/);
  assert.doesNotMatch(text, /Share relevant excerpts with selected contributors for analysis/);
  assert.match(text, /"id":"c"[^}]*"network":true/, "claude can reach the network");
  assert.match(text, /"id":"o"[^}]*"network":true/, "every tool asks for the network now");
});
