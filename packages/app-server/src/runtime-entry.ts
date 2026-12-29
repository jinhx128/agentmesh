import { createRuntimeCliWorkerHandler, runRuntimeService } from "@agentmesh/runtime/src/service/index.js";
import { createConversationApi } from "@agentmesh/runtime/src/conversations/api.js";
import { runtimeDirectory } from "@agentmesh/runtime/src/service/storage.js";
import path from "node:path";
import { StudioDiscovery } from "./discovery.js";
import { ConversationProfileSchema, type ConversationProfile } from "@agentmesh/core";
import { ConversationExecutor } from "@agentmesh/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "@agentmesh/runtime/src/conversations/native-runner.js";
import { createConversationAttachmentApi } from "@agentmesh/runtime/src/conversations/attachment-api.js";
import { InvocationResourcePermits, PermitRecoveryInput, PermitRecoveryConflict, PermitStopInput } from "@agentmesh/runtime/src/invocations/resource-permits.js";
import { conversationProfileFailure, validateConversationProfile } from "@agentmesh/runtime/src/conversations/profile-validation.js";
import { handleStudioRequest } from "./server.js";
import { generalSettingsPathForRoot } from "@agentmesh/runtime/src/general-settings.js";
import { cleanupExpiredAttachments } from "@agentmesh/runtime/src/attachments.js";

