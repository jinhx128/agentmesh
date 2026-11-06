import { recordWorkspaceActivity } from "@agentmesh/runtime/src/workspaces/registry.js";
import { activityAuthority } from "@agentmesh/runtime/src/packet/location.js";

export function recordCliWorkspaceActivity(workspace: string): void {
  if (activityAuthority()) return;
  try {
    recordWorkspaceActivity(workspace, { preserveDisabled: true });
  } catch {
    // Registry visibility is best-effort; the packet or call record remains the source of truth.
  }
}
