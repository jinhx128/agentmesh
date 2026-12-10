import { InvocationResourcePermits, PermitRecoveryInput, PermitRecoveryConflict, PermitStopInput } from "@agentmesh/runtime/src/invocations/resource-permits.js";
import { readJsonBody, requireMethod, sendJson } from "../http-utils.js";
import type { RouteContext, RouteResult } from "./context.js";

export function handleRecoveryRoutes({ request, response, url, options }: RouteContext): RouteResult {
  if (url.pathname === "/api/recovery/permits" || url.pathname === "/api/recovery/permits/release" || url.pathname === "/api/recovery/permits/stop") {
    if (!options.authToken) { sendJson(response, 403, { error: "恢复操作需要认证的本地用户" }); return; }
    if (url.pathname.endsWith("/release") || url.pathname.endsWith("/stop")) {
      if (!requireMethod(request, response, "POST")) return;
      return readJsonBody(request).then(body => {
        if (url.pathname.endsWith("/stop")) {
          const input = PermitStopInput.safeParse(body);
          if (!input.success) { sendJson(response, 400, { error: "停止请求字段无效" }); return; }
          return new InvocationResourcePermits().stopClaim(input.data).then(result => { sendJson(response, 200, result); }, error => { sendJson(response, error instanceof PermitRecoveryConflict ? 409 : 503, { error: error instanceof PermitRecoveryConflict ? error.message : "停止结果暂未确认，请刷新后核对" }); });
        }
        const input = PermitRecoveryInput.safeParse(body);
        if (!input.success) { sendJson(response, 400, { error: "恢复请求字段无效" }); return; }
        return new InvocationResourcePermits().recoverClaim(input.data).then(result => { sendJson(response, 200, result); }, error => { sendJson(response, error instanceof PermitRecoveryConflict ? 409 : 503, { error: error instanceof PermitRecoveryConflict ? error.message : "恢复结果暂未确认，请保留原请求并重试核对" }); });
      });
    }
    if (!requireMethod(request, response, "GET")) return;
    return options.discovery.read("permitRecovery", {}).then(view => { sendJson(response, 200, view); });
  }
  return false;
}
