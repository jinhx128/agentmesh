import { createHash } from "node:crypto";
import { statSync } from "node:fs";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Preserve every invocation input. A regular settings file at the same verified
 * path can be atomically replaced without changing its contents. Outside TOML
 * multiline strings, whole-line comments and blank lines have no CLI meaning. */
export function codexSettingsContent(bytes: Buffer) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || /'''|"""/.test(text)) return digest(bytes);
  return digest(text.split(/\r?\n/).map(line => line.replace(/^[ \t]+|[ \t]+$/g, "")).filter(line => line && !line.startsWith("#")).join("\n"));
}

export function codexBindingPolicy(version: string, invocation: string, command: string, settingsPath?: string, content?: string) {
  try {
    const binary = statSync(command, { bigint: true });
    return {
      invocationHash: digest(JSON.stringify(["codex-control-v1", version, invocation, String(binary.dev), String(binary.ino), String(binary.size), String(binary.mtimeNs)])),
      settingsHash: digest(JSON.stringify([settingsPath, content])),
    };
  } catch { return undefined; }
}
