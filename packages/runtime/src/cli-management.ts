import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CliAction, CliInventory } from "@agentmesh/core";
import { AGENTMESH_CLI_PACKAGE, discoverCli, executable, npmPackage, type DiscoveryOptions } from "./cli-discovery.js";
import { appLauncher, npmLauncher, ownedLauncher, replaceLauncher } from "./cli-launcher.js";

const run = promisify(execFile);
const AGENTMESH_CLI_LATEST_URL = "https://registry.npmjs.org/@jinhx128%2Fagentmesh/latest";

export interface AgentMeshCliManagementOptions extends DiscoveryOptions {
  registryFetch?: typeof fetch;
  checkRegistry?: boolean;
  installTimeoutMs?: number;
}

export interface AgentMeshCliReport extends CliInventory {
  package_name: typeof AGENTMESH_CLI_PACKAGE;
  installed: boolean;
  source: "path" | "login_shell_probe" | "missing";
  app_managed: boolean;
}

type Discovery = Awaited<ReturnType<typeof discoverCli>>;

function localReport(state: Discovery): AgentMeshCliReport {
  const { installations, launcher, shell, pathIssue, blocked } = state;
  const active = installations.find(row => row.active);
  return {
    installations,
    launcher_path: launcher,
    launcher_blocked: blocked,
    path_shadowed: !!state.owned && shell.verified && !state.viaLauncher,
    path_issue: pathIssue,
    path: shell.command,
    shell_verified: shell.verified,
    installed: !!shell.command,
    installed_version: active?.version ?? (shell.command ? "unknown" : "missing"),
    source: shell.command ? (shell.verified ? "login_shell_probe" : "path") : "missing",
    app_managed: active?.kind === "app" && active.managed,
    package_name: AGENTMESH_CLI_PACKAGE,
    latest_version: "unknown",
    status: !shell.command ? "missing" : active?.kind === "app" ? "current" : "unknown",
    diagnostics: [],
  };
}

export async function detectAgentMeshCli(options: AgentMeshCliManagementOptions): Promise<AgentMeshCliReport> {
  const report = localReport(await discoverCli(options));
  return options.checkRegistry === false ? report : refreshAgentMeshCliRegistry(report, options.registryFetch);
}

export async function refreshAgentMeshCliRegistry(report: AgentMeshCliReport, registryFetch?: typeof fetch): Promise<AgentMeshCliReport> {
  if (!report.installations.some(row => row.kind === "npm")) return report;
  const diagnostics = [...report.diagnostics];
  const latest = await readLatestCliVersion(registryFetch, diagnostics);
  const installations = report.installations.map(row => row.kind === "npm"
    ? { ...row, latest_version: latest, update_available: cliStatus(true, row.version, latest) === "update_available" }
    : row);
  const activeNpm = installations.find(row => row.active && row.kind === "npm");
  return {
    ...report, installations, diagnostics,
    ...(activeNpm ? { latest_version: latest, status: cliStatus(true, activeNpm.version, latest) } : {}),
  };
}

const busy = new Set<string>();

