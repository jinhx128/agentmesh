import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export interface StudioDesktopSidecarPaths {
  targetTriple: string;
  sidecarDir: string;
  externalBin: string;
  launcherPath: string;
  nodePath: string;
  nodeModulesPath: string;
  entrypointPath: string;
  frontendIndexPath: string;
  entrypointRelative: string;
}

export interface StudioDesktopSidecarBundleSummary extends StudioDesktopSidecarPaths {
  usesBundledNode: boolean;
  bundledNodeLibraryCount: number;
  bundledRuntimeDependencyCount: number;
  bundledPtyNativeFiles: string[];
}

const sidecarBaseRelative = "dist-node/apps/studio-desktop/sidecar/agentmesh-studio-sidecar";
const externalBin = `../../../${sidecarBaseRelative}`;
const entrypointRelative = "../src/main.js";

export function studioDesktopSidecarPaths(options: {
  cwd?: string;
  targetTriple?: string;
} = {}): StudioDesktopSidecarPaths {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const targetTriple = options.targetTriple ?? defaultTauriTargetTriple();
  const launcherPath = path.join(cwd, `${sidecarBaseRelative}-${targetTriple}`);
  const sidecarDir = path.dirname(launcherPath);
  return {
    targetTriple,
    sidecarDir,
    externalBin,
    launcherPath,
    nodePath: path.join(sidecarDir, "node"),
    nodeModulesPath: path.join(cwd, "dist-node/apps/studio-desktop/runtime-node_modules"),
    entrypointPath: path.join(cwd, "dist-node/apps/studio-desktop/src/main.js"),
    frontendIndexPath: path.join(cwd, "dist-node/apps/studio-web/frontend/index.html"),
    entrypointRelative,
  };
}

export function bundleStudioDesktopSidecar(options: {
  cwd?: string;
  targetTriple?: string;
  nodePath?: string;
} = {}): StudioDesktopSidecarBundleSummary {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const paths = studioDesktopSidecarPaths({ ...options, cwd });
  const sourceNode = path.resolve(options.nodePath ?? process.execPath);
  requireFile(paths.entrypointPath, "desktop sidecar entrypoint");
  requireFile(paths.frontendIndexPath, "built AgentMesh frontend");
  requireFile(sourceNode, "Node runtime");

  mkdirSync(paths.sidecarDir, { recursive: true });
  copyFileSync(sourceNode, paths.nodePath);
  chmodSync(paths.nodePath, 0o755);
  const bundledNodeLibraryCount = bundleMacOsNodeLibraries(sourceNode, paths.sidecarDir);
  writeFileSync(paths.launcherPath, launcherScript(), { mode: 0o755 });
  chmodSync(paths.launcherPath, 0o755);
  const bundledRuntimeDependencyCount = bundleRuntimeNodeModules(cwd, paths.nodeModulesPath);
  assertBundledRuntimeDependencies(paths.nodeModulesPath);
  const bundledPtyNativeFiles = prepareBundledPtyNativeFiles(paths.nodeModulesPath, paths.targetTriple);

  return {
    ...paths,
    usesBundledNode: true,
    bundledNodeLibraryCount,
    bundledRuntimeDependencyCount,
    bundledPtyNativeFiles,
  };
}

export function defaultTauriTargetTriple(
  platform = process.platform,
  arch = process.arch,
): string {
  if (platform === "darwin" && arch === "arm64") {
    return "aarch64-apple-darwin";
  }
  if (platform === "darwin" && arch === "x64") {
    return "x86_64-apple-darwin";
  }
  throw new Error(`unsupported desktop sidecar target: ${platform}/${arch}`);
}

function launcherScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    "SELF_DIR=${0%/*}",
    "if [ \"$SELF_DIR\" = \"$0\" ]; then",
    "  SELF_DIR=.",
    "fi",
    "SELF_DIR=$(CDPATH= cd -- \"$SELF_DIR\" && pwd -P)",
    "PACKAGED_APP_DIR=\"$SELF_DIR/../Resources/dist-node/apps/studio-desktop\"",
    "if [ -d \"$PACKAGED_APP_DIR\" ]; then",
    "  PACKAGED_APP_DIR=$(CDPATH= cd -- \"$PACKAGED_APP_DIR\" && pwd -P)",
    "fi",
    "PACKAGED_SIDECAR_DIR=\"$PACKAGED_APP_DIR/sidecar\"",
    "PACKAGED_ENTRYPOINT=\"$PACKAGED_APP_DIR/src/main.js\"",
    "if [ -x \"$PACKAGED_SIDECAR_DIR/node\" ] && [ -f \"$PACKAGED_ENTRYPOINT\" ]; then",
    "  exec \"$PACKAGED_SIDECAR_DIR/node\" \"$PACKAGED_ENTRYPOINT\" \"$@\"",
    "fi",
    `exec "$SELF_DIR/node" "$SELF_DIR/${entrypointRelative}" "$@"`,
    "",
  ].join("\n");
}

