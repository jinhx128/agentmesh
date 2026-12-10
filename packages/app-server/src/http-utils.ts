import type { IncomingMessage, ServerResponse } from "node:http";

export function studioWorkspaceQueryOptions(searchParams: URLSearchParams): {
  scope?: "all" | "current" | "workspace";
  workspaceId?: string;
} {
  const scope = searchParams.get("scope");
  const workspaceId = searchParams.get("workspace_id") ?? undefined;
  return {
    ...(scope === "all" || scope === "current" || scope === "workspace" ? { scope } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export function rawRequestPathname(requestUrl: string): string {
  const stop = requestUrl.search(/[?#]/);
  return stop === -1 ? requestUrl : requestUrl.slice(0, stop);
}

export function requireMethod(
  request: IncomingMessage,
  response: ServerResponse,
  expected: string,
): boolean {
  if (request.method !== expected) {
    sendJson(response, 405, { error: "method not allowed" });
    return false;
  }
  return true;
}

export function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let content = "";
    request.setEncoding("utf-8");
    request.on("data", (chunk) => {
      content += chunk;
      if (content.length > 64 * 1024) {
        reject(new Error("request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(content || "{}"));
      } catch {
        reject(new Error("invalid JSON body"));
      }
    });
    request.on("error", reject);
  });
}

export function eventPageOptions(searchParams: URLSearchParams): {
  eventOffset?: number;
  eventLimit?: number;
} {
  return {
    ...optionalIntegerSearchParam(searchParams, "event_offset", "eventOffset"),
    ...optionalIntegerSearchParam(searchParams, "event_limit", "eventLimit"),
  };
}

function optionalIntegerSearchParam(
  searchParams: URLSearchParams,
  name: string,
  key: "eventOffset" | "eventLimit",
): { eventOffset?: number; eventLimit?: number } {
  const value = searchParams.get(name);
  if (value === null || value.trim().length === 0) {
    return {};
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? { [key]: parsed } : {};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  sendText(response, status, `${JSON.stringify(value, null, 2)}\n`, "application/json; charset=utf-8");
}

export function sendText(
  response: ServerResponse,
  status: number,
  content: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    ...extraHeaders,
  });
  response.end(content);
}
