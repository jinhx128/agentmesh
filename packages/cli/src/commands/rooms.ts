import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { RoomClient } from "@agentmesh/sdk";
import { discoverRoomServer } from "@agentmesh/runtime/src/rooms/server-discovery.js";

/** CLI talks to the live service. Credentials are environment-only so they do
 * not appear in argv, help/errors, shell history or command JSON. */
export async function roomsCommand(args: string[]): Promise<number> {
  const [operation, ...rest] = args;
  const named = new Map<string, string>(), positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const item = rest[i];
    if (item === "--json") continue;
    if (item.startsWith("--")) {
      if (!["--url", "--workspace-id", "--scope", "--after", "--limit", "--file"].includes(item)) throw new Error("unsupported rooms option (credentials use AGENTMESH_ROOM_TOKEN)");
      if (named.has(item) || !rest[i + 1] || rest[i + 1].startsWith("--")) throw new Error("invalid or duplicate rooms option");
      named.set(item, rest[++i]);
    } else positional.push(item);
  }
  if (!["list", "show", "history", "command", "member-command"].includes(operation)) throw new Error("rooms requires list, show, history, command or member-command");
  if (positional.length !== (operation === "list" ? 0 : 1)) throw new Error("invalid rooms arguments");
  let url = named.get("--url") || process.env.AGENTMESH_ROOM_URL, token = process.env.AGENTMESH_ROOM_TOKEN;
  if (!url) {
    if (operation === "member-command" || token) throw new Error("member credentials require an explicit Room URL");
    const found = discoverRoomServer({ workspace: process.cwd() });
    try {
      const check = await fetch(found.url + "/api/rooms/server-info", { headers: { Authorization: `Bearer ${found.token}` }, redirect: "manual", signal: AbortSignal.timeout(5000) });
      if (!check.ok || Number(check.headers.get("content-length") ?? 0) > 4096) throw new Error();
      const reader = check.body?.getReader(); let text = "", size = 0;
      if (!reader) throw new Error();
      try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 4096) throw new Error(); text += new TextDecoder().decode(value); } }
      finally { await reader.cancel(); }
      if (JSON.parse(text).id !== found.id) throw new Error();
    } catch { throw new Error("Room server identity could not be verified; restart Studio or provide an explicit URL"); }
    url = found.url; token = found.token;
  }
  const client = new RoomClient({ url, token }), workspaceId = named.get("--workspace-id");
  const integer = (name: string) => { const value = named.get(name); if (value === undefined) return undefined; if (!/^\d+$/.test(value)) throw new Error("invalid rooms pagination"); return Number(value); };
  let result: unknown;
  if (operation === "list") result = await client.list({ scope: named.get("--scope") as "all" | "current" | "workspace" | undefined, workspaceId });
  else if (operation === "show") result = await client.overview(positional[0], workspaceId);
  else if (operation === "history") result = await client.history(positional[0], { after: integer("--after"), limit: integer("--limit"), workspaceId });
  else {
    const file = named.get("--file"); if (!file) throw new Error("rooms command requires --file with a JSON command envelope");
    let value: unknown;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("rooms command must be a regular JSON file at most 2 MiB"); try { value = JSON.parse(readFileSync(fd, "utf8")); } catch { throw new Error("invalid rooms command JSON"); } }
    finally { closeSync(fd); }
    result = operation === "member-command" ? await client.memberCommand(positional[0], value as Parameters<RoomClient["command"]>[1], workspaceId) : await client.command(positional[0], value as Parameters<RoomClient["command"]>[1], workspaceId);
  }
  console.log(JSON.stringify(result, null, 2));
  return result && typeof result === "object" && "receipt" in result && (result as { receipt: { status: string } }).receipt.status !== "accepted" ? 1 : 0;
}
