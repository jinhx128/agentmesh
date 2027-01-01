import type { IncomingMessage, ServerResponse } from "node:http";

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
