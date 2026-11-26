import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { prepareAdapterInvocation, type AdapterInvocationAgent, type AdapterInvocationOptions } from "./invocation.js";
import { ROOM_CLAUDE_ARGS, roomProcessEnv, type RoomExecutionIdentity } from "./room-capabilities.js";
import { RESTRICTED_PROFILE_VERSION } from "./restricted-capabilities.js";

export type RestrictedSettings = { path: string; dev: number; ino: number; hash: string };
/** Validate a bounded regular file before exposing bytes to an optional in-memory inspector. */
export function fingerprintSettings(requested: string, inspect?: (verifiedBytes: Buffer) => void): RestrictedSettings {
  const file = path.resolve(requested);
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > 1024 * 1024) throw new Error("restricted settings must be a regular file at most 1 MiB");
  const canonical = realpathSync(file), fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const copy = inspect ? Buffer.alloc(before.size) : undefined;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("restricted settings changed during read");
    const hash = createHash("sha256"), buffer = Buffer.alloc(65536); let size = 0;
    while (true) {
      const count = readSync(fd, buffer, 0, buffer.length, null); if (!count) break;
      size += count; if (size > 1024 * 1024) throw new Error("restricted settings exceed size limit");
      hash.update(buffer.subarray(0, count));
      if (copy && size <= copy.length) buffer.copy(copy, size - count, 0, count);
      buffer.fill(0);
    }
    const after = fstatSync(fd), current = lstatSync(file);
    if (size !== before.size || [after, current].some(stat => stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || stat.mtimeMs !== before.mtimeMs || stat.ctimeMs !== before.ctimeMs) || current.isSymbolicLink() || realpathSync(file) !== canonical) throw new Error("restricted settings changed during read");
    if (copy) inspect!(copy);
    return { path: canonical, dev: before.dev, ino: before.ino, hash: hash.digest("hex") };
  } finally { copy?.fill(0); closeSync(fd); }
}
function command(agent: AdapterInvocationAgent, options: AdapterInvocationOptions, settings: RestrictedSettings) {
  if (agent.adapter !== "claude-code-cli" || agent.args.length !== 1 || agent.args[0] !== "-p" || agent.prompt_arg || agent.prompt_file_arg || agent.output_file_arg || agent.stdin) throw new Error("unsupported restricted invocation profile");
  const args: string[] = [...ROOM_CLAUDE_ARGS]; args[args.indexOf("--tools") + 1] = "Read,Edit";
  args.push("--restricted", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--max-turns", "12", "--settings", settings.path);
  return prepareAdapterInvocation({ ...agent, args }, options);
}
export function prepareRestrictedInvocation(agent: AdapterInvocationAgent, options: AdapterInvocationOptions & { settingsPath: string }) {
  const settings = fingerprintSettings(options.settingsPath);
  const prepared = command(agent, options, settings);
  return { prepared, settings, assertSettingsCurrent() {
    let current: RestrictedSettings;
    try { current = fingerprintSettings(options.settingsPath); }
    catch { throw new Error("restricted settings changed or became unreadable"); }
    if (JSON.stringify(current) !== JSON.stringify(settings)) throw new Error("restricted settings changed; a fresh capability probe is required");
  } };
}
export function restrictedConfigFingerprint(agent: AdapterInvocationAgent, execution: RoomExecutionIdentity, settings: RestrictedSettings) {
  const prepared = command(agent, { prompt: "__RESTRICTED_CONFIG_FINGERPRINT__" }, settings);
  return createHash("sha256").update(JSON.stringify({ profile: `restricted-read-edit-v${RESTRICTED_PROFILE_VERSION}`, agent, settings,
    command: prepared.command, stdin: prepared.stdin, executable: execution.resolvedCommand,
    env: Object.entries(roomProcessEnv(execution.env)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  })).digest("hex");
}
