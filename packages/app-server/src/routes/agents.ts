import {
  readStudioAgent,
  readStudioAgentLifecycleOperation,
  readStudioAgentModels,
  runStudioAgentLifecycleOperation,
  type StudioAgentCreateRequest,
  type StudioAgentUpdateRequest,
} from "../agent-lifecycle.js";
import { isRecord, readJsonBody, requireMethod, sendJson } from "../http-utils.js";
import { listStudioRuns, readStudioRun } from "../packet-browser.js";
import { lifecycleStatusCode, rejectGlobalResourceScopeBody, rejectGlobalResourceScopeQuery } from "./resource-scope.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handleAgentRoutes({ request, response, url, options }: RouteContext): RouteResult {
  const cwd = options.cwd;
  if (url.pathname === "/api/v1/agents") {
    if (request.method === "GET") {
      return options.discovery.read("agents", {
        cwd,
        ...(options.configPath ? { configPath: options.configPath } : {}),
      }).then(agents => { sendJson(response, 200, agents); });
    }
    if (request.method === "POST") {
      return readJsonBody(request)
        .then((body) => {
          rejectGlobalResourceScopeBody(body, "agent");
          return runStudioAgentLifecycleOperation({
            action: "create",
            create: body as StudioAgentCreateRequest,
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
    sendJson(response, 405, { error: "method not allowed" });
    return;
  }
  if (url.pathname === "/api/v1/agents/models") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    const adapter = url.searchParams.get("adapter")?.trim();
    if (!adapter) {
      sendJson(response, 400, { error: "adapter is required" });
      return;
    }
    if (adapter === "antigravity-cli" || adapter === "antigravity") {
      return options.discovery.read("conversationToolModels", { toolId: "antigravity-cli" }).then(catalog => {
        sendJson(response, 200, { adapter_id: catalog.toolId, status: catalog.models.length ? "discovered" : "unsupported", source: catalog.models.length ? "adapter-cli" : "unsupported",
          models: catalog.models, modelReasoningEfforts: catalog.modelReasoningEfforts, ...(catalog.diagnostic ? { reason: catalog.diagnostic } : {}) });
      });
    }
    sendJson(response, 200, readStudioAgentModels(adapter, { cwd }));
    return;
  }
  const agentOperationMatch = url.pathname.match(/^\/api\/v1\/agents\/operations\/([^/]+)$/);
  if (agentOperationMatch) {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    const operation = readStudioAgentLifecycleOperation(decodeURIComponent(agentOperationMatch[1]));
    if (!operation) {
      sendJson(response, 404, { error: "operation not found" });
      return;
    }
    sendJson(response, 200, operation);
    return;
  }
  const agentActionMatch = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/(enable|disable)$/);
  if (agentActionMatch) {
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    return readJsonBody(request)
      .then((body) => {
        rejectGlobalResourceScopeBody(body, "agent");
        return runStudioAgentLifecycleOperation({
          action: agentActionMatch[2] as "enable" | "disable",
          agentId: decodeURIComponent(agentActionMatch[1]),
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
  const agentMatch = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)$/);
  if (agentMatch) {
    if (request.method === "GET") {
      try {
        sendJson(response, 200, readStudioAgent(decodeURIComponent(agentMatch[1]), {
          cwd,
          ...(options.configPath ? { configPath: options.configPath } : {}),
        }));
      } catch (error) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (request.method === "DELETE") {
      try {
        rejectGlobalResourceScopeQuery(url.searchParams, "agent");
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      const agentId = decodeURIComponent(agentMatch[1]);
      const refusal = activeAgentDeletionRefusal(agentId, cwd);
      if (refusal) {
        sendJson(response, 409, { error: refusal });
        return;
      }
      return runStudioAgentLifecycleOperation({
        action: "delete",
        agentId,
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
    if (request.method === "PUT") {
      const agentId = decodeURIComponent(agentMatch[1]);
      return readJsonBody(request)
        .then((body) => {
          rejectGlobalResourceScopeBody(body, "agent");
          return runStudioAgentLifecycleOperation({
            action: "update",
            agentId,
            update: body as StudioAgentUpdateRequest,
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
    sendJson(response, 405, { error: "method not allowed" });
    return;
  }
  return false;
}

function activeAgentDeletionRefusal(agentId: string, cwd: string): string | undefined {
  for (const run of listStudioRuns({ cwd, scope: "current" })) {
    if (!["pending", "running", "awaiting_current"].includes(run.run_status)) {
      continue;
    }
    try {
      const detail = readStudioRun(run.run_id, { cwd, eventLimit: 0 });
      if (summaryReferencesAgent(detail.summary, agentId)) {
        return `agent ${agentId} is assigned to active run ${run.run_id}; stop or finish that run before deleting the agent`;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function summaryReferencesAgent(summary: unknown, agentId: string): boolean {
  if (!isRecord(summary)) {
    return false;
  }
  const assignments = summary.stage_assignments;
  if (isRecord(assignments)) {
    for (const value of Object.values(assignments)) {
      if (Array.isArray(value) && value.includes(agentId)) {
        return true;
      }
    }
  }
  return false;
}
