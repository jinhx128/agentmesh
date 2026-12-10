import type { IncomingMessage, ServerResponse } from "node:http";
import type { StudioMutationOptions } from "../mutations.js";
import type { StudioIntegrationOptions } from "../integrations.js";
import type { StudioRooms } from "../rooms.js";
import type { StudioDiscovery } from "../discovery.js";

export interface StudioRequestHandlerOptions {
  cwd: string;
  configPath?: string;
  mutationOptions: StudioMutationOptions;
  /** The caller has already completed its own authenticated transport boundary. */
  authorized?: boolean;
  authToken?: string;
  allowUnauthenticatedBootstrap?: boolean;
  assetDir?: string;
  entrypoint: string;
  integrations?: StudioIntegrationOptions;
  workspaceRegistryPath?: string;
  rooms?: StudioRooms;
  discovery: StudioDiscovery;
  roomServerId: () => string | null;
}

export interface RouteContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  /** Pathname before URL normalisation, for routes that must see encoded segments. */
  rawPathname: string;
  options: StudioRequestHandlerOptions;
}

/** `false` means the route did not match; anything else means it handled the request. */
export type RouteResult = false | void | Promise<void>;
export type RouteHandler = (context: RouteContext) => RouteResult;
