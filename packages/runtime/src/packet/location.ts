import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

/** Set only by the runtime for its child worker; it never follows a business-root packet. */
export function activityAuthority(): string | undefined {
  const selected = process.env.AGENTMESH_ACTIVITY_AUTHORITY;
  if (!selected) return undefined;
  const actual = realpathSync(selected), stat = lstatSync(actual);
  if (actual !== selected || !stat.isDirectory() || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid()) throw new Error("Invalid private activity authority.");
  return actual;
}
export function runsDirectory(cwd = process.cwd()): string { return path.join(activityAuthority() ?? path.join(cwd, ".agentmesh"), "runs"); }
export function callsDirectory(cwd = process.cwd()): string { return path.join(activityAuthority() ?? path.join(cwd, ".agentmesh"), "calls"); }
