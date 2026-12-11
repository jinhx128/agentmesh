import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentConfig } from "./adapters.js";
import {
  resolveProviderTool,
  type ProviderToolDiscoveryOptions,
  type ProviderToolResolutionSource,
} from "./adapters/provider-tools.js";

export const AGENTMESH_CLI_PACKAGE = "@jinhx128/agentmesh";
const AGENTMESH_CLI_LATEST_URL = "https://registry.npmjs.org/@jinhx128%2Fagentmesh/latest";

export interface AgentMeshCliManagementOptions {
  workspace: string;
  registryFetch?: typeof fetch;
  checkRegistry?: boolean;
  commandTimeoutMs?: number;
  installTimeoutMs?: number;
  discovery?: ProviderToolDiscoveryOptions;
}

export interface AgentMeshCliReport {
  package_name: typeof AGENTMESH_CLI_PACKAGE;
  installed: boolean;
  path?: string;
  source: ProviderToolResolutionSource;
  /** True when the PATH-visible command is the shim AgentMesh.app installed. */
  app_managed: boolean;
  installed_version: string;
  latest_version: string;
  status: "missing" | "current" | "update_available" | "unknown";
  diagnostics: string[];
}

export interface AgentMeshCliInstallResult {
  report: AgentMeshCliReport;
  operation: {
    npm_path: string;
    args: string[];
    exit_code: number;
    stdout: string;
    stderr: string;
  };
}

export async function detectAgentMeshCli(
  options: AgentMeshCliManagementOptions,
): Promise<AgentMeshCliReport> {
  const resolution = resolveDesktopCommand("agentmesh", options);
  const diagnostics = resolution.ok ? [] : [...resolution.diagnostics];
  const installedVersion = resolution.path
    ? probeVersion(resolution.path, options.commandTimeoutMs ?? 5_000, diagnostics)
    : "missing";
  const latestVersion = options.checkRegistry === false
    ? "unknown"
    : await readLatestCliVersion(options.registryFetch, diagnostics);
  const installed = Boolean(resolution.ok && resolution.path);
  return {
    package_name: AGENTMESH_CLI_PACKAGE,
    installed,
    ...(resolution.path ? { path: resolution.path } : {}),
    source: resolution.source,
    app_managed: resolution.path ? isAppCommandLineToolShim(resolution.path) : false,
    installed_version: installedVersion,
    latest_version: latestVersion,
    status: cliStatus(installed, installedVersion, latestVersion),
    diagnostics,
  };
}

/** Refresh only remote metadata after local CLI discovery has run off-thread. */
export async function refreshAgentMeshCliRegistry(report: AgentMeshCliReport, registryFetch?: typeof fetch): Promise<AgentMeshCliReport> {
  const diagnostics = [...report.diagnostics];
  const latestVersion = await readLatestCliVersion(registryFetch, diagnostics);
  return { ...report, latest_version: latestVersion, status: cliStatus(report.installed, report.installed_version, latestVersion), diagnostics };
}

export async function installLatestAgentMeshCli(
  options: AgentMeshCliManagementOptions,
): Promise<AgentMeshCliInstallResult> {
  const npm = resolveDesktopCommand("npm", options);
  if (!npm.ok || !npm.path) {
    throw new Error("npm was not found. Install Node.js with npm and make it visible to your login shell.");
  }
  const args = [
    "install",
    "--global",
    `${AGENTMESH_CLI_PACKAGE}@latest`,
    "--no-audit",
    "--no-fund",
  ];
  const operation = await executeFile(npm.path, args, options.installTimeoutMs ?? 120_000);
  if (operation.exitCode !== 0) {
    throw new Error(npmInstallDiagnostic(operation));
  }
  const report = await detectAgentMeshCli(options);
  if (!report.installed) {
    throw new Error(
      "npm completed, but agentmesh is still not visible to the login shell. Check npm's global bin directory and PATH order.",
    );
  }
  return {
    report,
    operation: {
      npm_path: npm.path,
      args,
      exit_code: operation.exitCode,
      stdout: operation.stdout,
      stderr: operation.stderr,
    },
  };
}

