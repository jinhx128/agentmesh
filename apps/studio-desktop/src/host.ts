import { randomBytes } from "node:crypto";
import type { Server } from "node:http";

import {
  startDesktopRuntimeProxy,
  type DesktopRuntimeIdentity,
  type DesktopRuntimeImpact,
  type DesktopRuntimeStopResult,
} from "@agentmesh/app-server/src/desktop-runtime.js";
import { defaultBundledStudioAssetDir } from "./options.js";

export interface StartStudioDesktopHostOptions {
  host?: "127.0.0.1";
  port: number;
  workspace: string;
  assetDir?: string;
  token?: string;
  runtimeDirectory?: string;
  dockBadge?: { cursorFile: string; display: (unread: number) => void; attention?: (notice: { workspaceId: string; conversationId: string; id: string; title: string; body: string }) => void };
}

export interface StartedStudioDesktopHost {
  server: Server;
  serverUrl: string;
  webviewUrl: string;
  token: string;
  workspace: string;
  assetDir: string;
  stop: () => Promise<void>;
  setVisible(visible: boolean): Promise<void>;
  inspectImpact(): Promise<DesktopRuntimeImpact>;
  stopRuntime(expected: DesktopRuntimeIdentity): Promise<DesktopRuntimeStopResult>;
  readonly runtimeInstanceId: string;
}

export interface StudioDesktopLaunchEvent {
  schema_version: 1;
  event: "agentmesh_studio_ready";
  server_url: string;
  webview_url: string;
  workspace: string;
}

export async function startStudioDesktopHost(
  options: StartStudioDesktopHostOptions,
): Promise<StartedStudioDesktopHost> {
  const host = options.host ?? "127.0.0.1";
  const token = options.token ?? generateLaunchToken();
  const assetDir = options.assetDir ?? defaultBundledStudioAssetDir();
  let started: Awaited<ReturnType<typeof startDesktopRuntimeProxy>>;
  try {
    started = await startDesktopRuntimeProxy({
      host,
      port: options.port,
      workspace: options.workspace,
      authToken: token,
      assetDir,
      runtimeDirectory: options.runtimeDirectory,
      dockBadge: options.dockBadge,
      exitOnRestart: true,
      desktopApp: true,
    });
  } catch (error) {
    throw new Error(
      `Unable to start AgentMesh App Server on ${host}:${options.port}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  return {
    server: started.server,
    serverUrl: started.url,
    webviewUrl: `${started.url}/`,
    token,
    workspace: options.workspace,
    assetDir,
    stop: () => started.close(),
    setVisible: visible => started.setVisible(visible),
    inspectImpact: () => started.inspectImpact(),
    stopRuntime: expected => started.stopRuntime(expected),
    get runtimeInstanceId() { return started.identity().instanceId; },
  };
}

export async function restartStudioDesktopHost(
  current: StartedStudioDesktopHost,
  options: StartStudioDesktopHostOptions,
): Promise<StartedStudioDesktopHost> {
  await current.stop();
  return startStudioDesktopHost(options);
}

export function redactStudioUrlForLog(url: string): string {
  return url.replace(/([?&]token=)[^&#]*/g, "$1<redacted>");
}

export function serializeStudioDesktopLaunchEvent(started: StartedStudioDesktopHost): string {
  const event: StudioDesktopLaunchEvent = {
    schema_version: 1,
    event: "agentmesh_studio_ready",
    server_url: started.serverUrl,
    webview_url: started.webviewUrl,
    workspace: started.workspace,
  };
  return JSON.stringify(event);
}

function generateLaunchToken(): string {
  return randomBytes(32).toString("base64url");
}
