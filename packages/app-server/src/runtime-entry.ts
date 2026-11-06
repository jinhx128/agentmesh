import { createRuntimeCliWorkerHandler, runRuntimeService } from "@agentmesh/runtime/src/service/index.js";
import { createConversationApi } from "@agentmesh/runtime/src/conversations/api.js";
import { runtimeDirectory } from "@agentmesh/runtime/src/service/storage.js";
import path from "node:path";

// Installed CLI and Desktop resolve this bundled entrypoint. It opens no GUI.
const workerEntrypoint = process.env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT;
const authorityRoot = path.join(path.dirname(runtimeDirectory(process.env.AGENTMESH_RUNTIME_DIRECTORY, true)), "client-v1");
const conversations = createConversationApi({ root: authorityRoot });
const worker = workerEntrypoint ? createRuntimeCliWorkerHandler({ entrypoint: workerEntrypoint, authorityRoot }) : undefined;
const service = await runRuntimeService({
  directory: process.env.AGENTMESH_RUNTIME_DIRECTORY,
  onStart: conversations.start,
  handler: async (request, response, context) => await conversations.handle(request, response, context) || await worker?.handle(request, response) || false,
  onStop: async () => { await conversations.stop(); await worker?.stop(); },
  canIdle: () => (worker?.activeCount() ?? 0) === 0,
  inspectImpact: worker?.inspectImpact,
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => { void service.close().catch(() => { process.exitCode = 1; }); });
}
await service.closed;
