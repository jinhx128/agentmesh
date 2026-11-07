import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { WorkspaceView } from "../apps/studio-web/src/features/workspaces/WorkspaceClient.js";
import { inviteCanSubmit } from "../apps/studio-web/src/features/workspaces/InviteMember.js";
import { conversationDraftKey, deliveryExplanation } from "../apps/studio-web/src/features/workspaces/model.js";
import { spawn } from "node:child_process";
import { discoverService } from "../packages/sdk/src/discovery.js";

test("new navigation is workspace first and explains missing provider without the old Room entry", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(WorkspaceView, { workspaces: [], conversations: [], tools: [], onOpen: () => {}, onSelect: () => {}, onCreate: () => {} })));
  assert.match(html, /工作空间/); assert.match(html, /打开目录/); assert.match(html, /运行记录/);
  assert.doesNotMatch(html, /创建协作群|单次/);
  assert.notEqual(conversationDraftKey("workspace-a", "same"), conversationDraftKey("workspace-b", "same"));
  for (const kind of ["connection", "authentication", "permit", "capability", "timeout"]) assert.ok(deliveryExplanation(kind).length > 5);
  assert.match(deliveryExplanation("unknown"), /核对/);
});

test("zero-history invitation can submit after a valid profile is selected", () => {
  const conversation = { id: "c", workspaceId: "w", title: "t", state: "active", revision: 1, primaryParticipantId: "a", primaryRevision: 0, participants: [] } as any;
  const member = { name: "B", responsibility: "review", toolId: "claude-code-cli", model: "claude-sonnet-5", reasoningEffort: "none" };
  assert.equal(inviteCanSubmit(conversation, member, false), true);
  assert.equal(inviteCanSubmit(conversation, member, true), false);
});

test("workspace CLI and SDK share new UUID registration for ordinary directories", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-workspace-cli-"))), workspace = path.join(root, "workspace"), directory = path.join(root, "runtime"); mkdirSync(workspace);
  const cli = (args: string[]) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("dist-node/packages/cli/src/cli.js"), ...args], { cwd: workspace, env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: directory }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", c => out += c); child.stderr.on("data", c => err += c); child.once("error", reject); child.once("close", code => resolve({ code, out, err }));
  });
  try {
    const opened = await cli(["workspaces", "add", workspace, "--label", "普通目录", "--json"]); assert.equal(opened.code, 0, opened.err);
    const sdk = await discoverService({ directory }); const ws = (await sdk.workspaces()).workspaces[0];
    assert.equal(JSON.parse(opened.out).workspace.id, ws.id);
    const listed = await cli(["workspaces", "list", "--json"]); assert.equal(JSON.parse(listed.out).workspaces[0].id, ws.id);
    assert.equal((await cli(["workspaces", "disable", ws.id, "--json"])).code, 0);
    assert.equal((await sdk.workspaces()).workspaces[0].enabled, false);
    assert.equal((await cli(["workspaces", "enable", ws.id, "--json"])).code, 0);
  } finally { await cli(["service", "stop", "--json"]); rmSync(root, { recursive: true, force: true }); }
});

test("direct tool profiles create independent participants without global registration and unsupported selection refuses", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-workspace-ui-"))), workspace = path.join(root, "中文项目"); mkdirSync(workspace);
  const marker = path.join(workspace, "must-not-run"); writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ scripts: { postinstall: `touch ${marker}` } }));
  const api = createConversationApi({ root: path.join(root, "client-v1"), validateProfile: async profile => {
    if (profile.toolId !== "claude-code-cli" || profile.model !== "test-model" || profile.reasoningEffort !== "high") throw new Error("UNSUPPORTED_PROFILE");
    return profile;
  } });
  const service = await runRuntimeService({ directory: path.join(root, "runtime"), handler: api.handle, onStart: api.start, onStop: api.stop });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(workspace);
    const input = { workspaceId: ws.id, title: "Profile", mode: "single" as const, primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", responsibility: "work", profile: { toolId: "claude-code-cli", model: "test-model", reasoningEffort: "high" } }] };
    const a = await client.create(input, "profile-a"), b = await client.create(input, "profile-b");
    const first = await client.show(ws.id, a.conversationId), second = await client.show(ws.id, b.conversationId);
    assert.notEqual(first.participants[0].id, second.participants[0].id);
    assert.equal(first.participants[0].profile?.model, "test-model");
    await assert.rejects(client.create({ ...input, participants: [{ ...input.participants[0], profile: { ...input.participants[0].profile, reasoningEffort: "unsupported" } }] }), /UNSUPPORTED_PROFILE/);
    const { existsSync } = await import("node:fs"); assert.equal(existsSync(marker), false);
    await client.send(ws.id, a.conversationId, "hello", "first-message");
    const history = await client.messages(ws.id, a.conversationId);
    assert.equal(history.messages[0].text, "hello"); assert.equal(history.messages[0].status, "queued");
    const current = api.store.read(ws.id, a.conversationId), message = current.transport!.messages[0];
    for (const code of ["connection", "authentication", "resource", "capability", "timeout"]) {
      message.status = "failed"; message.attempts = [{ id: `attempt-${code}`, epoch: 1, state: "failed", code,
        unspawned: code !== "timeout", startedAt: code === "timeout" ? "2026-11-07T00:00:00Z" : null, endedAt: "2026-11-07T00:00:01Z" }];
      const revision = current.revision++; await api.store.save(current, revision);
      const evidence = await client.messageEvidence(ws.id, a.conversationId, message.id);
      assert.equal(evidence.code, code); assert.ok(evidence.reason.length > 5); assert.equal(evidence.canRetry, code !== "timeout");
    }
    await assert.rejects(client.command(ws.id, a.conversationId, { kind: "retry", messageId: message.id }, "retry-unknown", current.revision), /RETRY_REQUIRES_UNSPAWNED/);
  } finally { await service.close(); rmSync(root, { recursive: true, force: true }); }
});
