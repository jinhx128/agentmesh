import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agentMeshDataPath } from "../home.js";
import { selfCheckContract } from "./native-boundary.js";

/** Bound to the exact installed binary: a reinstall or upgrade needs a new self-check. */
export interface ToolSelfCheckEvidence {
  schemaVersion: 1; toolId: string; version: string; key: string; verified: true; checkedAt: string;
  facts: Record<string, boolean>;
}

export function toolSelfCheckKey(toolId: string, version: string, command: string): string | undefined {
  try {
    const binary = realpathSync(command), stat = statSync(binary);
    return createHash("sha256").update(JSON.stringify({ schema: 1, toolId, version: version.trim(), binary, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) })).digest("hex");
  } catch { return undefined; }
}

function evidenceFile(key: string) { return agentMeshDataPath("compat-selfcheck", `v1-${key}.json`); }

export function readToolSelfCheck(toolId: string, version: string, command: string): ToolSelfCheckEvidence | undefined {
  const key = toolSelfCheckKey(toolId, version, command);
  if (!key || !selfCheckContract(toolId)) return undefined;
  try {
    const file = evidenceFile(key);
    if (!existsSync(file)) return undefined;
    const value = JSON.parse(readFileSync(file, "utf8")) as ToolSelfCheckEvidence;
    return value.schemaVersion === 1 && value.verified === true && value.key === key && value.toolId === toolId && value.version === version.trim() ? value : undefined;
  } catch { return undefined; }
}

/** The contract a verified self-check grants, or undefined when this binary has not passed one. */
export function selfCheckedContract(toolId: string, version: string, command: string): string | undefined {
  return readToolSelfCheck(toolId, version, command) ? selfCheckContract(toolId) : undefined;
}

export function writeToolSelfCheck(evidence: ToolSelfCheckEvidence) {
  const file = evidenceFile(evidence.key), directory = path.dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.write-${randomUUID()}`);
  writeFileSync(temporary, JSON.stringify(evidence, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}
