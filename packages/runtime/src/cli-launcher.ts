import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const AGENTMESH_CLI_SHIM_MARKER = "AgentMesh.app command-line tool";
const marker = "# " + AGENTMESH_CLI_SHIM_MARKER;

export interface BundledCli { cliEntrypoint: string; nodePath: string }

function quote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function appLauncher(bundle: BundledCli): string {
  return [
    "#!/bin/sh",
    marker,
    "# Installed by AgentMesh.app. Delete this file to stop using the bundled CLI.",
    "CLI=" + quote(bundle.cliEntrypoint),
    "NODE=" + quote(bundle.nodePath),
    'if [ ! -f "$CLI" ]; then',
    '  echo "AgentMesh.app CLI 不存在：$CLI" >&2',
    '  echo "请重新打开 AgentMesh.app 并再次安装命令行工具。" >&2',
    "  exit 127",
    "fi",
    'if [ ! -x "$NODE" ]; then',
    '  echo "AgentMesh.app 的 Node 运行时不存在：$NODE" >&2',
    '  echo "请重新打开 AgentMesh.app 并再次安装命令行工具。" >&2',
    "  exit 127",
    "fi",
    'exec "$NODE" "$CLI" "$@"',
    "",
  ].join("\n");
}

export function npmLauncher(target: string): string {
  return [
    "#!/usr/bin/env bash", "set -Eeuo pipefail", marker,
    "# npm " + JSON.stringify(target),
    "readonly target=" + quote(target),
    'if [[ ! -x "$target" || "$target" -ef "$0" ]]; then',
    '  echo "npm 命令入口失效，请在 AgentMesh 设置中切换版本。" >&2',
    "  exit 127", "fi",
    'exec "$target" "$@"', "",
  ].join("\n");
}

export function readLauncher(file: string): string | undefined {
  try {
    const info = statSync(file);
    if (info.isFile() && info.size <= 8192) return readFileSync(file, "utf8");
  } catch { /* Absent or unreadable. */ }
  return undefined;
}

// Never evaluate shell text. Ownership requires a complete, known template.
export function launcherTarget(text: string | undefined): { app?: BundledCli; npm?: string } | undefined {
  if (!text?.includes(marker)) return;
  const npm = text.match(/^# npm (.+)$/m);
  if (npm) {
    try {
      const target = JSON.parse(npm[1]);
      if (typeof target === "string" && path.isAbsolute(target) && text === npmLauncher(target)) return { npm: target };
    } catch { /* A modified launcher is user-owned. */ }
    return;
  }
  const values = text.match(/^CLI='(.+)'\nNODE='(.+)'$/m);
  if (!values) return;
  const [cliEntrypoint, nodePath] = values.slice(1).map(value => value.replaceAll("'\\''", "'"));
  const app = { cliEntrypoint, nodePath };
  if (path.isAbsolute(cliEntrypoint) && path.isAbsolute(nodePath) && text === appLauncher(app)) return { app };
  return undefined;
}

export function ownedLauncher(file: string): string | undefined {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  const text = info.isFile() ? readLauncher(file) : undefined;
  if (!launcherTarget(text)) throw new Error(`已有其他命令占用 ${file}，它不是 AgentMesh.app 安装的。请先移走该文件。`);
  return text;
}

// Publish only a complete executable. An initial install must never replace a foreign file.
export function replaceLauncher(file: string, previous: string | undefined, next: string | undefined): void {
  if (ownedLauncher(file) !== previous) throw new Error("命令入口已被其他程序修改，请重新检测。");
  if (next === undefined) {
    if (previous !== undefined) rmSync(file);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID();
  writeFileSync(temporary, next, { mode: 0o755, flag: "wx" });
  try {
    chmodSync(temporary, 0o755);
    if (previous === undefined) linkSync(temporary, file);
    else if (existsSync(file) && ownedLauncher(file) === previous) renameSync(temporary, file);
    else throw new Error("命令入口已变化，请重新检测。");
  } finally { rmSync(temporary, { force: true }); }
}
