import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import { createStudioApiClient } from "../apps/studio-web/src/api/client.js";
import { getToolCatalog } from "../apps/studio-web/src/features/workspaces/tool-catalog.js";
import { MemberEditor } from "../apps/studio-web/src/features/workspaces/NewConversation.js";

const route = "/api/v1/agents/tools";
const tools = ["codex-cli", "claude-code-cli", "opencode-cli", "antigravity-cli"].map(id => ({ id, name: id, found: true, supported: true, version: "fixture" }));
const models = (toolId: string, version = 1) => ({ toolId, models: [`${toolId}-${version}`], reasoningEfforts: ["none", "high"], modelReasoningEfforts: { [`${toolId}-${version}`]: ["none", "high"] } });

test("startup discovers every tool and model-specific effort once across concurrent and later consumers", async () => {
  const requests: string[] = [];
  const client = createStudioApiClient({ fetch: async input => { requests.push(input); return Response.json(input === route ? { tools } : models(input.split("/").pop()!)); } });
  const store = getToolCatalog(client);
  assert.equal(store, getToolCatalog(client));
  await Promise.all([store.load(), store.load(), store.load()]);
  await store.load();
  assert.deepEqual(requests, [route, ...tools.map(tool => `${route}/${tool.id}`)]);
  assert.deepEqual(store.getSnapshot().tools, tools);
  for (const tool of tools) assert.deepEqual(store.getSnapshot().models[tool.id], models(tool.id));
  assert.equal(store.getSnapshot().loading, false);
});

test("catalog refresh keeps options visible and merges simultaneous refresh requests", async () => {
  let version = 1, release!: () => void, count = 0;
  const client = createStudioApiClient({ fetch: async input => { count++; if (version === 2 && input === route) await new Promise<void>(resolve => { release = resolve; }); return Response.json(input === route ? { tools } : models(input.split("/").pop()!, version)); } });
  const store = getToolCatalog(client);
  await store.load();
  version = 2;
  const first = store.refresh(), second = store.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getSnapshot().loading, true);
  assert.deepEqual(store.getSnapshot().models[tools[0].id], models(tools[0].id));
  release(); await Promise.all([first, second]);
  assert.equal(count, 10);
  assert.deepEqual(store.getSnapshot().models[tools[0].id], models(tools[0].id, 2));
});

test("a degraded metadata response preserves the last verified options and can recover by explicit refresh", async () => {
  let fail = false;
  const client = createStudioApiClient({ fetch: async input => Response.json(input === route ? { tools } : fail && input.endsWith("/opencode-cli")
    ? { ...models("opencode-cli"), reasoningEfforts: ["none"], modelReasoningEfforts: { "opencode-cli-1": ["none"] }, diagnostic: "思考强度目录读取失败，请刷新工具目录后重试。" }
    : models(input.split("/").pop()!)) });
  const store = getToolCatalog(client); await store.load();
  fail = true; await store.refresh();
  assert.deepEqual(store.getSnapshot().models["opencode-cli"], models("opencode-cli"));
  assert.match(store.getSnapshot().modelErrors["opencode-cli"], /强度.*读取失败/);
  fail = false; await store.refresh();
  assert.equal(store.getSnapshot().modelErrors["opencode-cli"], undefined);
  assert.deepEqual(store.getSnapshot().models["opencode-cli"], models("opencode-cli"));
});

test("an initial reasoning read failure offers refresh without claiming the model has no options", async () => {
  const selected = tools[2], c = models(selected.id);
  const client = createStudioApiClient({ fetch: async input => Response.json(input === route ? { tools: [selected] }
    : { ...c, reasoningEfforts: ["none"], modelReasoningEfforts: { [c.models[0]]: ["none"] }, diagnostic: "思考强度目录读取失败，请刷新工具目录后重试。" }) });
  await getToolCatalog(client).load();
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, { tools: [selected], client,
    member: { name: "A", toolId: selected.id, model: c.models[0], reasoningEffort: "none" }, onChange() {} })));
  assert.match(html, /强度目录读取失败/); assert.match(html, />读取失败 · 重试</);
  assert.doesNotMatch(html, /该模型当前未提供可验证的强度选项/);
});

test("a failed tool does not discard other catalogs or retry on member reopen; explicit refresh recovers", async () => {
  let fail = true;
  const requests: string[] = [];
  const client = createStudioApiClient({ fetch: async input => { requests.push(input); return fail && input.endsWith("/codex-cli") ? Response.json({}, { status: 503 }) : Response.json(input === route ? { tools } : models(input.split("/").pop()!)); } });
  const store = getToolCatalog(client);
  await store.load();
  assert.match(store.getSnapshot().modelErrors["codex-cli"], /读取失败/);
  assert.deepEqual(store.getSnapshot().models["opencode-cli"], models("opencode-cli"));
  await store.load(); assert.equal(requests.length, 5);
  fail = false; await store.refresh();
  assert.deepEqual(store.getSnapshot().modelErrors, {});
  fail = true; await store.refresh();
  assert.deepEqual(store.getSnapshot().models["codex-cli"], models("codex-cli"), "last successful options survive a failed refresh");
});

