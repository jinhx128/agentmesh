import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { publishRoomServer, type PublishedRoomServer } from "@agentmesh/runtime/src/rooms/server-discovery.js";
import type { StudioMutationOptions } from "./mutations.js";
import type { StudioIntegrationOptions } from "./integrations.js";
import { StudioRooms, type StudioRoomOptions } from "./rooms.js";
import { StudioDiscovery, StudioDiscoveryError } from "./discovery.js";
import { rawRequestPathname, sendJson } from "./http-utils.js";
import { authorizeRequest, enforceLocalRequestBoundary, sendCorsPreflight } from "./request-guard.js";
import type { RouteContext, RouteHandler, StudioRequestHandlerOptions } from "./routes/context.js";
import { handleActivityRoutes } from "./routes/activity.js";
import { handleAgentRoutes } from "./routes/agents.js";
import { handleFrontendEntryRoute, handleStaticAssetRoutes } from "./routes/static.js";
import { handleLegacyRoomRoutes, handleRoomMemberCommandRoute } from "./routes/legacy-rooms.js";
import { handlePresetRoutes } from "./routes/presets.js";
import { handleRecoveryRoutes } from "./routes/recovery.js";
import { handleReviewerSessionRoutes } from "./routes/reviewer-sessions.js";
import { handleSystemRoutes } from "./routes/system.js";
import { handleWorkflowRoutes } from "./routes/workflows.js";

export type { StudioRequestHandlerOptions } from "./routes/context.js";

export interface StudioServerOptions {
  cwd?: string;
  configPath?: string;
  authToken?: string;
  roomDiscoveryDirectory?: string;
  allowUnauthenticatedBootstrap?: boolean;
  assetDir?: string;
  entrypoint?: string;
  integrations?: StudioIntegrationOptions;
  workspaceRegistryPath?: string;
  rooms?: StudioRoomOptions;
}

export interface StartedStudioServer {
  server: Server;
  url: string;
}

export function createStudioServer(options: StudioServerOptions = {}): Server {
  const cwd = options.cwd ?? process.cwd();
  const configPath = options.configPath;
  const entrypoint = options.entrypoint ?? "cli";
  const mutationOptions: StudioMutationOptions = {
    cwd,
    entrypoint,
    ...(options.configPath ? { configPath: options.configPath } : {}),
  };
  const assetDir = options.assetDir;
  // The first page concurrently requests runs, calls, agents, settings and the
  // catalog, plus room discovery/config. Keep those reads bounded without
  // rejecting a healthy initial page as busy.
  const discovery = new StudioDiscovery({ maxWorkers: 8 });
  let published: PublishedRoomServer | undefined;
  const rooms = new StudioRooms(cwd, { registryPath: options.workspaceRegistryPath, ...options.rooms, configPath, memberCredentialsEnabled: Boolean(options.authToken) }, discovery);
  const onError = (response: ServerResponse, error: unknown) => {
    if (response.headersSent) { response.end(); return; }
    sendJson(response, error instanceof StudioDiscoveryError ? 503 : 500, { ...(error instanceof StudioDiscoveryError ? { code: error.code } : {}), error: error instanceof Error ? error.message : String(error) });
  };
  const server = createServer((request, response) => {
    try {
      void Promise.resolve(handleStudioRequest(request, response, {
        cwd,
        configPath,
        mutationOptions,
        authToken: options.authToken,
        allowUnauthenticatedBootstrap: options.allowUnauthenticatedBootstrap,
        assetDir,
        entrypoint,
        integrations: options.integrations,
        workspaceRegistryPath: options.workspaceRegistryPath,
        rooms,
        discovery,
        roomServerId: () => published?.id ?? null,
      })).catch(error => onError(response, error));
    } catch (error) {
      onError(response, error);
    }
  });
  server.once("listening", () => {
    const address = server.address();
    if (options.authToken && address && typeof address !== "string" && ["127.0.0.1", "::1"].includes(address.address)) {
      try { published = publishRoomServer({ workspace: cwd, url: `http://${address.address === "::1" ? "[::1]" : address.address}:${address.port}`, token: options.authToken, directory: options.roomDiscoveryDirectory }); }
      catch { /* Explicit URL access remains available; discovery fails closed. */ }
    }
    rooms.start();
  });
  const close = server.close.bind(server);
  server.close = (callback?: (err?: Error) => void) => {
    published?.close(); published = undefined;
    void rooms.close().finally(() => close(callback));
    return server;
  };
  return server;
}

export function startStudioServer(options: StudioServerOptions & {
  host?: string;
  port?: number;
} = {}): Promise<StartedStudioServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4777;
  const server = createStudioServer({
    cwd: options.cwd,
    configPath: options.configPath,
    authToken: options.authToken,
    roomDiscoveryDirectory: options.roomDiscoveryDirectory,
    allowUnauthenticatedBootstrap: options.allowUnauthenticatedBootstrap,
    assetDir: options.assetDir,
    entrypoint: options.entrypoint,
    integrations: options.integrations,
    workspaceRegistryPath: options.workspaceRegistryPath,
    rooms: options.rooms,
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const address = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://${address.address}:${address.port}`,
      });
    });
  });
}

/** Routes that require the Studio user's credential. Their paths are disjoint, so order is not significant. */
const AUTHORIZED_ROUTES: RouteHandler[] = [
  handleRecoveryRoutes,
  handleLegacyRoomRoutes,
  handleSystemRoutes,
  handleStaticAssetRoutes,
  handleActivityRoutes,
  handleAgentRoutes,
  handleReviewerSessionRoutes,
  handleWorkflowRoutes,
  handlePresetRoutes,
];

export function handleStudioRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: StudioRequestHandlerOptions,
): Promise<void> | void {
  const url = new URL(request.url ?? "/", "http://studio.local");
  if (!enforceLocalRequestBoundary(request, response)) {
    return;
  }
  if (request.method === "OPTIONS") {
    sendCorsPreflight(response, request);
    return;
  }
  const context: RouteContext = { request, response, url, rawPathname: rawRequestPathname(request.url ?? "/"), options };
  // The frontend entry authorizes itself (it also accepts the launch token in the query),
  // and member commands use their scoped member credential, never the Studio user's.
  // Local-host checks above still apply to both.
  for (const route of [handleFrontendEntryRoute, handleRoomMemberCommandRoute]) {
    const handled = route(context);
    if (handled !== false) {
      return handled;
    }
  }
  if (!options.authorized && !authorizeRequest(request, response, options.authToken)) {
    return;
  }
  for (const route of AUTHORIZED_ROUTES) {
    const handled = route(context);
    if (handled !== false) {
      return handled;
    }
  }
  sendJson(response, 404, { error: "not found" });
}