export async function manageAgentMeshCli(request: CliAction, options: AgentMeshCliManagementOptions) {
  const home = options.discovery?.homeDir ?? os.homedir();
  if (!options.bundle) throw new Error("仅桌面应用可管理命令行工具。");
  if (busy.has(home)) throw new Error("正在管理命令行工具，请稍后重试。");
  busy.add(home);
  try {
    const before = await discoverCli(options);
    const { launcher, shell, installations, owned } = before;
    const action = request.action ?? "install";
    const row = "id" in request ? installations.find(item => item.id === request.id) : undefined;
    if (action !== "install" && (!row?.managed || row.kind === "unknown")) {
      throw new Error("安装记录已变化或来源未知，请重新检测。");
    }
    if (action === "install" && owned) throw new Error("App 入口已安装，请重新检测。");
    if (action === "uninstall" && row?.kind === "app") {
      throw new Error("App 内置 CLI 随桌面应用管理，不支持卸载。");
    }
    if (action === "switch" && (!shell.verified || row?.active)) throw new Error("无法确认当前入口或目标已生效，请重新检测。");
    const current = installations.find(item => item.active);
    if (action === "uninstall" && row?.active && installations.some(item => item !== row && item.managed)) {
      throw new Error("请先将另一份 CLI 设为默认，再卸载当前版本。");
    }

    let after: Discovery;
    if (row?.kind === "npm" && (action === "update" || action === "uninstall")) {
      const diagnostics: string[] = [];
      const version = action === "update" ? await readLatestCliVersion(options.registryFetch, diagnostics) : undefined;
      if (version && cliStatus(true, row.version, version) !== "update_available") {
        throw new Error(diagnostics.length ? "无法获取 npm 最新版本，请稍后再试。" : "当前版本无需更新。");
      }
      if (request.action === "update" && request.version !== version) {
        throw new Error("npm 最新版本已变化，请重新检测后确认更新。");
      }
      const pkg = npmPackage(row.path);
      if (!pkg || pkg.version !== row.version || owned?.npm === row.path && action === "uninstall") {
        throw new Error("请先切换 App 版本或重新检测 npm 安装。");
      }
      const directory = path.join(pkg.prefix, "bin");
      const dirs = [directory, ...shell.path.split(path.delimiter).filter(dir => path.isAbsolute(dir) && !dir.endsWith("/.bin"))];
      const npm = dirs.map(dir => path.join(dir, "npm")).find(executable);
      if (!npm) throw new Error("找不到 npm，请检查 Node.js 安装。");
      const args = [version ? "install" : "uninstall", "--global", "--prefix", pkg.prefix,
        version ? AGENTMESH_CLI_PACKAGE + "@" + version : AGENTMESH_CLI_PACKAGE, "--no-audit", "--no-fund"];
      try {
        await run(npm, args, { cwd: home, env: { ...process.env, PATH: dirs.join(path.delimiter) },
          timeout: options.installTimeoutMs ?? 120000, maxBuffer: 1024 * 1024 });
      } catch (error) {
        const detail = String((error as { stderr?: string }).stderr || error);
        throw new Error(/EACCES|permission denied/i.test(detail)
          ? "npm 无权写入 " + pkg.prefix + "，请检查目录权限。" : "npm 操作失败，" + detail.trim().slice(-600));
      }
      after = await discoverCli(options);
      const changed = after.installations.find(item => item.path === row.path && item.kind === "npm");
      if (version ? changed?.version !== version : changed || existsSync(row.path)) {
        throw new Error("npm 执行完成，但安装状态与预期不符，请重新检测。");
      }
      if (current && (version || !row.active) && !after.installations.some(item => item.active && item.path === current.path)) {
        throw new Error("npm 操作后终端入口发生变化，请重新检测。");
      }
    } else {
      if (action === "update" || action === "uninstall") {
        throw new Error("App 内置 CLI 随桌面应用管理，不支持单独更新或卸载。");
      }
      const previous = ownedLauncher(launcher);
      if (previous !== before.launcherText) throw new Error("入口已变化，请重新检测。");
      const next = row?.kind === "npm" ? npmLauncher(row.path) : appLauncher(options.bundle);
      replaceLauncher(launcher, previous, next);
      try {
        after = await discoverCli(options);
        const active = after.installations.find(item => item.active);
        if (action === "switch" && (!after.viaLauncher || active?.id !== row?.id || after.actual !== row?.version)) {
          throw new Error(after.pathIssue ?? "终端未命中目标版本，请确认 ~/.local/bin 在 PATH 最前面。");
        }
        if (action === "install" && after.viaLauncher && active?.kind !== "app") {
          throw new Error("App 内置 CLI 无法运行，请检查安装。");
        }
      } catch (error) {
        replaceLauncher(launcher, next, previous);
        throw new Error(String(error instanceof Error ? error.message : error) + " 已恢复原入口。");
      }
    }
    const report = localReport(after);
    const target = row?.path ?? launcher;
    return {
      report,
      operation: {
        tool: row?.kind === "npm" ? "npm" as const : "app" as const,
        path: target,
        active: report.installations.some(item => item.active && item.path === target),
        ...(action === "uninstall" ? { uninstalled: true } : {}),
        ...(report.path_issue ? { path_warning: report.path_issue } : {}),
      },
    };
  } finally { busy.delete(home); }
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