// Installed CLI and Desktop resolve this bundled entrypoint. It opens no GUI.
const workerEntrypoint = process.env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT;
const authorityRoot = path.join(path.dirname(runtimeDirectory(process.env.AGENTMESH_RUNTIME_DIRECTORY, true)), "client-v1");
const discovery = new StudioDiscovery({ maxWorkers: 2, kindTimeoutMs: { conversationTools: 20_000, conversationToolModels: 20_000 } });
const settingsDiscovery = new StudioDiscovery({ maxWorkers: 8 });
const settingsRoute = /^\/api\/(?:catalog|compatibility|(?:v1\/(?:agents|settings|workflows|update)(?:\/|$))|desktop\/integrations(?:\/|$))/;
const legacyActivityReadRoute = /^\/api\/(?:calls|runs)(?:\/[A-Za-z0-9._-]+)?(?:\/artifacts\/[^/]+)?$/;
const validateProfile = (profile: ConversationProfile): Promise<ConversationProfile> => validateConversationProfile(
  profile,
  toolId => discovery.read("conversationToolModels", { toolId }),
);
const generalSettingsPath = generalSettingsPathForRoot(authorityRoot);
const conversations = createConversationApi({
  root: authorityRoot,
  validateProfile,
});
const attachments = createConversationAttachmentApi(conversations);
const executor = new ConversationExecutor(conversations, new NativeConversationRunner(conversations));
const worker = workerEntrypoint ? createRuntimeCliWorkerHandler({ entrypoint: workerEntrypoint, authorityRoot }) : undefined;
let attachmentCleanup: NodeJS.Timeout | undefined;
const service = await runRuntimeService({
  directory: process.env.AGENTMESH_RUNTIME_DIRECTORY,
  onStart: async identity => {
    cleanupExpiredAttachments();
    attachmentCleanup = setInterval(() => cleanupExpiredAttachments(), 10 * 60_000).unref();
    await conversations.start(identity); await executor.start();
  },
  handler: async (request, response, context) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const model = route.match(/^\/api\/v1\/agents\/tools\/([a-z0-9-]+)$/);
    const capability = route.match(/^\/api\/v1\/agents\/tools\/([a-z0-9-]+)\/(capability|probe)$/);
    if (capability) {
      try {
        let input: unknown;
        if (capability[2] === "probe" && request.method === "POST") {
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of request) { size += Buffer.byteLength(chunk); if (size > 8192) throw new Error("INVALID_PROFILE"); chunks.push(Buffer.from(chunk)); }
          input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } else if (capability[2] === "capability" && request.method === "GET") {
          const url = new URL(request.url!, "http://127.0.0.1"); input = { toolId: capability[1], model: url.searchParams.get("model"), reasoningEffort: url.searchParams.get("reasoningEffort") };
        } else throw new Error("INVALID_METHOD");
        const profile = ConversationProfileSchema.parse(input);
        if (profile.toolId !== capability[1]) throw new Error("INVALID_PROFILE");
        try { await validateProfile(profile); }
        catch (error) {
          const failure = conversationProfileFailure(error);
          response.writeHead(failure.status, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify({ code: failure.code })); return true;
        }
        // Members use their CLI's own tools; a profile that validates can join with any history scope.
        const result = { state: "verified" as const };
        response.writeHead(capability[2] === "probe" ? 202 : 200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(result));
      } catch { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "INVALID_OR_UNSUPPORTED_PROFILE" })); }
      return true;
    }
    if (request.method === "GET" && (route === "/api/v1/agents/tools" || model)) {
      try { const result = model ? await discovery.read("conversationToolModels", { toolId: model[1] }) : await discovery.read("conversationTools", {});
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(result)); }
      catch { response.writeHead(503, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "TOOL_DISCOVERY_UNAVAILABLE" })); }
      return true;
    }
    if (settingsRoute.test(route) || request.method === "GET" && legacyActivityReadRoute.test(route)) {
      // The detached Desktop runtime inherits an arbitrary launch cwd. Legacy readers need a
      // registered workspace only as the discovery anchor; scope=all still scans every workspace.
      const cwd = conversations.store.listClientWorkspaces().find(workspace => workspace.enabled !== false)?.path ?? process.cwd();
      // Desktop proxy marks its own forwarded UI requests; direct runtime clients remain CLI.
      const entrypoint = request.headers["x-agentmesh-ui-entrypoint"] === "desktop" ? "desktop" : "cli";
      await handleStudioRequest(request, response, {
        cwd,
        mutationOptions: { cwd, entrypoint },
        authorized: true,
        entrypoint,
        discovery: settingsDiscovery,
        generalSettingsPath,
      });
      return true;
    }
    if (route === "/api/recovery/permits" && request.method === "GET") {
      const result = await discovery.read("permitRecovery", {});
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); response.end(JSON.stringify(result)); return true;
    }
    if (route === "/api/recovery/permits/stop" && request.method === "POST") {
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) { size += Buffer.byteLength(chunk); if (size > 16 * 1024) { response.writeHead(413); response.end(); return true; } chunks.push(Buffer.from(chunk)); }
      try {
        const parsed = PermitStopInput.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (!parsed.success) { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "INVALID_RECOVERY_REQUEST" })); return true; }
        const result = await new InvocationResourcePermits().stopClaim(parsed.data);
        response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(result));
      } catch (error) { response.writeHead(error instanceof PermitRecoveryConflict ? 409 : 503, { "content-type": "application/json" }); response.end(JSON.stringify({ code: "RECOVERY_UNCONFIRMED" })); }
      return true;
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
    return await attachments.handle(request, response) || await conversations.handle(request, response, context) || await worker?.handle(request, response) || false;
  },
  onStop: async () => {
    if (attachmentCleanup) { clearInterval(attachmentCleanup); attachmentCleanup = undefined; }
    try { await executor.stop(); await worker?.stop(); }
    catch (error) { executor.resume(); throw error; }
    await Promise.all([discovery.close(), settingsDiscovery.close()]);
    await conversations.stop();
  },
  canIdle: () => (worker?.activeCount() ?? 0) === 0 && executor.activeCount() === 0,
  inboxHeads: conversations.inboxHeads,
  inboxRange: conversations.inboxRange,
  inspectImpact: async () => {
    const [calls, conversations] = await Promise.all([worker?.inspectImpact() ?? { workspaces: [], activeCalls: 0, unknownCalls: 0 }, executor.inspectImpact()]);
    const workspaces = new Map<string, { path: string; activeCalls: number; unknownCalls: number }>();
    for (const item of [...calls.workspaces, ...conversations.workspaces]) { const previous = workspaces.get(item.path); workspaces.set(item.path, previous ? { path: item.path, activeCalls: previous.activeCalls + item.activeCalls, unknownCalls: previous.unknownCalls + item.unknownCalls } : item); }
    return { workspaces: [...workspaces.values()], activeCalls: calls.activeCalls + conversations.activeCalls, unknownCalls: calls.unknownCalls + conversations.unknownCalls };
  },
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => { void service.close().catch(() => { process.exitCode = 1; }); });
}
await service.closed;
