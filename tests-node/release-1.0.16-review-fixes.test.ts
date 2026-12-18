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

test("app-managed CLI hides install and uninstall buttons, while external npm CLI keeps install", () => {
  const commandLineTool = (appManaged: boolean) => ({
    state: { status: "ready", report: {
      supported: true, package_name: "@jinhx128/agentmesh", installed: true, path: "/Users/x/.local/bin/agentmesh",
      source: "path", app_managed: appManaged, installed_version: "1.0.16", latest_version: "1.0.16", status: "current",
      diagnostics: [],
    } },
    onInstall: async () => {},
    onInstallApp: async () => {},
  });
  const state = { status: "ready", compatibility: { decision: "read_write", reasons: [] } } as any;
  const appManaged = render(React.createElement(SettingsAboutPanel, { state, commandLineTool: commandLineTool(true) } as any));
  assert.doesNotMatch(appManaged, /重新安装|>卸载</);
  const external = render(React.createElement(SettingsAboutPanel, { state, commandLineTool: commandLineTool(false) } as any));
  assert.match(external, /安装 App 版本/);
  assert.doesNotMatch(external, />卸载</);
  const settingsView = readFileSync("apps/studio-web/src/features/settings/SettingsView.tsx", "utf8");
  assert.ok(settingsView.indexOf('{ id: "skills"') < settingsView.indexOf('{ id: "about"'));
  assert.ok(settingsView.indexOf('{ id: "about"') < settingsView.indexOf('{ id: "manual"'));
  assert.doesNotMatch(readFileSync("apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx", "utf8"), /onUninstall/);
});
