import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CliInstallation } from "@agentmesh/core";
import type { ProviderToolDiscoveryOptions } from "./adapters/provider-tools.js";
import { launcherTarget, readLauncher, type BundledCli } from "./cli-launcher.js";

const run = promisify(execFile);
export const AGENTMESH_CLI_PACKAGE = "@jinhx128/agentmesh";

export interface DiscoveryOptions {
  workspace: string;
  discovery?: ProviderToolDiscoveryOptions;
  commandTimeoutMs?: number;
  bundle?: BundledCli;
}

export function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

function canonical(file: string): string {
  try { return realpathSync(file); } catch { return file; }
}

// A global npm bin must link to the declared executable in this exact prefix.
// A package name or a directory containing "npm" alone is not proof of ownership.
export function npmPackage(file: string): { prefix: string; version: string } | undefined {
  const directory = canonical(path.dirname(file));
  if (path.basename(directory) !== "bin") return;
  const prefix = path.dirname(directory);
  const root = path.join(prefix, "lib/node_modules", AGENTMESH_CLI_PACKAGE);
  try {
    if (!lstatSync(file).isSymbolicLink() || canonical(root) !== root) return;
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    if (pkg.name !== AGENTMESH_CLI_PACKAGE || typeof pkg.version !== "string" || typeof pkg.bin?.agentmesh !== "string") return;
    const entry = realpathSync(path.resolve(root, pkg.bin.agentmesh));
    if (entry.startsWith(root + path.sep) && entry === realpathSync(file)) return { prefix, version: pkg.version };
  } catch { /* Not a global installation. */ }
  return;
}

interface Terminal {
  path: string;
  command?: string;
  verified: boolean;
  issue?: string;
}

// Probe a new interactive login shell, not the GUI process's PATH. Ignore startup
// banners and treat aliases/functions as unresolved instead of guessing a binary.
async function terminal(options: DiscoveryOptions, home: string): Promise<Terminal> {
  const discovery = options.discovery;
  const shell = discovery?.shellPath ?? process.env.SHELL ?? "/bin/zsh";
  const fallback = discovery?.shellEnv?.PATH ?? process.env.PATH ?? "";
  const fromPath = () => fallback.split(path.delimiter).filter(dir => path.isAbsolute(dir))
    .map(dir => path.join(dir, "agentmesh")).find(executable);
  if (!options.bundle || discovery?.shellEnv?.PATH !== undefined) {
    return { path: fallback, command: fromPath(), verified: true };
  }
  if (path.isAbsolute(shell) && executable(shell)) {
    try {
      const { stdout } = await run(shell, ["-lic",
        'printf "\\n__AGENTMESH_PATH__%s\\n__AGENTMESH_CMD__%s\\n" "$PATH" "$(command -v agentmesh 2>/dev/null)"',
      ], {
        cwd: home, env: { HOME: home, USER: process.env.USER, LOGNAME: process.env.LOGNAME,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: shell, TERM: "dumb", ...discovery?.shellEnv },
        timeout: discovery?.probeTimeoutMs ?? 5000, maxBuffer: 128 * 1024,
      });
      const result = stdout.match(/^__AGENTMESH_PATH__(.*)\n__AGENTMESH_CMD__(.*)$/m);
      if (result) {
        const [, search, command] = result;
        if (command && (!path.isAbsolute(command) || !executable(command))) {
          return { path: search, verified: false, issue: "终端中的 agentmesh 被别名或函数接管，请检查终端配置。" };
        }
        return { path: search, command: command || undefined, verified: true };
      }
    } catch { /* An inaccessible login shell must not make a switch look successful. */ }
  }
  return { path: fallback, command: fromPath(), verified: false, issue: "无法检查登录终端，仅显示本地检测结果。请检查终端配置后重试。" };
}

async function probe(file: string, envPath: string, options: DiscoveryOptions, args: string[] = []): Promise<string> {
  try {
    const { stdout, stderr } = await run(file, [...args, "--version"], {
      env: { ...process.env, PATH: envPath }, timeout: options.commandTimeoutMs ?? 5000, maxBuffer: 64 * 1024,
      cwd: options.discovery?.homeDir ?? os.homedir(),
    });
    return (stdout + "\n" + stderr).match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1] ?? "unknown";
  } catch { return "unknown"; }
}

