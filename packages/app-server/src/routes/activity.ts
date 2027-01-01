import { readJsonBody, requireMethod, sendJson } from "../http-utils.js";
import { runStudioMutation, type StudioMutationRequest } from "../mutations.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handleActivityRoutes({ request, response, url, options }: RouteContext): RouteResult {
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

function mutationStatusCode(result: { exit_code: number | null; error_code?: string }): number {
  if (result.exit_code === 0) {
    return 200;
  }
  return result.error_code === "run_locked" ? 423 : 409;
}
