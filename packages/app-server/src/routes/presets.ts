import { readJsonBody, requireMethod, sendJson } from "../http-utils.js";
import {
  readStudioPresetLifecycleOperation,
  runStudioPresetLifecycleOperation,
  type StudioPresetCreateRequest,
  type StudioPresetUpdateRequest,
} from "../preset-lifecycle.js";
import { lifecycleStatusCode, rejectGlobalResourceScopeBody, rejectGlobalResourceScopeQuery } from "./resource-scope.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handlePresetRoutes({ request, response, url, options }: RouteContext): RouteResult {
  const cwd = options.cwd;
  if (url.pathname === "/api/v1/presets") {
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    return readJsonBody(request)
      .then((body) => {
        rejectGlobalResourceScopeBody(body, "preset");
        return runStudioPresetLifecycleOperation({
          action: "create",
          create: body as StudioPresetCreateRequest,
        }, {
          cwd,
          ...(options.configPath ? { configPath: options.configPath } : {}),
        });
      })
      .then((operation) => {
        sendJson(response, lifecycleStatusCode(operation.status), operation);
      })
      .catch((error) => {
        sendJson(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  const presetMatch = url.pathname.match(/^\/api\/v1\/presets\/([^/]+)$/);
  if (presetMatch) {
    const presetId = decodeURIComponent(presetMatch[1]);
    if (request.method === "DELETE") {
      try {
        rejectGlobalResourceScopeQuery(url.searchParams, "preset");
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      return runStudioPresetLifecycleOperation({
        action: "delete",
        presetId,
      }, {
        cwd,
        ...(options.configPath ? { configPath: options.configPath } : {}),
      })
        .then((operation) => {
          sendJson(response, lifecycleStatusCode(operation.status), operation);
        })
        .catch((error) => {
          sendJson(response, 400, {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    if (!requireMethod(request, response, "PUT")) {
      return;
    }
    return readJsonBody(request)
      .then((body) => {
        rejectGlobalResourceScopeBody(body, "preset");
        return runStudioPresetLifecycleOperation({
          action: "update",
          presetId,
          update: body as StudioPresetUpdateRequest,
        }, {
          cwd,
          ...(options.configPath ? { configPath: options.configPath } : {}),
        });
      })
      .then((operation) => {
        sendJson(response, lifecycleStatusCode(operation.status), operation);
      })
      .catch((error) => {
        sendJson(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  const presetOperationMatch = url.pathname.match(/^\/api\/v1\/presets\/operations\/([^/]+)$/);
  if (presetOperationMatch) {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    const operation = readStudioPresetLifecycleOperation(decodeURIComponent(presetOperationMatch[1]));
    if (!operation) {
      sendJson(response, 404, { error: "operation not found" });
      return;
    }
    sendJson(response, 200, operation);
    return;
  }
  return false;
}
