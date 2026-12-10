import { requireMethod, sendJson } from "../http-utils.js";
import type { RouteContext, RouteResult } from "./context.js";

/** Runs before user authorization: the endpoint uses its scoped member credential. */
export function handleRoomMemberCommandRoute({ request, response, url, options }: RouteContext): RouteResult {
  // This one endpoint uses its scoped member credential, never the Studio
  // user's bearer/cookie. Local-host checks above still apply.
  if (/^\/api\/rooms\/[A-Za-z0-9_-]+\/member-commands$/.test(url.pathname)) {
    if (!options.rooms) { sendJson(response, 404, { error: "Legacy room routes are unavailable." }); return; }
    return options.rooms.handle(request, response, url);
  }
  return false;
}

export function handleLegacyRoomRoutes({ request, response, url, options }: RouteContext): RouteResult {
  if (url.pathname === "/api/rooms/server-info") {
    if (!requireMethod(request, response, "GET")) return;
    sendJson(response, 200, { schemaVersion: 1, id: options.roomServerId() }); return;
  }
  if (url.pathname === "/api/rooms" || url.pathname.startsWith("/api/rooms/")) {
    if (!options.rooms) { sendJson(response, 404, { error: "Legacy room routes are unavailable." }); return; }
    return options.rooms.handle(request, response, url);
  }
  return false;
}
