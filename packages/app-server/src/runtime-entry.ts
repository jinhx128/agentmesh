import { createRuntimeCliWorkerHandler, runRuntimeService } from "@agentmesh/runtime/src/service/index.js";
import { createConversationApi } from "@agentmesh/runtime/src/conversations/api.js";
import { runtimeDirectory } from "@agentmesh/runtime/src/service/storage.js";
import path from "node:path";
import { StudioDiscovery } from "./discovery.js";
import type { ConversationProfile } from "@agentmesh/core";
import { InvocationResourcePermits, PermitRecoveryInput, PermitRecoveryConflict } from "@agentmesh/runtime/src/invocations/resource-permits.js";

// Installed CLI and Desktop resolve this bundled entrypoint. It opens no GUI.
const workerEntrypoint = process.env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT;
const authorityRoot = path.join(path.dirname(runtimeDirectory(process.env.AGENTMESH_RUNTIME_DIRECTORY, true)), "client-v1");
const discovery = new StudioDiscovery({ maxWorkers: 2, kindTimeoutMs: { conversationTools: 20_000, conversationToolModels: 20_000 } });
const validateProfile = async (profile: ConversationProfile): Promise<ConversationProfile> => {
  const result = await discovery.read("conversationToolModels", { toolId: profile.toolId });
  if (!result.models.includes(profile.model) || !result.reasoningEfforts.includes(profile.reasoningEffort)) throw new Error("UNSUPPORTED_PROFILE");
  return profile;
};
const conversations = createConversationApi({ root: authorityRoot, validateProfile });
const worker = workerEntrypoint ? createRuntimeCliWorkerHandler({ entrypoint: workerEntrypoint, authorityRoot }) : undefined;
const service = await runRuntimeService({
  directory: process.env.AGENTMESH_RUNTIME_DIRECTORY,
  onStart: conversations.start,
  handler: async (request, response, context) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const model = route.match(/^\/api\/v1\/agents\/tools\/([a-z0-9-]+)$/);
    if (request.method === "GET" && (route === "/api/v1/agents/tools" || model)) {
      try { const result = model ? await discovery.read("conversationToolModels", { toolId: model[1] }) : await discovery.read("conversationTools", {});
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(result)); }
      catch { response.writeHead(503, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "TOOL_DISCOVERY_UNAVAILABLE" })); }
      return true;
    }
    if (route === "/api/recovery/permits" && request.method === "GET") {
      const result = await discovery.read("permitRecovery", {});
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(result)); return true;
    }
    if (route === "/api/recovery/permits/release" && request.method === "POST") {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += Buffer.byteLength(chunk); if (size > 16 * 1024) { response.writeHead(413); response.end(); return true; } chunks.push(Buffer.from(chunk)); }
      try {
        const parsed = PermitRecoveryInput.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (!parsed.success) { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "INVALID_RECOVERY_REQUEST" })); return true; }
        const result = await new InvocationResourcePermits().recoverClaim(parsed.data);
        response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(result));
      } catch (error) { response.writeHead(error instanceof PermitRecoveryConflict ? 409 : 503, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "RECOVERY_UNCONFIRMED" })); }
      return true;
    }
    return await conversations.handle(request, response, context) || await worker?.handle(request, response) || false;
  },
  onStop: async () => { discovery.close(); await conversations.stop(); await worker?.stop(); },
  canIdle: () => (worker?.activeCount() ?? 0) === 0,
  inspectImpact: worker?.inspectImpact,
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => { void service.close().catch(() => { process.exitCode = 1; }); });
}
await service.closed;
