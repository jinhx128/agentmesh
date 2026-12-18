import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MantineProvider } from "@mantine/core";
import test from "node:test";
import { SettingsAboutPanel } from "../apps/studio-web/src/features/settings/SettingsAboutPanel.js";

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(MantineProvider, {}, element));
}

test("new conversation draft members follow the session permission until overridden", () => {
  const source = readFileSync("apps/studio-web/src/features/workspaces/NewConversation.tsx", "utf8");
  assert.doesNotMatch(source, /newMember\(tools,\s*permissionLevels/);
  assert.match(source, /setMembers\(\[newMember\(tools\)\]\)/);
  assert.match(source, /permissionMode: level \? permissionLevels\[level\]\.mode : undefined/);
});

test("app-managed CLI offers a reinstall repair action even when uninstall is unavailable", () => {
  const commandLineTool = (extra: Record<string, unknown>) => ({
    state: { status: "ready", report: {
      supported: true, package_name: "@jinhx128/agentmesh", installed: true, path: "/Users/x/.local/bin/agentmesh",
      source: "path", app_managed: true, installed_version: "unknown", latest_version: "unknown", status: "unknown",
      diagnostics: ["version probe failed: command not found"],
    } },
    onInstall: async () => {},
    ...extra,
  });
  const state = { status: "ready", compatibility: { decision: "read_write", reasons: [] } } as any;
  const withoutUninstall = render(React.createElement(SettingsAboutPanel, { state, commandLineTool: commandLineTool({}) } as any));
  assert.match(withoutUninstall, /重新安装/);
  assert.doesNotMatch(withoutUninstall, />卸载</);
  const withUninstall = render(React.createElement(SettingsAboutPanel, { state, commandLineTool: commandLineTool({ onUninstall: async () => {} }) } as any));
  assert.match(withUninstall, /重新安装/);
  assert.match(withUninstall, />卸载</);
  assert.match(readFileSync("apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx", "utf8"), /onUninstall:\s*submitCliUninstall/);
});
