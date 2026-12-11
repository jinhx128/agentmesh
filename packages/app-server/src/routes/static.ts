import { STUDIO_CSS, STUDIO_HTML, STUDIO_JS } from "../assets.js";
import { sendBuiltStudioAsset } from "../built-assets.js";
import { requireMethod, sendJson, sendText } from "../http-utils.js";
import { authorizeRequest, studioInitialHeaders } from "../request-guard.js";
import type { RouteContext, RouteResult } from "./context.js";

/** `/` is served before the authenticated API surface; it accepts the launch token in the query. */
export function handleFrontendEntryRoute({ request, response, url, options }: RouteContext): RouteResult {
  if (url.pathname === "/") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    if (!authorizeRequest(request, response, options.authToken, { allowQueryToken: true })) {
      return;
    }
    const initialHeaders = studioInitialHeaders(options.authToken);
    if (options.assetDir) {
      if (sendBuiltStudioAsset(response, options.assetDir, "/index.html", initialHeaders)) {
        return;
      }
      sendText(
        response,
        500,
        `AgentMesh frontend assets were not found at ${options.assetDir}. Run npm run build:studio-frontend before starting agentmesh studio.\n`,
        "text/plain; charset=utf-8",
        initialHeaders,
      );
      return;
    }
    sendText(response, 200, STUDIO_HTML, "text/html; charset=utf-8", initialHeaders);
    return;
  }
  return false;
}

export function handleStaticAssetRoutes({ request, response, url, options }: RouteContext): RouteResult {
  if (url.pathname === "/style.css") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    sendText(response, 200, STUDIO_CSS, "text/css; charset=utf-8");
    return;
  }
  if (url.pathname === "/studio.js") {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    sendText(response, 200, STUDIO_JS, "text/javascript; charset=utf-8");
    return;
  }
  if (options.assetDir && (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/brand/"))) {
    if (!requireMethod(request, response, "GET")) {
      return;
    }
    if (sendBuiltStudioAsset(response, options.assetDir, url.pathname)) {
      return;
    }
    sendJson(response, 404, { error: "not found" });
    return;
  }
  return false;
}
