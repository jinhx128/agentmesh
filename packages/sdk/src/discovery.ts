import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentMeshClientError, ConversationClient, type ServiceEndpoint } from "./client.js";

/** Read only same-user runtime metadata; never starts or installs a service. */
export async function discoverService(options: { directory?: string; scope?: "read" | "service" } = {}): Promise<ConversationClient> {
  const directory = path.resolve(options.directory ?? path.join(realpathSync(os.homedir()), ".local/share/agentmesh/runtime-v1"));
  let fd: number | undefined;
  try {
    let current = path.parse(directory).root;
    for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = lstatSync(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AgentMeshClientError("UNSAFE_DISCOVERY");
    }
    const dirStat = lstatSync(directory);
    if ((dirStat.mode & 0o7777) !== 0o700 || process.getuid && dirStat.uid !== process.getuid()) throw new AgentMeshClientError("UNSAFE_DISCOVERY");
    const file = path.join(directory, "OWNER.json"), before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || (before.mode & 0o7777) !== 0o600 || process.getuid && before.uid !== process.getuid()) throw new AgentMeshClientError("UNSAFE_DISCOVERY");
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.size > 65536) throw new AgentMeshClientError("UNSAFE_DISCOVERY");
    const bytes = Buffer.alloc(65537); let length = 0;
    while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
    if (length > 65536) throw new AgentMeshClientError("UNSAFE_DISCOVERY");
    const record = JSON.parse(bytes.toString("utf8", 0, length));
    if (!record || typeof record.owner?.pid !== "number" || !Number.isSafeInteger(record.owner.pid) || record.owner.pid < 1
      || typeof record.tokens?.[options.scope ?? "read"] !== "string") throw new AgentMeshClientError("UNSAFE_DISCOVERY");
    try { process.kill(record.owner.pid, 0); } catch { throw new AgentMeshClientError("SERVICE_NOT_RUNNING: open AgentMesh or run agentmesh service start"); }
    const endpoint: ServiceEndpoint = { url: record.url, token: record.tokens[options.scope ?? "read"], instanceId: record.instanceId,
      epoch: record.epoch, protocolVersion: record.protocolVersion, dataVersion: record.dataVersion };
    const client = new ConversationClient(endpoint), status = await client.serviceStatus();
    if (status.instanceId !== endpoint.instanceId || status.epoch !== endpoint.epoch || status.pid !== record.owner.pid || status.stopping) throw new AgentMeshClientError("SERVICE_IDENTITY_CHANGED");
    return client;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new AgentMeshClientError("SERVICE_NOT_RUNNING: open AgentMesh or run agentmesh service start");
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}