/** Marker line every command-line-tool shim written by AgentMesh.app contains. */
export const AGENTMESH_CLI_SHIM_MARKER = "AgentMesh.app command-line tool";

export interface AppCommandLineToolOptions {
  /** Absolute path of the CLI entrypoint bundled with the app. */
  cliEntrypoint?: string;
  /** Node runtime bundled with the app; without it the shim falls back to `node` from PATH. */
  nodePath?: string;
  /** Directory that receives the `agentmesh` shim. Defaults to ~/.local/bin. */
  binDirectory?: string;
  homeDir?: string;
}

export interface AppCommandLineToolPaths {
  binDirectory: string;
  shimPath: string;
  cliEntrypoint?: string;
  nodePath?: string;
}

export interface AppCommandLineToolShimResult {
  path: string;
  /** True when PATH resolves `agentmesh` to this shim. */
  active: boolean;
  resolved_path?: string;
  path_warning?: string;
}

export interface AppCommandLineToolInstallResult {
  report: AgentMeshCliReport;
  shim: AppCommandLineToolShimResult;
}

export function appCommandLineToolPaths(options: AppCommandLineToolOptions): AppCommandLineToolPaths {
  const binDirectory = options.binDirectory ?? path.join(options.homeDir ?? os.homedir(), ".local", "bin");
  return {
    binDirectory,
    shimPath: path.join(binDirectory, "agentmesh"),
    ...(options.cliEntrypoint ? { cliEntrypoint: options.cliEntrypoint } : {}),
    ...(options.nodePath ? { nodePath: options.nodePath } : {}),
  };
}

/** The shim runs the app-bundled Node and CLI, so it keeps working without a global npm install. */
export async function installAppCommandLineTool(
  options: AgentMeshCliManagementOptions & AppCommandLineToolOptions,
): Promise<AppCommandLineToolInstallResult> {
  if (!options.cliEntrypoint || !existsSync(options.cliEntrypoint)) {
    throw new Error(`AgentMesh.app CLI entrypoint is missing: ${options.cliEntrypoint ?? "(not provided)"}`);
  }
  const paths = appCommandLineToolPaths(options);
  if (existsSync(paths.shimPath) && !isAppCommandLineToolShim(paths.shimPath)) {
    throw new Error(
      `已有其他 agentmesh 命令占用 ${paths.shimPath}，它不是 AgentMesh.app 安装的。请先移除该文件再重试。`,
    );
  }
  mkdirSync(paths.binDirectory, { recursive: true });
  writeFileSync(paths.shimPath, appCommandLineToolShim(paths), { mode: 0o755 });
  chmodSync(paths.shimPath, 0o755);
  const report = await detectAgentMeshCli(options);
  const shimReal = realpathOrSelf(paths.shimPath);
  const resolvedReal = report.path ? realpathOrSelf(report.path) : undefined;
  const active = resolvedReal === shimReal;
  return {
    report,
    shim: {
      path: paths.shimPath,
      active,
      ...(report.path ? { resolved_path: report.path } : {}),
      ...(active ? {} : {
        path_warning: `PATH 中的 agentmesh 仍解析到 ${report.path ?? "缺失"}；请把 ${paths.binDirectory} 放到 PATH 前面。`,
      }),
    },
  };
}

export function uninstallAppCommandLineTool(
  options: { binDirectory?: string; homeDir?: string },
): { removed: boolean; path: string } {
  const paths = appCommandLineToolPaths(options);
  if (!existsSync(paths.shimPath)) {
    return { removed: false, path: paths.shimPath };
  }
  if (!isAppCommandLineToolShim(paths.shimPath)) {
    throw new Error(`${paths.shimPath} 不是 AgentMesh.app 安装的命令行工具，未删除。`);
  }
  rmSync(paths.shimPath, { force: true });
  return { removed: true, path: paths.shimPath };
}

