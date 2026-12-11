import { isRecord } from "../http-utils.js";

export function lifecycleStatusCode(status: "running" | "succeeded" | "failed" | "conflict"): number {
  if (status === "succeeded") {
    return 200;
  }
  return status === "conflict" ? 409 : 422;
}

export function rejectGlobalResourceScopeBody(body: unknown, resource: "agent" | "workflow" | "preset"): void {
  if (!isRecord(body)) {
    return;
  }
  if (Object.hasOwn(body, "scope") || Object.hasOwn(body, "project_dir")) {
    throw new Error(`${resource} scope is not supported; resources are global user-level entries`);
  }
}

export function rejectGlobalResourceScopeQuery(searchParams: URLSearchParams, resource: "agent" | "workflow" | "preset"): void {
  if (searchParams.has("scope") || searchParams.has("project_dir")) {
    throw new Error(`${resource} scope is not supported; resources are global user-level entries`);
  }
}
