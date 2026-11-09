import type { ConversationView, Receipt } from "@agentmesh/sdk";
import { StudioApiError, type StudioApiClient } from "../../api/client.js";
import { shouldAutoResumeOnOpen } from "./model.js";

export interface ConversationMessagePage {
  messages: NonNullable<ConversationView["transport"]>["messages"];
  hasMore: boolean;
  nextBefore: number;
}

export function isRuntimeConnectionError(error: unknown): boolean {
  if (error instanceof StudioApiError && error.kind === "network") return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /Runtime connection unavailable|Desktop runtime operation unavailable|Desktop window is detached|无法连接本地 AgentMesh 服务|正在重新连接本地服务/.test(message);
}

export function errorAfterRuntimeRecovery(error: string | undefined): string | undefined {
  if (!isRuntimeConnectionError(error)) return error;
  return error?.includes("操作未收到确认") ? "刚才的操作未收到确认，请核对消息与会话状态后再试。" : undefined;
}

/** Reading the selected conversation expresses intent to resume a safe restart freeze. */
export async function refreshConversationConnection(client: StudioApiClient, workspaceId: string, conversationId: string, isCurrent: () => boolean) {
  const route = `/api/v1/conversations/${encodeURIComponent(conversationId)}?workspaceId=${encodeURIComponent(workspaceId)}`;
  const messages = `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages?workspaceId=${encodeURIComponent(workspaceId)}`;
  const read = async () => {
    const [conversation, history] = await Promise.all([client.getJson<ConversationView>(route), client.getJson<ConversationMessagePage>(messages)]);
    return { conversation, history };
  };
  let snapshot = await read();
  if (!isCurrent()) return undefined;
  if (shouldAutoResumeOnOpen(snapshot.conversation)) {
    const revision = snapshot.conversation.revision;
    try {
      await client.postJson<Receipt>(`/api/v1/conversations/${encodeURIComponent(conversationId)}/commands?workspaceId=${encodeURIComponent(workspaceId)}`, {
        schemaVersion: 1, clientId: "desktop", requestId: `auto-resume:${conversationId}:${revision}`,
        workspaceId, conversationId, expectedRevision: revision, command: { kind: "resume" },
      });
      snapshot = await read();
    } catch (error) {
      // Another client may have changed the revision; the next poll reads its
      // authoritative state before attempting recovery again.
      if (!(error instanceof StudioApiError && error.status === 409 && /REVISION_CONFLICT/.test(error.message))) throw error;
    }
  }
  return isCurrent() ? snapshot : undefined;
}