test("list discovery failure is retained for explicit retry and refresh removes tools no longer discovered", async () => {
  let fail = false, available = tools;
  const client = createStudioApiClient({ fetch: async input => fail && input === route ? Response.json({}, { status: 503 }) : Response.json(input === route ? { tools: available } : models(input.split("/").pop()!)) });
  const store = getToolCatalog(client);
  await store.load(); fail = true; await store.refresh();
  assert.match(store.getSnapshot().error ?? "", /工具目录读取失败/);
  assert.deepEqual(store.getSnapshot().tools, tools);
  fail = false; available = tools.slice(1); await store.refresh();
  assert.equal(store.getSnapshot().error, undefined);
  assert.equal(store.getSnapshot().models["codex-cli"], undefined);
});

test("separate API clients keep separate catalogs and subscribers can unsubscribe", async () => {
  const client = () => createStudioApiClient({ fetch: async input => Response.json(input === route ? { tools } : models(input.split("/").pop()!)) });
  const a = getToolCatalog(client()), b = getToolCatalog(client());
  assert.notEqual(a, b);
  let updates = 0; const unsubscribe = a.subscribe(() => { updates++; });
  await a.load(); assert.ok(updates > 0);
  assert.deepEqual(b.getSnapshot().tools, []);
  unsubscribe(); const before = updates; await a.refresh(); assert.equal(updates, before);
});

test("initial discovery failure does not loop on reopening and explicit refresh can recover", async () => {
  let fail = true, requests = 0;
  const client = createStudioApiClient({ fetch: async input => { requests++; return fail ? Response.json({}, { status: 503 }) : Response.json(input === route ? { tools } : models(input.split("/").pop()!)); } });
  const store = getToolCatalog(client);
  await store.load(); await store.load();
  assert.equal(requests, 1);
  assert.match(store.getSnapshot().error ?? "", /工具目录读取失败/);
  fail = false; await store.refresh();
  assert.equal(requests, 6);
  assert.equal(store.getSnapshot().error, undefined);
  assert.deepEqual(store.getSnapshot().tools, tools);
});

test("supported but uninstalled tools are read once and obsolete unsupported tools are not probed", async () => {
  const available = [{ ...tools[0], found: false }, { ...tools[1], supported: false }];
  const requests: string[] = [];
  const client = createStudioApiClient({ fetch: async input => { requests.push(input); return Response.json(input === route ? { tools: available } : { toolId: tools[0].id, models: [], reasoningEfforts: ["none"], diagnostic: "未安装" }); } });
  const store = getToolCatalog(client); await store.load();
  assert.deepEqual(requests, [route, `${route}/codex-cli`]);
  assert.deepEqual(store.getSnapshot().models[tools[0].id].models, []);
  assert.equal(store.getSnapshot().models[tools[1].id], undefined);
});

test("opening an editor rescans only a stale catalog, so a snapshot read too early heals without a scan per open", async () => {
  let effort = ["none"], requests = 0;
  const client = createStudioApiClient({ fetch: async input => { requests++; return Response.json(input === route ? { tools: [tools[2]] } : { toolId: "opencode-cli", models: ["m"], reasoningEfforts: effort, modelReasoningEfforts: { m: effort } }); } });
  const store = getToolCatalog(client);
  await store.refreshIfStale();
  assert.equal(requests, 2);
  assert.deepEqual(store.getSnapshot().models["opencode-cli"].modelReasoningEfforts, { m: ["none"] });
  effort = ["none", "low", "high"];
  await Promise.all([store.refreshIfStale(), store.refreshIfStale()]);
  assert.equal(requests, 2, "a fresh scan is reused by every editor that opens");
  await store.refreshIfStale(0);
  assert.equal(requests, 4);
  assert.deepEqual(store.getSnapshot().models["opencode-cli"].modelReasoningEfforts, { m: ["none", "low", "high"] });
  const first = store.refreshIfStale(0), second = store.refreshIfStale(0);
  await Promise.all([first, second]);
  assert.equal(requests, 6, "concurrent stale opens share one scan");
});

test("reopened member editors synchronously show cached models and effort without requests", async () => {
  let requests = 0;
  const client = createStudioApiClient({ fetch: async input => { requests++; return Response.json(input === route ? { tools } : models(input.split("/").pop()!)); } });
  const store = getToolCatalog(client); await store.load();
  for (const tool of tools) {
    const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(MemberEditor, { tools, client, member: { name: "Member", toolId: tool.id, model: models(tool.id).models[0], reasoningEffort: "high" }, onChange() {} })));
    assert.doesNotMatch(html, /读取模型目录/);
    assert.match(html, /value="high"/);
    assert.match(html, new RegExp(models(tool.id).models[0]));
  }
  assert.equal(requests, 5);
});