function isAppCommandLineToolShim(filePath: string): boolean {
  try {
    return readFileSync(filePath, "utf-8").slice(0, 400).includes(`# ${AGENTMESH_CLI_SHIM_MARKER}`);
  } catch {
    return false;
  }
}

function appCommandLineToolShim(paths: AppCommandLineToolPaths): string {
  const lines = [
    "#!/bin/sh",
    `# ${AGENTMESH_CLI_SHIM_MARKER}`,
    "# Installed by AgentMesh.app. Delete this file to stop using the bundled CLI.",
    `CLI=${shellSingleQuote(paths.cliEntrypoint ?? "")}`,
  ];
  if (paths.nodePath) lines.push(`NODE=${shellSingleQuote(paths.nodePath)}`);
  lines.push(
    'if [ ! -f "$CLI" ]; then',
    '  echo "AgentMesh.app CLI 不存在：$CLI" >&2',
    '  echo "请重新打开 AgentMesh.app 并再次安装命令行工具。" >&2',
    "  exit 127",
    "fi",
  );
  if (paths.nodePath) {
    lines.push(
      'if [ ! -x "$NODE" ]; then',
      '  echo "AgentMesh.app 的 Node 运行时不存在：$NODE" >&2',
      '  echo "请重新打开 AgentMesh.app 并再次安装命令行工具。" >&2',
      "  exit 127",
      "fi",
      'exec "$NODE" "$CLI" "$@"',
    );
  } else {
    lines.push('exec node "$CLI" "$@"');
  }
  return `${lines.join("\n")}\n`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function realpathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function resolveDesktopCommand(command: string, options: AgentMeshCliManagementOptions) {
  const agent: AgentConfig = {
    id: command,
    label: command,
    adapter: "command",
    command,
    args: [],
    env: [],
    capabilities: [],
  };
  return resolveProviderTool(agent, {
    ...options.discovery,
    enabled: true,
    workspace: options.workspace,
  });
}

function probeVersion(commandPath: string, timeoutMs: number, diagnostics: string[]): string {
  const nodePath = nodeInterpreterFor(commandPath);
  const command = nodePath ? [nodePath, commandPath] : [commandPath];
  const result = spawnSync(command[0], [...command.slice(1), "--version"], {
    encoding: "utf-8",
    timeout: timeoutMs,
    env: cliChildEnv(nodePath),
  });
  if (nodePath) {
    diagnostics.push(`version probe used Node.js runtime: ${nodePath}`);
  }
  if (result.error) {
    diagnostics.push(`version probe failed: ${result.error.message}`);
    return "unknown";
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  if (result.status !== 0) {
    diagnostics.push(`version probe exited with code ${result.status ?? "unknown"}: ${bounded(output)}`);
    return "unknown";
  }
  const version = output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1];
  if (!version) {
    diagnostics.push(`version probe returned no semantic version: ${bounded(output)}`);
    return "unknown";
  }
  return version;
}

async function readLatestCliVersion(
  registryFetch: typeof fetch | undefined,
  diagnostics: string[],
): Promise<string> {
  try {
    const response = await (registryFetch ?? fetch)(AGENTMESH_CLI_LATEST_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json() as { version?: unknown };
    if (typeof payload.version !== "string" || !parseSemver(payload.version)) {
      throw new Error("response did not contain a semantic version");
    }
    return payload.version;
  } catch (error) {
    diagnostics.push(`registry check failed: ${error instanceof Error ? error.message : String(error)}`);
    return "unknown";
  }
}

function cliStatus(
  installed: boolean,
  installedVersion: string,
  latestVersion: string,
): AgentMeshCliReport["status"] {
  if (!installed) return "missing";
  const installedSemver = parseSemver(installedVersion);
  const latestSemver = parseSemver(latestVersion);
  if (!installedSemver || !latestSemver) return "unknown";
  return compareSemver(installedSemver, latestSemver) < 0 ? "update_available" : "current";
}

type SemverIdentifier = number | string;

interface ParsedSemver {
  core: [number, number, number];
  prerelease: SemverIdentifier[];
}

function parseSemver(value: string): ParsedSemver | undefined {
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]
      ? match[4].split(".").map((identifier) => /^\d+$/.test(identifier) ? Number(identifier) : identifier)
      : [],
  };
}

