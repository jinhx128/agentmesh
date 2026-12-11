import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson, sendText } from "./http-utils.js";

export function authorizeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  authToken?: string,
  options: { allowQueryToken?: boolean } = {},
): boolean {
  if (!authToken) {
    if (request.headers.authorization) {
      sendJson(response, 401, { error: "unauthorized" }); return false;
    }
    return true;
  }
  const provided = bearerToken(request.headers.authorization)
    ?? (options.allowQueryToken ? requestQueryToken(request.url) : undefined)
    ?? cookieToken(request.headers.cookie);
  if (provided === authToken) {
    return true;
  }
  sendJson(response, 401, { error: "unauthorized" });
  return false;
}

export function enforceLocalRequestBoundary(request: IncomingMessage, response: ServerResponse): boolean {
  const localHost = localHostFromHeader(request.headers.host);
  if (!localHost) {
    sendJson(response, 403, { error: "forbidden host" });
    return false;
  }
  const origin = originFromHeader(request.headers.origin);
  if (!origin) {
    sendJson(response, 403, { error: "forbidden origin" });
    return false;
  }
  if (origin !== "absent" && origin !== localHost.origin) {
    sendJson(response, 403, { error: "forbidden origin" });
    return false;
  }
  return true;
}

export function sendCorsPreflight(response: ServerResponse, request: IncomingMessage): void {
  const origin = originFromHeader(request.headers.origin);
  const headers: Record<string, string> = {};
  if (origin && origin !== "absent") {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-credentials"] = "true";
    headers["access-control-allow-methods"] = "GET,POST,PUT,DELETE,OPTIONS";
    headers["access-control-allow-headers"] = "authorization,content-type";
  }
  sendText(response, 204, "", "text/plain; charset=utf-8", headers);
}

function localHostFromHeader(value: string | undefined): { hostname: string; origin: string } | undefined {
  if (!value || value.trim().length === 0) {
    return undefined;
  }
  try {
    const url = new URL(`http://${value}`);
    if (!isLoopbackHostname(url.hostname)) {
      return undefined;
    }
    return {
      hostname: url.hostname,
      origin: url.origin,
    };
  } catch {
    return undefined;
  }
}

function originFromHeader(value: string | undefined): string | "absent" | undefined {
  if (value === undefined || value.trim().length === 0) {
    return "absent";
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}

function bearerToken(value: string | undefined): string | undefined {
  const prefix = "Bearer ";
  return value?.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

function cookieToken(value: string | undefined): string | undefined {
  const cookies = value?.split(";").map((cookie) => cookie.trim()) ?? [];
  const tokenCookie = cookies.find((cookie) => cookie.startsWith("agentmesh_studio_token="));
  if (!tokenCookie) {
    return undefined;
  }
  try {
    return decodeURIComponent(tokenCookie.slice("agentmesh_studio_token=".length));
  } catch {
    return undefined;
  }
}

function requestQueryToken(requestUrl: string | undefined): string | undefined {
  const url = new URL(requestUrl ?? "/", "http://studio.local");
  const token = url.searchParams.get("token")?.trim();
  return token && token.length > 0 ? token : undefined;
}

function authCookie(authToken: string | undefined): Record<string, string> {
  return authToken
    ? {
        "set-cookie": `agentmesh_studio_token=${encodeURIComponent(authToken)}; Path=/; HttpOnly; SameSite=Strict`,
      }
    : {};
}

export function studioInitialHeaders(authToken: string | undefined): Record<string, string> {
  return {
    ...authCookie(authToken),
    "referrer-policy": "no-referrer",
  };
}
