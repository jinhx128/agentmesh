import path from "node:path";
import { ZodError } from "zod";
import type { Conversation } from "@agentmesh/core";
import { readRoomFile, roomDirectory } from "../rooms/transactions.js";

// Store only known categories. Parser error messages can contain private model output.
const reasons = {
  json: "回复不是有效的 JSON。",
  text: "回复中的公开说明（text）缺失或格式不正确。",
  emptyText: "回复中的公开说明（text）为空。",
  actions: "分工指令（actions）的格式不符合要求。",
  disposition: "回复状态（disposition）缺失或无效。",
  fileActions: "文件操作（fileActions）的格式不符合要求。",
  contextRead: "历史读取请求（contextRead）的格式不符合要求。",
  missingReview: "复核回复缺少复核结论（review）。",
  fileConflict: "这次回复包含当前回合不允许执行的文件操作。",
  contextConflict: "同一条回复同时请求了读取历史和执行操作。",
} as const;

export function responseDiagnostic(error: unknown): keyof typeof reasons | undefined {
  if (error instanceof SyntaxError) return "json";
  if (error instanceof ZodError) {
    const issue = error.issues[0], field = issue?.path[0];
    if (field === "text" && issue.code === "too_small" && issue.minimum === 1) return "emptyText";
    if (field === "text" || field === "actions" || field === "disposition" || field === "fileActions" || field === "contextRead") return field;
  }
  if (error instanceof Error) {
    if (error.message === "TASK_REVIEW_EVIDENCE_REQUIRED") return "missingReview";
    if (error.message === "FILE_ACTION_INVALID") return "fileConflict";
    if (error.message === "CONTEXT_READ_ACTION_CONFLICT") return "contextConflict";
  }
  return undefined;
}

export function responseFailureReason(root: string, conversation: Conversation, messageId: string, attemptId: string): string | undefined {
  const turn = conversation.turns?.find(t => t.id === attemptId && t.messageId === messageId);
  if (!turn) return;
  try {
    const dir = roomDirectory(root, ["activity", conversation.workspaceId, "conversation-failures"]);
    const record = JSON.parse(readRoomFile(path.join(dir, `${attemptId}.json`)).toString("utf8"));
    if (record.schemaVersion !== 1 || record.conversationId !== conversation.id || record.turnId !== attemptId
        || record.participantId !== turn.participantId || record.code !== "PROVIDER_RESPONSE_INVALID"
        || !["response.parse", "response.validate"].includes(record.stage)) return;
    // Earlier receipts saved only the hash of the schema error. This exact hash
    // identifies the single empty-text issue; unknown fingerprints stay generic.
    const reason = record.reason ?? (record.causeHash === "6ec2030a6285d872766b8b206095861cca0388d07bdeec07dc92768d2a99b781" ? "emptyText" : undefined);
    if (typeof reason === "string" && Object.hasOwn(reasons, reason)) {
      return `${reasons[reason as keyof typeof reasons]}这次回复中的操作未执行，可在原会话修改消息后重新发送。`;
    }
  } catch { /* Missing older receipts have no trustworthy detail. */ }
  return undefined;
}
