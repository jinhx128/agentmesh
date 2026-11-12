import path from "node:path";
import { ensureAppRuntime } from "@agentmesh/app-server/src/runtime-host.js";
import { ConversationClient } from "@agentmesh/sdk/src/client.js";
import { requestRuntimeService } from "@agentmesh/runtime/src/service/client.js";
import { optionValue, positionalArgs } from "../flags.js";

export async function workspaceClientCommand(args: string[]): Promise<number> {
  const [operation, ...rest] = args, positional = positionalArgs(rest);
  if (!["list", "add", "enable", "disable"].includes(operation) || positional.length !== (operation === "list" ? 0 : 1)
    || rest.some((arg, index) => arg.startsWith("--") && arg !== "--json" && !(arg === "--label" && operation === "add") && rest[index - 1] !== "--label")) {
    console.error("usage: agentmesh workspaces list|add <path>|enable <workspace-id>|disable <workspace-id> [--json]"); return 2;
  }
  const endpoint = await ensureAppRuntime({ directory: process.env.AGENTMESH_RUNTIME_DIRECTORY }), client = new ConversationClient(endpoint, "cli");
  let result: unknown;
  if (operation === "list") result = await client.workspaces();
  else if (operation === "add") {
    let workspace = await client.openWorkspace(path.resolve(positional[0]));
    const label = optionValue(rest, "--label");
    if (label) workspace = await requestRuntimeService(endpoint, { path: `/api/v1/workspaces/${workspace.id}`, method: "POST", body: { label } });
    result = { workspace };
  } else result = { workspace: await requestRuntimeService(endpoint, { path: `/api/v1/workspaces/${encodeURIComponent(positional[0])}`, method: "POST", body: { enabled: operation === "enable" } }) };
  console.log(JSON.stringify(result, null, rest.includes("--json") ? undefined : 2)); return 0;
}
