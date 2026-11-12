import type { ConversationView, Receipt } from "@agentmesh/sdk";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";

export interface ConversationDeletionTarget {
  workspaceId: string;
  conversationId: string;
  title: string;
}

const route = (target: ConversationDeletionTarget, suffix = "") => `/api/v1/conversations/${encodeURIComponent(target.conversationId)}${suffix}?workspaceId=${encodeURIComponent(target.workspaceId)}`;

export function readDeletionSnapshot(client: StudioApiClient, target: ConversationDeletionTarget) {
  return client.getJson<ConversationView>(route(target));
}

// Keep both the request identity and CAS revision for an explicit network retry.
export function createDeletionAttempt(client: StudioApiClient, snapshot: ConversationView) {
  const target = { workspaceId: snapshot.workspaceId, conversationId: snapshot.id, title: snapshot.title };
  const body = {
    schemaVersion: 1, clientId: "desktop", requestId: crypto.randomUUID(),
    workspaceId: snapshot.workspaceId, conversationId: snapshot.id,
    expectedRevision: snapshot.revision, command: { kind: "delete" },
  };
  return () => client.postJson<Receipt>(route(target, "/commands"), body);
}

// A timeout or server/proxy failure may have lost a committed response.
export const deletionNeedsRefresh = (error: unknown) => error instanceof StudioApiError && error.kind === "http"
  && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408;
export const deletionTargetMissing = (error: unknown) => error instanceof StudioApiError && error.status === 404;

export function deletionErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "REVISION_CONFLICT") return "会话刚刚有变化，本次未删除。请刷新状态，核对后再确认。";
  if (code === "WAITING_RECONCILE") return "有调用的结束状态尚未确认。请到运行记录核对，确认结束后再刷新删除。";
  if (code === "EXECUTION_CHANGE_PENDING") return "执行配置正在切换，请稍后刷新状态再删除。";
  if (code === "CONVERSATION_DELETING") return "会话正在停止并删除，请刷新查看结果。";
  if (error instanceof StudioApiError && error.kind === "auth") return "连接授权已失效，请重新连接后再试。";
  if (deletionTargetMissing(error)) return "会话已不存在，请刷新会话列表。";
  if (deletionNeedsRefresh(error)) return "删除未完成，请刷新状态后重试。";
  return "未能确认删除结果。请检查连接，再点击“核对删除结果”；重试会使用同一请求。";
}
