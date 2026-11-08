import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Returns the directory that owns AgentMesh user state.
 * AGENTMESH_HOME is intended for tests, portable installs, and recovery drills;
 * production callers retain the platform user's home directory by default. */
export function agentMeshHome(): string {
  const configured = process.env.AGENTMESH_HOME?.trim();
  if (!configured)
    return canonicalFuturePath(os.homedir());
  if (!path.isAbsolute(configured))
    throw new Error("AGENTMESH_HOME must be an absolute path.");
  return canonicalFuturePath(path.resolve(configured));
}

function canonicalFuturePath(requested: string): string {
  let ancestor = requested;
  const tail: string[] = [];
  while (!existsSync(ancestor)) {
    tail.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor)
      break;
    ancestor = parent;
  }
  return path.resolve(realpathSync(ancestor), ...tail);
}

export function agentMeshDataPath(...parts: string[]): string {
  return path.join(agentMeshHome(), ".local", "share", "agentmesh", ...parts);
}

export function agentMeshConfigPath(...parts: string[]): string {
  return path.join(agentMeshHome(), ".config", "agentmesh", ...parts);
}
