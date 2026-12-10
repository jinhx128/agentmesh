import { currentRuntimeVersion } from "@agentmesh/runtime/src/packet/compatibility.js";
import { RUNTIME_DATA_VERSION, RUNTIME_PROTOCOL_VERSION } from "@agentmesh/runtime/src/service/types.js";

const USAGE = "usage: agentmesh version [--json]";

export function versionCommand(args: string[]): number {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  if (positional.length !== 0) {
    console.error(USAGE);
    return 2;
  }
  const currentVersion = currentRuntimeVersion();
  if (json) {
    console.log(JSON.stringify({
      schema_version: 1,
      current_version: currentVersion,
      protocol_version: RUNTIME_PROTOCOL_VERSION,
      data_version: RUNTIME_DATA_VERSION,
      update_check_hint: "agentmesh update check --json",
    }, null, 2));
    return 0;
  }
  console.log(currentVersion);
  return 0;
}