export async function discoverCli(options: DiscoveryOptions) {
  const home = options.discovery?.homeDir ?? os.homedir();
  const launcher = path.join(home, ".local/bin/agentmesh");
  const shell = await terminal(options, home);
  const bundle = options.bundle;
  const entry = lstatSync(launcher, { throwIfNoEntry: false });
  const launcherText = entry?.isFile() ? readLauncher(launcher) : undefined;
  const owned = launcherTarget(launcherText);
  const paths = new Set<string>();
  const known = options.discovery?.wellKnownPaths ?? [
    path.join(home, ".npm-global/bin"), path.join(home, "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin",
  ];
  if (shell.command) paths.add(shell.command);
  for (const dir of [...shell.path.split(path.delimiter), ...known]) {
    if (path.isAbsolute(dir)) paths.add(path.join(dir, "agentmesh"));
  }
  paths.add(launcher);
  if (owned?.npm) paths.add(owned.npm);

  // A PATH alias of a global bin must not hide the validated npm installation.
  const candidates = [...paths].filter(file => !file.split(path.sep).includes(".bin") && executable(file));
  const globalBins = new Map<string, NonNullable<ReturnType<typeof npmPackage>>>();
  for (const file of candidates) {
    const npm = npmPackage(file);
    if (npm) globalBins.set(canonical(file), npm);
  }
  const installations: CliInstallation[] = [];
  const seen = new Set<string>();
  let pathIssue = shell.issue;
  const viaLauncher = !!owned && !!shell.command && canonical(shell.command) === canonical(launcher);
  const effective = viaLauncher && owned?.npm ? owned.npm : shell.command;
  const effectiveReal = effective && canonical(effective);
  const add = (kind: CliInstallation["kind"], file: string, version: string, active: boolean, managed: boolean) => {
    const id = createHash("sha256").update(JSON.stringify([kind, file, version])).digest("hex").slice(0, 24);
    installations.push({ id, kind, path: file, version, active: active && shell.verified && version !== "unknown", managed });
  };
  const blocked = !!entry && !owned;
  const bundled = bundle && (owned?.app ?? bundle);
  if (owned && bundled) {
    const version = viaLauncher && owned.app && shell.command
      ? await probe(shell.command, shell.path, options)
      : await probe(bundled.nodePath, shell.path, options, [bundled.cliEntrypoint]);
    add("app", launcher, version, viaLauncher && !!owned.app, true);
    seen.add(canonical(launcher));
    seen.add(canonical(bundled.cliEntrypoint));
  }
  for (const file of candidates) {
    const real = canonical(file);
    if (seen.has(real)) continue;
    const active = real === effectiveReal;
    const npm = globalBins.get(real);
    if (npm) {
      const stable = path.join(npm.prefix, "bin/agentmesh");
      add("npm", stable, npm.version, active, true);
    } else {
      // Only probe the visible unknown command. Never run arbitrary shadowed scripts.
      const app = bundle && real === canonical(bundle.cliEntrypoint);
      add(app ? "app" : "unknown", file, active ? await probe(file, shell.path, options) : "unknown", active, false);
    }
    seen.add(real);
  }
  const current = installations.find(item => item.active);
  const actual = shell.command && shell.verified
    ? current?.kind === "npm" ? await probe(shell.command, shell.path, options) : current?.version
    : undefined;
  if (current && actual !== current.version) current.active = false;
  if (shell.command && shell.verified && (!current || !current.active)) {
    pathIssue = "命令入口无法运行或版本与安装记录不符，请检查路径并重新检测。";
  }
  if (owned && !viaLauncher && !pathIssue) {
    pathIssue = `PATH 中的 agentmesh 仍解析到 ${shell.command ?? "缺失"}；请把 ${path.dirname(launcher)} 放到 PATH 前面。`;
  }
  if (blocked && !pathIssue) {
    pathIssue = `${launcher} 已被其他文件占用，应用不会覆盖它。`;
  }
  return { installations, launcher, launcherText, shell, viaLauncher, pathIssue, actual, owned, blocked };
}
