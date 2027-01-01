import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { StudioMutationOptions } from "./mutations.js";
import type { StudioIntegrationOptions } from "./integrations.js";
import { StudioDiscovery, StudioDiscoveryError } from "./discovery.js";
import { rawRequestPathname, sendJson } from "./http-utils.js";
import { authorizeRequest, enforceLocalRequestBoundary, sendCorsPreflight } from "./request-guard.js";
import type { RouteContext, RouteHandler, StudioRequestHandlerOptions } from "./routes/context.js";
import { handleActivityRoutes } from "./routes/activity.js";
import { handleAgentRoutes } from "./routes/agents.js";
import { handleFrontendEntryRoute, handleStaticAssetRoutes } from "./routes/static.js";
import { handleRecoveryRoutes } from "./routes/recovery.js";
import { handleReviewerSessionRoutes } from "./routes/reviewer-sessions.js";
import { handleSystemRoutes } from "./routes/system.js";
import { handleWorkflowRoutes } from "./routes/workflows.js";

export type { StudioRequestHandlerOptions } from "./routes/context.js";

export interface StudioServerOptions {
  cwd?: string;
  configPath?: string;
  authToken?: string;
  allowUnauthenticatedBootstrap?: boolean;
  assetDir?: string;
  entrypoint?: string;
  integrations?: StudioIntegrationOptions;
  workspaceRegistryPath?: string;
  generalSettingsPath?: string;
  activityAuthorityRoot?: string;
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
  // catalog. Keep those reads bounded without rejecting a healthy initial page as busy.
  const discovery = new StudioDiscovery({ maxWorkers: 8 });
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
        generalSettingsPath: options.generalSettingsPath,
        activityAuthorityRoot: options.activityAuthorityRoot,
        discovery,
      })).catch(error => onError(response, error));
    } catch (error) {
      onError(response, error);
    }
  });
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
    allowUnauthenticatedBootstrap: options.allowUnauthenticatedBootstrap,
    assetDir: options.assetDir,
    entrypoint: options.entrypoint,
    integrations: options.integrations,
    workspaceRegistryPath: options.workspaceRegistryPath,
    generalSettingsPath: options.generalSettingsPath,
    activityAuthorityRoot: options.activityAuthorityRoot,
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
  handleSystemRoutes,
  handleStaticAssetRoutes,
  handleActivityRoutes,
  handleAgentRoutes,
  handleReviewerSessionRoutes,
  handleWorkflowRoutes,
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
  // The frontend entry authorizes itself (it also accepts the launch token in the query).
  // Local-host checks above still apply.
  const handled = handleFrontendEntryRoute(context);
  if (handled !== false) {
    return handled;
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