function requireFile(filePath: string, label: string): void {
  if (!existsSync(filePath)) {
    throw new Error(`missing ${label}: ${filePath}`);
  }
}

function bundleMacOsNodeLibraries(sourceNode: string, sidecarDir: string): number {
  if (process.platform !== "darwin") {
    return 0;
  }
  const sourceNodeDir = path.dirname(sourceNode);
  const candidateDirs = [
    path.join(sourceNodeDir, "..", "lib"),
    sourceNodeDir,
  ];
  const copied = new Set<string>();
  for (const candidateDir of candidateDirs) {
    let entries: string[];
    try {
      entries = readdirSync(candidateDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/^libnode(?:\.[^.]+)*\.dylib$/.test(entry)) {
        continue;
      }
      if (copied.has(entry)) {
        continue;
      }
      const targetPath = path.join(sidecarDir, entry);
      rmSync(targetPath, { force: true });
      copyFileSync(path.join(candidateDir, entry), targetPath);
      chmodSync(targetPath, 0o644);
      copied.add(entry);
    }
  }
  return copied.size;
}

function bundleRuntimeNodeModules(cwd: string, targetNodeModulesPath: string): number {
  const lockPath = path.join(cwd, "package-lock.json");
  requireFile(lockPath, "package-lock.json");
  requireFile(path.join(cwd, "node_modules"), "root node_modules");
  const lock = JSON.parse(readFileSync(lockPath, { encoding: "utf-8" })) as {
    packages?: Record<string, { dev?: boolean; link?: boolean }>;
  };
  const packageEntries = Object.entries(lock.packages ?? {})
    .filter(([packagePath, info]) => (
      packagePath.startsWith("node_modules/")
      && info.dev !== true
      && info.link !== true
      // The Agent SDK always runs the user's installed claude; its bundled per-platform CLI is not shipped.
      && !/^node_modules\/@anthropic-ai\/claude-agent-sdk-[a-z0-9-]+$/.test(packagePath)
    ))
    .map(([packagePath]) => packagePath)
    .sort();
  rmSync(targetNodeModulesPath, { recursive: true, force: true });
  mkdirSync(targetNodeModulesPath, { recursive: true });
  let copied = 0;
  for (const packagePath of packageEntries) {
    const sourcePath = path.join(cwd, packagePath);
    if (!existsSync(sourcePath)) {
      continue;
    }
    // pnpm links top-level packages into .pnpm with absolute paths. Dereference so the
    // bundled node_modules is real files; a link would break once the app is installed.
    cpSync(sourcePath, path.join(targetNodeModulesPath, packagePath.slice("node_modules/".length)), {
      recursive: true,
      errorOnExist: false,
      filter: (source) => !isTypeScriptSourceFile(source),
      force: true,
      dereference: true,
    });
    copied += 1;
  }
  const copiedTypeScriptSources = sourceTypeScriptFiles(targetNodeModulesPath);
  if (copiedTypeScriptSources.length > 0) {
    console.warn(`[WARN] sidecar runtime dependencies include TypeScript sources (${copiedTypeScriptSources.length} files); this is expected for packages that ship sources alongside compiled outputs: ${copiedTypeScriptSources[0]}`);
  }
  return copied;
}

/** Reject a bundle that only works on the machine that built it: pnpm-style
 * absolute links break once the app is copied, and a missing package fails at
 * runtime startup instead of at packaging time. */
function assertBundledRuntimeDependencies(nodeModulesPath: string): void {
  const issues: string[] = [];
  const root = realpathSync(nodeModulesPath);
  for (const name of ["zod", "node-pty"]) {
    const target = path.join(nodeModulesPath, name);
    if (!existsSync(target)) {
      issues.push(`missing package ${name}`);
    } else if (lstatSync(target).isSymbolicLink()) {
      issues.push(`${name} is still a symbolic link`);
    }
  }
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(target);
        } catch {
          issues.push(`dangling link ${path.relative(nodeModulesPath, target)}`);
          continue;
        }
        if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
          issues.push(`link escapes the bundle: ${path.relative(nodeModulesPath, target)} -> ${real}`);
        }
      } else if (entry.isDirectory()) {
        walk(target);
      }
    }
  };
  walk(nodeModulesPath);
  if (issues.length > 0) {
    throw new Error(`sidecar runtime dependencies are not self-contained:\n${issues.slice(0, 10).join("\n")}`);
  }
}

