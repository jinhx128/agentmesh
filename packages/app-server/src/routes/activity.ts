import { deleteStudioActivity, isStudioActivityDeletionError } from "../activity-deletion.js";
import {
  isInvalidStudioCallIdError,
  isMissingStudioCallError,
  readStudioCall,
} from "../calls-browser.js";
import { eventPageOptions, readJsonBody, requireMethod, sendJson, studioWorkspaceQueryOptions } from "../http-utils.js";
import { runStudioMutation, type StudioMutationRequest } from "../mutations.js";
import {
  isInvalidStudioRunIdError,
  isMissingStudioArtifactError,
  isMissingStudioRunError,
  readStudioArtifactPreview,
  readStudioRun,
} from "../packet-browser.js";
import { listReviewerSessionSummaries } from "@agentmesh/runtime/src/reviewer-sessions/registry.js";
import type { ReviewerSessionSummary } from "@agentmesh/sdk";
import type { RouteContext, RouteResult } from "./context.js";

export function handleActivityRoutes({ request, response, url, rawPathname, options }: RouteContext): RouteResult {
  const cwd = options.cwd;
  if (url.pathname === "/api/runs") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    return options.discovery.read("runs", {
      cwd,
      registryPath: options.workspaceRegistryPath,
      reviewerSessions: studioReviewerSessionMetadata(),
      ...studioWorkspaceQueryOptions(url.searchParams),
    }).then(index => { sendJson(response, 200, index); });
  }
  if (url.pathname === "/api/calls") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    return options.discovery.read("calls", {
      cwd,
      registryPath: options.workspaceRegistryPath,
      ...studioWorkspaceQueryOptions(url.searchParams),
    }).then(index => { sendJson(response, 200, index); });
  }
  const runMatch = rawPathname.match(/^\/api\/runs\/([^/]+)$/);
  if (runMatch) {
    let runId: string;
    try {
      runId = decodeURIComponent(runMatch[1]);
    } catch {
      sendJson(response, 400, { error: "invalid run id" });
      return;
    }
    if (request.method === "DELETE") {
      try {
        sendJson(response, 200, deleteStudioActivity("run", runId, {
          cwd,
          ...studioWorkspaceQueryOptions(url.searchParams),
        }));
      } catch (error) {
        if (isStudioActivityDeletionError(error)) {
          sendJson(response, error.status, { error: error.message });
          return;
        }
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    try {
      sendJson(response, 200, readStudioRun(runId, {
        cwd,
        reviewerSessions: studioReviewerSessionMetadata(),
        ...eventPageOptions(url.searchParams),
        ...studioWorkspaceQueryOptions(url.searchParams),
      }));
    } catch (error) {
      if (isInvalidStudioRunIdError(error)) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (isMissingStudioRunError(error)) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const callMatch = rawPathname.match(/^\/api\/calls\/([^/]+)$/);
  if (callMatch) {
    let callId: string;
    try {
      callId = decodeURIComponent(callMatch[1]);
    } catch {
      sendJson(response, 400, { error: "invalid call id" });
      return;
    }
    if (request.method === "DELETE") {
      try {
        sendJson(response, 200, deleteStudioActivity("call", callId, {
          cwd,
          ...studioWorkspaceQueryOptions(url.searchParams),
        }));
      } catch (error) {
        if (isStudioActivityDeletionError(error)) {
          sendJson(response, error.status, { error: error.message });
          return;
        }
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    try {
      sendJson(response, 200, readStudioCall(callId, {
        cwd,
        ...studioWorkspaceQueryOptions(url.searchParams),
        full: url.searchParams.get("full") === "1",
      }));
    } catch (error) {
      if (isInvalidStudioCallIdError(error)) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (isMissingStudioCallError(error)) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  const artifactMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)$/);
  if (artifactMatch) {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    try {
      sendJson(
        response,
        200,
        readStudioArtifactPreview(
          decodeURIComponent(artifactMatch[1]),
          decodeURIComponent(artifactMatch[2]),
          {
            cwd,
            ...studioWorkspaceQueryOptions(url.searchParams),
          },
        ),
      );
    } catch (error) {
      if (isInvalidStudioRunIdError(error)) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      if (isMissingStudioRunError(error) || isMissingStudioArtifactError(error)) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (url.pathname === "/api/mutations") {
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    return readJsonBody(request)
      .then((body) =>
        runStudioMutation(body as StudioMutationRequest, options.mutationOptions),
      )
      .then((result) => {
        sendJson(response, mutationStatusCode(result), result);
      })
      .catch((error) => {
        sendJson(response, 400, {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  return false;
}

function studioReviewerSessionMetadata(): Array<Omit<ReviewerSessionSummary, "hermetic">> {
  const result = listReviewerSessionSummaries();
  if (result.status !== "ok") {
    return [];
  }
  return result.sessions.flatMap((session) => {
    if (!session.host || !session.reviewer || !session.mode) {
      return [];
    }
    return [{
      session_ref: session.session_ref,
      host_kind: session.host,
      agent_id: session.reviewer,
      mode: session.mode,
      last_used_at: session.last_used_at,
      expires_at: session.expires_at,
    }];
  });
}

function mutationStatusCode(result: { exit_code: number | null; error_code?: string }): number {
  if (result.exit_code === 0) {
    return 200;
  }
  return result.error_code === "run_locked" ? 423 : 409;
}
