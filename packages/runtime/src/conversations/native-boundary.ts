import { existsSync, lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { roomDirectory } from "../rooms/transactions.js";
import { CODEX_ISOLATION_CONTRACTS } from "./codex-isolation.js";

const sandbox = "/usr/bin/sandbox-exec";
const unavailable = () => new Error("NATIVE_PERMISSION_CHANNEL_UNAVAILABLE");

export function supportsBoundedProvider(toolId: string, contract?: string): boolean {
  return process.platform === "darwin" && !!contract && (!!contracts[toolId]?.includes(contract) || contract === selfCheckContract(toolId)) && existsSync(sandbox);
}

/** A CLI version without a pinned integration contract qualifies after it passes the offline
 * compatibility self-check (compat-selfcheck.ts) for its exact binary. */
export function selfCheckContract(toolId: string): string | undefined {
  return contracts[toolId] ? `${toolId}-selfcheck-v1` : undefined;
}

const contracts: Record<string, readonly string[]> = {
    "claude-code-cli": ["claude-safe-mode-2.1.319-v1"],
    "codex-cli": Object.values(CODEX_ISOLATION_CONTRACTS),
    "opencode-cli": ["opencode-instructions-2.2.6-v1"],
};

export function boundedProviderDirectory(authority: string, toolId: string, key: string): string {
  if (!/^[a-f0-9]{64}$/.test(key) || !["claude-code-cli", "codex-cli", "opencode-cli"].includes(toolId)) throw unavailable();
  return roomDirectory(realpathSync(path.dirname(authority)), [path.basename(authority) + ".provider-sessions", toolId, key], true);
}

function sbString(value: string) {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw unavailable();
  return JSON.stringify(value);
}

// Only individual trusted inputs are exposed. A symlink provided as a credential,
// configuration or image path must never turn into a grant for an unrelated file.
function inputFile(file: string): string[] {
  if (!existsSync(file)) return [];
  const st = lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || realpathSync(file) !== file) throw unavailable();
  return [file];
}

/** A transport may persist its own session and talk to its model route. User file
 * and command effects are requested through the runtime protocol. The provider's
 * files, hooks and subprocesses never receive a grant for any workspace or the
 * conversation store, including when full access is selected for managed effects. */
export function boundedProviderLaunch(input: {
  toolId: string; contract?: string; command: string; args: string[]; cwd: string; state: string;
  env: Record<string, string>; metadataOnly?: boolean; offline?: boolean; imageFiles?: string[]; sourceEnv?: Record<string, string>;
  /** Compatibility self-check: no contract yet, and the network is limited to this machine. */
  selfCheck?: boolean;
}) {
  // Metadata-only launches read no conversation content, so any verified contract of the tool qualifies.
  if (!supportsBoundedProvider(input.toolId, input.selfCheck ? selfCheckContract(input.toolId) : input.metadataOnly ? contracts[input.toolId]?.[0] : input.contract)) throw unavailable();
  const {toolId, args} = input;
  const source = input.sourceEnv ?? input.env;
  const state = realpathSync(input.state), command = realpathSync(input.command), cwd = realpathSync(input.cwd);
  if (state !== input.state || lstatSync(state).mode & 0o077 || lstatSync(state).uid !== process.getuid?.()) throw unavailable();
  const home = roomDirectory(state, ["home"], true), tmp = roomDirectory(state, ["tmp"], true);
  const env = { ...input.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_DATA_HOME: path.join(home, ".local/share"), XDG_STATE_HOME: path.join(home, ".local/state"),
    XDG_CACHE_HOME: path.join(home, ".cache"), XDG_CONFIG_HOME: path.join(home, ".config") } as Record<string, string>;
  const files = (input.imageFiles ?? []).flatMap(inputFile);
  if (input.metadataOnly) {
    env.CODEX_HOME = home;
    env.CLAUDE_CONFIG_DIR = home;
    env.CLAUDE_CODE_TMPDIR = tmp;
  } else if (toolId === "codex-cli") {
    const codexHome = source.CODEX_HOME || path.join(os.homedir(), ".codex");
    files.push(...["config.toml", "auth.json"].flatMap(name => inputFile(path.join(codexHome, name))));
  } else if (toolId === "claude-code-cli") {
    env.CLAUDE_CODE_TMPDIR = tmp;
    env.CLAUDE_CONFIG_DIR = roomDirectory(state, ["claude"], true);
    files.push(...inputFile(path.join(os.homedir(), ".claude/settings.json")));
  } else {
    const config = path.resolve(source.OPENCODE_CONFIG || path.join(source.OPENCODE_CONFIG_DIR || path.join(source.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode"), "opencode.json"));
    if (existsSync(config)) { files.push(...inputFile(config)); env.OPENCODE_CONFIG = config; }
    delete env.OPENCODE_CONFIG_DIR;
  }
  // These options load executable code before a CLI sees the isolated profile.
  for (const key of Object.keys(env)) if (/^(?:DYLD_|LD_|NODE_OPTIONS$|NODE_PATH$|BUN_OPTIONS$|BUN_ENV_FILE$)/.test(key)) delete env[key];
  const literals = [...new Set([command, cwd, ...files])].map(file => `(literal ${sbString(file)})`).join(" ");
  const profile = `(version 1)
(deny default)
(import "dyld-support.sb")
(allow sysctl-read process-fork)
(allow user-preference-read (preference-domain "com.openai.codex"))
(allow ipc-posix-shm-read-data (ipc-posix-name-prefix "apple.cfprefs."))
(allow mach-lookup (global-name "com.apple.system.notification_center") (global-name "com.apple.system.opendirectoryd.libinfo"))
(allow file-read* (literal "/private/etc/passwd"))
(allow process-exec (literal ${sbString(command)}))
(allow file-read-metadata)
(allow file-read* file-map-executable ${literals} (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/private/etc/ssl") (subpath "/private/var/db/timezone") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/Library/Preferences/com.apple.security.plist") (literal "/dev/random") (literal "/dev/urandom"))
(allow file-read* file-write* (subpath ${sbString(state)}))
(allow file-read* file-write-data (literal "/dev/null"))
${input.metadataOnly || input.offline ? "" : input.selfCheck ? '(allow network-outbound (remote tcp "localhost:*"))' : '(allow network-outbound (remote tcp) (remote udp) (literal "/private/var/run/mDNSResponder"))'}
${!input.metadataOnly && toolId === "opencode-cli" ? '(allow network-bind network-inbound (local tcp "localhost:*"))' : ""}
(allow mach-lookup (global-name "com.apple.SystemConfiguration.DNSConfiguration") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.mDNSResponder") (global-name "com.apple.trustd.agent") (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon") (local-name "com.apple.cfprefsd.agent"))
(deny file-link)
(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid))`;
  return { command: sandbox, args: ["-p", profile, command, ...args], env };
}