function compareSemver(left: ParsedSemver, right: ParsedSemver): number {
  for (let index = 0; index < left.core.length; index += 1) {
    if (left.core[index] !== right.core[index]) return left.core[index] - right.core[index];
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === right.prerelease.length
      ? 0
      : left.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = left.prerelease[index];
    const rightIdentifier = right.prerelease[index];
    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;
    if (leftIdentifier === rightIdentifier) continue;
    if (typeof leftIdentifier === "number" && typeof rightIdentifier === "number") {
      return leftIdentifier - rightIdentifier;
    }
    if (typeof leftIdentifier === "number") return -1;
    if (typeof rightIdentifier === "number") return 1;
    return leftIdentifier < rightIdentifier ? -1 : 1;
  }
  return 0;
}

function executeFile(
  commandPath: string,
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const nodePath = nodeInterpreterFor(commandPath);
    const command = nodePath ? [nodePath, commandPath] : [commandPath];
    execFile(command[0], [...command.slice(1), ...args], {
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: cliChildEnv(nodePath),
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
        ? (error as NodeJS.ErrnoException & { code: number }).code
        : error ? 1 : 0;
      resolve({
        exitCode: code,
        stdout: bounded(stdout),
        stderr: bounded(error && !stderr ? error.message : stderr),
      });
    });
  });
}

function nodeInterpreterFor(commandPath: string): string | undefined {
  try {
    const firstLine = readFileSync(commandPath, "utf-8").split(/\r?\n/, 1)[0] ?? "";
    if (!/^#!.*\bnode(?:\s|$)/i.test(firstLine)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return findNodeExecutable();
}

function findNodeExecutable(): string | undefined {
  const candidates = new Set<string>();
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (directory) candidates.add(path.join(directory, "node"));
  }
  const home = os.homedir();
  for (const directory of [
    path.join(home, ".local", "bin"),
    path.join(home, ".fnm", "aliases", "default", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ]) {
    candidates.add(path.join(directory, "node"));
  }
  for (const root of [path.join(home, ".local", "state", "fnm_multishells"), path.join(home, ".fnm", "node-versions")]) {
    try {
      for (const entry of readdirSync(root)) {
        const directory = root.endsWith("node-versions")
          ? path.join(root, entry, "installation", "bin")
          : path.join(root, entry, "bin");
        candidates.add(path.join(directory, "node"));
      }
    } catch {
      // Optional version-manager directories may not exist.
    }
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

function cliChildEnv(nodePath: string | undefined): NodeJS.ProcessEnv {
  if (!nodePath) return process.env;
  const directory = path.dirname(nodePath);
  const currentPath = process.env.PATH ?? "";
  return {
    ...process.env,
    PATH: [directory, ...currentPath.split(path.delimiter).filter((entry) => entry && entry !== directory)]
      .join(path.delimiter),
  };
}

function npmInstallDiagnostic(operation: { exitCode: number; stdout: string; stderr: string }): string {
  const detail = bounded(operation.stderr || operation.stdout || "no output");
  if (/EACCES|permission denied/i.test(detail)) {
    return `npm could not write to its global prefix. Configure a user-writable npm prefix, then retry. ${detail}`;
  }
  if (/ENET|ECONN|ETIMEDOUT|network/i.test(detail)) {
    return `npm could not reach the public registry. Check the network or proxy, then retry. ${detail}`;
  }
  return `npm install exited with code ${operation.exitCode}. ${detail}`;
}

function bounded(value: string): string {
  const normalized = value.trim();
  return normalized.length > 2_000 ? `${normalized.slice(0, 2_000)}...` : normalized;
}
