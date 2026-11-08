import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Returns the directory that owns AgentMesh user state.
 * AGENTMESH_HOME is for isolated tests and recovery drills. An isolated state root
 * must not share a writable workspace with another AgentMesh state root because
 * invocation permits are scoped to the selected root. */
export function agentMeshHome(): string {
  const selected = process.env.AGENTMESH_HOME;
  if (selected === undefined)
    return canonicalFuturePath(os.homedir());
  const configured = selected.trim();
  if (!configured)
    throw new Error("AGENTMESH_HOME must not be empty.");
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
