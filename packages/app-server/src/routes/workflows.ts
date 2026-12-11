import { readJsonBody, requireMethod, sendJson } from "../http-utils.js";
import {
  readStudioWorkflowLifecycleOperation,
  runStudioWorkflowLifecycleOperation,
  type StudioWorkflowCreateRequest,
  type StudioWorkflowUpdateRequest,
} from "../workflow-lifecycle.js";
import { lifecycleStatusCode, rejectGlobalResourceScopeBody, rejectGlobalResourceScopeQuery } from "./resource-scope.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handleWorkflowRoutes({ request, response, url, options }: RouteContext): RouteResult {
  const cwd = options.cwd;
  if (url.pathname === "/api/v1/workflows") {
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    return readJsonBody(request)
      .then((body) => {
        rejectGlobalResourceScopeBody(body, "workflow");
        return runStudioWorkflowLifecycleOperation({
          action: "create",
          create: body as StudioWorkflowCreateRequest,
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
  const workflowMatch = url.pathname.match(/^\/api\/v1\/workflows\/([^/]+)$/);
  if (workflowMatch) {
    const workflowId = decodeURIComponent(workflowMatch[1]);
    if (request.method === "DELETE") {
      try {
        rejectGlobalResourceScopeQuery(url.searchParams, "workflow");
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      return runStudioWorkflowLifecycleOperation({
        action: "delete",
        workflowId,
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
        rejectGlobalResourceScopeBody(body, "workflow");
        return runStudioWorkflowLifecycleOperation({
          action: "update",
          workflowId,
          update: body as StudioWorkflowUpdateRequest,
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
  const workflowOperationMatch = url.pathname.match(/^\/api\/v1\/workflows\/operations\/([^/]+)$/);
  if (workflowOperationMatch) {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    const operation = readStudioWorkflowLifecycleOperation(decodeURIComponent(workflowOperationMatch[1]));
    if (!operation) {
      sendJson(response, 404, { error: "operation not found" });
      return;
    }
    sendJson(response, 200, operation);
    return;
  }
  return false;
}
