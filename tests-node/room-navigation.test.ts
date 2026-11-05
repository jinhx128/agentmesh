import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import test from "node:test";
import { filterRoomNavigation, RoomNavigator } from "../apps/studio-web/src/features/rooms/RoomNavigator.js";
import type { RoomListPayload } from "../apps/studio-web/src/api/rooms.js";
import { App } from "../apps/studio-web/src/app/App.js";
import { StudioThemeProvider } from "../apps/studio-web/src/app/StudioThemeProvider.js";
import { TeamLifecycleForm } from "../apps/studio-web/src/features/rooms/RoomDialogs.js";
import { readFileSync } from "node:fs";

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
test("team navigation hides deleted teams by default while keeping pending deletion visible", () => {
  const mixed = { ...list, rooms: [...list.rooms, { ...list.rooms[0], roomId: "deleted", title: "已删团队", state: "archived" }, { ...list.rooms[0], roomId: "pending", title: "等待退出团队", state: "stopping" }] } as any;
  assert.deepEqual(filterRoomNavigation(mixed, "").map(room => room.roomId), ["a", "b", "pending"]);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(RoomNavigator, { list: mixed, selected: "w:a", query: "", loading: false, onQueryChange() {}, onSelect() {}, onRefresh() {}, onCreate() {} })));
  assert.match(html, /已删除团队/); assert.doesNotMatch(html, /已删团队/); assert.match(html, /等待退出团队/); assert.match(html, /删除团队/);
});
test("deleted team view offers restoration without leaking active teams", () => {
  const mixed = { ...list, rooms: [...list.rooms, { ...list.rooms[0], roomId: "deleted", title: "保留历史团队", state: "archived" }] } as any;
  assert.deepEqual(filterRoomNavigation(mixed, "", true).map(room => room.roomId), ["deleted"]);
  assert.deepEqual(filterRoomNavigation(mixed, "资料库", true), []);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(RoomNavigator, { list: mixed, selected: "w:deleted", query: "", loading: false, showDeleted: true, onQueryChange() {}, onSelect() {}, onRefresh() {}, onCreate() {}, onRestore() {} })));
  assert.match(html, /恢复团队：保留历史团队/); assert.doesNotMatch(html, /研究组|Test 团队/);
});
function buttons(element: any): any[] {
  if (!element || typeof element !== "object") return [];
  const children = React.Children.toArray(element.props?.children);
  return [...(element.props?.onClick ? [element] : []), ...children.flatMap(buttons)];
}
test("team delete confirmation dispatches only after confirmation and reuses pending requests", async () => {
  const sent: unknown[] = [], data = { room: { title: "团队 A", state: "open" }, controlRequests: [] } as any;
  let closed = 0, retried = 0;
  const controller = { busy: false, pending: null, send: async (...args: unknown[]) => { sent.push(args); return true; }, retry: async () => { retried++; return true; } } as any;
  const props = { data, controller, mode: "delete-room", onClose: () => { closed++; } };
  const tree = TeamLifecycleForm(props); assert.equal(sent.length, 0);
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, tree));
  assert.match(html, /停止活动回合、取消未完成目标，移出列表；历史和成果文件保留，可从已删除团队恢复/);
  buttons(tree).find(button => button.props.children === "确认删除团队（可恢复）").props.onClick();
  await Promise.resolve(); assert.deepEqual(sent, [[{ type: "room.archive" }, null]]); assert.equal(closed, 1);
  controller.pending = { command: { type: "room.archive" } };
  buttons(TeamLifecycleForm(props)).find(button => button.props.children === "重试确认原操作").props.onClick();
  await Promise.resolve(); assert.equal(retried, 1); assert.equal(sent.length, 1);
  data.room.state = "archived"; controller.pending = null;
  buttons(TeamLifecycleForm({ ...props, mode: "restore-room" })).find(button => button.props.children === "确认恢复团队").props.onClick();
  await Promise.resolve(); assert.deepEqual(sent[1], [{ type: "room.restore" }, null]);
});
test("pending deletion disables a second submission and explains the retained team", () => {
  const tree = TeamLifecycleForm({ data: { room: { title: "团队", state: "open" }, controlRequests: [{ operation: { type: "room.archive" }, state: "waiting_stop" }] } as any, controller: { busy: false } as any, mode: "delete-room", onClose() {} });
  assert.equal(buttons(tree).find(button => button.props.children === "确认删除团队（可恢复）").props.disabled, true);
  assert.match(renderToStaticMarkup(React.createElement(MantineProvider, {}, tree)), /完成前仍显示在正常列表/);
});
test("navigation selects the target before lifecycle confirmation and no separate idle mode is introduced", () => {
  const source = readFileSync("apps/studio-web/src/features/rooms/RoomPage.tsx", "utf8");
  assert.match(source, /setSelected\(key\); setLifecycleRequest/);
  assert.match(source, /lifecycleRequest\?\.key === selected \? lifecycleRequest : null/);
  assert.doesNotMatch(source, /当前闲聊|空闲聊天/);
  assert.match(source, /无目标消息（日常讨论）/);
  assert.match(source, /observedState\.current !== data\.room\.state/);
});
