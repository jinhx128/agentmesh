import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import test from "node:test";
import { filterRoomNavigation, RoomNavigator } from "../apps/studio-web/src/features/rooms/RoomNavigator.js";
import type { RoomListPayload } from "../apps/studio-web/src/api/rooms.js";
import { App } from "../apps/studio-web/src/app/App.js";
import { StudioThemeProvider } from "../apps/studio-web/src/app/StudioThemeProvider.js";

const list = { schemaVersion: 1, rooms: [{ roomId: "a", workspaceId: "w", title: "Test 团队", state: "idle", unreadChanges: 2 }, { roomId: "b", workspaceId: "v", title: "研究组", state: "active", unreadChanges: 0 }], workspaces: [{ id: "w", label: "项目 A", path: "/a" }, { id: "v", label: "资料库", path: "/b" }], diagnostics: [] } as unknown as RoomListPayload;
test("navigation starts on single conversations and offers a separate team tab", () => {
  const html = renderToStaticMarkup(React.createElement(StudioThemeProvider, { children: React.createElement(App) }));
  const tabs = [...html.matchAll(/<button\b[^>]*role="tab"[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0]);
  assert.ok(tabs.some(tab => /aria-selected="true"/.test(tab) && />单次</.test(tab)));
  assert.ok(tabs.some(tab => /aria-selected="false"/.test(tab) && />团队</.test(tab)));
  assert.match(html, /搜索运行与调用/);
});
test("room sidebar searches room names and workspace labels without mixing activity records", () => {
  assert.deepEqual(filterRoomNavigation(list, " TEST ").map(r => r.roomId), ["a"]);
  assert.deepEqual(filterRoomNavigation(list, "资料库").map(r => r.roomId), ["b"]);
  assert.equal(filterRoomNavigation(list, "missing").length, 0);
});
test("room sidebar marks the scoped selection and exposes create refresh and search", () => {
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(RoomNavigator, { list, selected: "w:a", query: "", loading: false, onQueryChange() {}, onSelect() {}, onRefresh() {}, onCreate() {} })));
  assert.match(html, /aria-label="团队列表"/); assert.match(html, /aria-label="搜索团队"/); assert.match(html, /aria-label="刷新团队"/);
  assert.match(html, /aria-current="page"/); assert.match(html, /创建团队/); assert.match(html, /研究组/);
  assert.doesNotMatch(html, /搜索运行与调用/);
});
