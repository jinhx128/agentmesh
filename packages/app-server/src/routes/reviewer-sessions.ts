import { closeReviewerSessionReference, purgeReviewerSessions } from "@agentmesh/runtime/src/reviewer-sessions/registry.js";
import { requireMethod, sendJson } from "../http-utils.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handleReviewerSessionRoutes({ request, response, url, rawPathname }: RouteContext): RouteResult {
  if (url.pathname === "/api/v1/reviewer-sessions/purge-expired") {
    if (!requireMethod(request, response, "POST")) {
      return;
    }
    const result = purgeReviewerSessions();
    if (result.status === "unavailable") {
      sendJson(response, 503, { error: result.diagnostic });
      return;
    }
    sendJson(response, 200, {
      schema_version: 1,
      status: "purged",
      removed: result.removed,
    });
    return;
  }
  const reviewerSessionMatch = rawPathname.match(/^\/api\/v1\/reviewer-sessions\/([^/]+)$/);
  if (reviewerSessionMatch) {
    if (!requireMethod(request, response, "DELETE")) {
      return;
    }
    let sessionRef: string;
    try {
      sessionRef = decodeURIComponent(reviewerSessionMatch[1]);
    } catch {
      sendJson(response, 400, { error: "invalid reviewer session reference" });
      return;
    }
    const result = closeReviewerSessionReference(sessionRef);
    if (result.status === "closed") {
      sendJson(response, 200, {
        schema_version: 1,
        status: "closed",
        closed: result.closed,
      });
      return;
    }
    if (result.status === "not_found") {
      sendJson(response, 404, { error: "reviewer session not found" });
      return;
    }
    if (result.status === "ambiguous" || result.status === "conflict") {
      sendJson(response, 409, { error: "reviewer session state changed; refresh and retry" });
      return;
    }
    sendJson(response, 503, { error: result.diagnostic });
    return;
  }
  return false;
}
