import { readdirSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { storageDirectory } from "@agentmesh/runtime/src/fs/transactions.js";

// A fixed, read-only task set. No user-supplied module or executable is loaded.
try {
  let value: unknown;
  if (workerData.kind === "conversationTools") value = (await import("@agentmesh/runtime/src/conversations/tools.js")).conversationTools();
  else if (workerData.kind === "conversationToolModels") value = (await import("@agentmesh/runtime/src/conversations/tools.js")).conversationToolModels(workerData.input.toolId);
  else if (workerData.kind === "runs") value = (await import("./packet-browser.js")).listStudioRunIndex(workerData.input);
  else if (workerData.kind === "calls") value = (await import("./calls-browser.js")).listStudioCalls(workerData.input);
  else if (workerData.kind === "catalog") value = (await import("./catalog.js")).readStudioCatalog(workerData.input);
  else if (workerData.kind === "agents") value = (await import("./agent-lifecycle.js")).readStudioAgents(workerData.input);
  else if (workerData.kind === "settings") value = (await import("./advanced-settings.js")).readStudioAdvancedSettings(workerData.input);
  else if (workerData.kind === "integrations") value = await (await import("./integrations.js")).readStudioIntegrations({ ...workerData.input, checkCliRegistry: false });
  else if (workerData.kind === "permitRecovery") value = await new (await import("@agentmesh/runtime/src/invocations/resource-permits.js")).InvocationResourcePermits().inspectRecovery();
  else if (workerData.kind === "memberRecovery") {
    const { RoomService } = await import("@agentmesh/runtime/src/member-sessions/service.js");
    const { RoomStore } = await import("@agentmesh/runtime/src/member-sessions/store.js");
    const { RoomMemberRecovery } = await import("@agentmesh/runtime/src/member-sessions/member-session.js");
    value = new RoomMemberRecovery(new RoomService(new RoomStore(workerData.input.workspace))).inspect(workerData.input.roomId, workerData.input.memberId);
  }
  else if (workerData.kind === "rooms") {
    try {
      value = readdirSync(storageDirectory(workerData.input.workspace, [".agentmesh", "rooms"]))
        .filter(id => id.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") value = []; else throw error; }
  } else if (workerData.kind === "roomsEnabled") {
    const { loadConfig } = await import("@agentmesh/runtime/src/config.js");
    try { value = loadConfig(workerData.input.configPath, workerData.input.workspace).rooms?.enabled !== false; }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("no config found;")) value = true;
      else throw error;
    }
  } else throw new Error("unknown Studio discovery task");
  parentPort!.postMessage({ ok: true, value });
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  const configuration = ["roomsEnabled", "catalog", "agents", "settings"].includes(workerData.kind);
  const { line, column } = error as { line?: number; column?: number };
  const location = Number.isSafeInteger(line) && Number.isSafeInteger(column) && line! > 0 && column! > 0 ? `（第${line}行，第${column}列）` : "";
  // TOML errors can include nearby configuration values; never put those
  // snippets into runtime status, HTTP errors, or the supervisor log.
  parentPort!.postMessage({ ok: false, error: configuration ? `配置暂不可用${location}，请检查配置语法和文件权限` : error instanceof Error ? error.message : String(error),
    code: code === "EACCES" || code === "EPERM" ? "io_permission" : configuration ? "config_unavailable" : "io_failed" });
}
parentPort!.close();
