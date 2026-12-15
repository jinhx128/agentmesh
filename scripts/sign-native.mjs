#!/usr/bin/env node
/**
 * Sign the native code that goes into the desktop App before Tauri bundles it, and (when given a
 * .app) re-seal the bundle afterwards. Tauri signs the App and the DMG with APPLE_SIGNING_IDENTITY
 * but leaves the Node runtime and the prebuilt native modules under Resources alone, so they keep
 * whatever signature they shipped with.
 *
 * Usage: node scripts/sign-native.mjs [--identity <name>] <path>...
 *   <path> may be dist-node/apps/studio-desktop (signed before packaging) or a built AgentMesh.app.
 * Identity defaults to $APPLE_SIGNING_IDENTITY.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, statSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entitlements = path.join(root, "scripts", "macos", "node-entitlements.plist");
const args = process.argv.slice(2);
let identity = process.env.APPLE_SIGNING_IDENTITY ?? "";
const targets = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--identity") identity = args[++i] ?? "";
  else targets.push(args[i]);
}
if (!identity) {
  console.error("sign-native: set APPLE_SIGNING_IDENTITY or pass --identity <name>.");
  process.exit(2);
}
if (!targets.length) {
  console.error("sign-native: pass dist-node/apps/studio-desktop and/or a built .app.");
  process.exit(2);
}

const MACHO = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
function isMachO(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size < 8) return false;
    const header = readFileSync(file, { flag: "r" }).subarray(0, 4);
    return MACHO.has(header.readUInt32BE(0)) || MACHO.has(header.readUInt32LE(0));
  } catch { return false; }
}
function walk(directory, out = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && isMachO(full)) out.push(full);
  }
  return out;
}

/** Node and its addons run V8 with JIT, load native modules built outside our identity, and read dyld variables. */
const isNode = file => path.basename(file) === "node";
function sign(file) {
  const command = ["--force", "--options", "runtime", "--sign", identity];
  if (isNode(file)) command.push("--entitlements", entitlements);
  command.push(file);
  execFileSync("codesign", command, { stdio: ["ignore", "pipe", "pipe"] });
}
function verify(file) {
  execFileSync("codesign", ["--verify", "--strict", file], { stdio: ["ignore", "pipe", "pipe"] });
  // codesign prints its details on stderr.
  const detail = spawnSync("codesign", ["-dvv", file], { encoding: "utf-8" });
  if (!`${detail.stdout ?? ""}${detail.stderr ?? ""}`.includes(`Authority=${identity}`)) {
    throw new Error(`sign-native: ${file} is not signed by ${identity}`);
  }
}

let signed = 0;
for (const target of targets) {
  if (!existsSync(target)) throw new Error(`sign-native: missing ${target}`);
  if (target.endsWith(".app")) {
    // The bundle seal goes last: every nested file must already carry its final signature. The
    // sidecar launcher under Contents/MacOS is a script, so it is signed alongside the Mach-O files.
    const nested = walk(path.join(target, "Contents"));
    const macos = path.join(target, "Contents", "MacOS");
    const launchers = readdirSync(macos).map(name => path.join(macos, name))
      .filter(file => statSync(file).isFile() && !nested.includes(file));
    for (const file of launchers) { sign(file); signed += 1; }
    for (const file of nested) { sign(file); signed += 1; }
    execFileSync("codesign", ["--force", "--options", "runtime", "--sign", identity, target], { stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("codesign", ["--verify", "--deep", "--strict", target], { stdio: ["ignore", "pipe", "pipe"] });
    verify(target);
    console.log(`sign-native: sealed ${target} (${nested.length} nested Mach-O objects)`);
    continue;
  }
  if (!statSync(target).isDirectory()) throw new Error(`sign-native: ${target} is not a directory or .app`);
  // Native code is signed before Tauri copies it; the App seal later covers the copies.
  const files = walk(target).filter(file => file.includes(`${path.sep}sidecar${path.sep}`) || file.includes("runtime-node_modules"));
  if (!files.length) throw new Error(`sign-native: no Mach-O files under ${target}`);
  // Node first: it is the process that loads everything else.
  files.sort((a, b) => Number(isNode(b)) - Number(isNode(a)));
  for (const file of files) { sign(file); verify(file); signed += 1; }
  console.log(`sign-native: signed ${files.length} native files under ${target}`);
}
console.log(`sign-native: done, ${signed} files signed with ${identity}`);