function isTypeScriptSourceFile(filePath: string): boolean {
  return /\.(?:ts|tsx|mts|cts)$/.test(filePath) && !/\.d\.(?:ts|mts|cts)$/.test(filePath);
}

/** The exact native pair used by node-pty, also needed by a macOS signing step. */
export function studioDesktopPtyNativeFiles(nodeModulesPath: string, targetTriple: string): string[] {
  const arch = targetTriple === "aarch64-apple-darwin" ? "arm64"
    : targetTriple === "x86_64-apple-darwin" ? "x64" : undefined;
  if (!arch) {
    throw new Error(`unsupported desktop sidecar target: ${targetTriple}`);
  }
  const packagePath = path.join(nodeModulesPath, "node-pty");
  // Match node-pty's loader order, including locally compiled installations.
  const directories = ["build/Release", "build/Debug", `prebuilds/darwin-${arch}`];
  for (const directory of directories) {
    const files = ["pty.node", "spawn-helper"].map((name) => path.join(packagePath, directory, name));
    if (files.every((file) => isMacOsNativeFile(file, arch))) {
      return files;
    }
  }
  throw new Error(`missing or incompatible node-pty native assets for darwin-${arch}: require pty.node and spawn-helper in ${directories.join(", ")}`);
}

function prepareBundledPtyNativeFiles(nodeModulesPath: string, targetTriple: string): string[] {
  const files = studioDesktopPtyNativeFiles(nodeModulesPath, targetTriple);
  const packagePath = path.join(nodeModulesPath, "node-pty");
  const selectedDir = path.dirname(files[0]);
  // Remove foreign prebuilds and shadowing build artifacts so the loader and
  // the signing inventory agree on the one native pair that will execute.
  for (const directory of ["build", "prebuilds"]) {
    const parent = path.join(packagePath, directory);
    if (!existsSync(parent)) {
      continue;
    }
    if (!selectedDir.startsWith(`${parent}${path.sep}`)) {
      rmSync(parent, { recursive: true, force: true });
      continue;
    }
    for (const entry of readdirSync(parent)) {
      const candidate = path.join(parent, entry);
      if (candidate !== selectedDir) {
        rmSync(candidate, { recursive: true, force: true });
      }
    }
  }
  for (const entry of readdirSync(selectedDir)) {
    const candidate = path.join(selectedDir, entry);
    if (!files.includes(candidate)) {
      rmSync(candidate, { recursive: true, force: true });
    }
  }
  rmSync(path.join(packagePath, "third_party"), { recursive: true, force: true });
  // Upstream macOS prebuilds can install this helper with mode 0644. Change
  // only the bundled copy, before code signing or creating the app archive.
  chmodSync(files[1], 0o755);
  return files;
}

function isMacOsNativeFile(filePath: string, arch: "arm64" | "x64"): boolean {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return false;
  }
  const header = readFileSync(filePath);
  const cpuType = arch === "arm64" ? 0x0100000c : 0x01000007;
  return header.length >= 32 && header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === cpuType;
}

function sourceTypeScriptFiles(entryPath: string): string[] {
  let stats;
  try {
    stats = statSync(entryPath);
  } catch {
    return [];
  }
  if (stats.isFile()) {
    return isTypeScriptSourceFile(entryPath) ? [entryPath] : [];
  }
  if (!stats.isDirectory()) {
    return [];
  }
  // node-pty ships TypeScript sources for build purposes, but only the compiled lib/ or prebuilds/ are loaded at runtime.
  if (entryPath.includes(path.join("node-pty", "src"))) {
    return [];
  }
  return readdirSync(entryPath).flatMap((entry) => sourceTypeScriptFiles(path.join(entryPath, entry)));
}

function parseCliOptions(args: string[]): { targetTriple?: string } {
  const targetIndex = args.indexOf("--target-triple");
  return {
    targetTriple: targetIndex === -1 ? undefined : args[targetIndex + 1],
  };
}

function isDirectExecution(): boolean {
  return process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
}

if (isDirectExecution()) {
  try {
    const summary = bundleStudioDesktopSidecar(parseCliOptions(process.argv.slice(2)));
    if (process.argv.includes("--verify")) {
      const launcher = readFileSync(summary.launcherPath, { encoding: "utf-8" });
      if (!launcher.includes('"$SELF_DIR/node"')) {
        throw new Error("sidecar launcher must execute bundled Node");
      }
    }
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
