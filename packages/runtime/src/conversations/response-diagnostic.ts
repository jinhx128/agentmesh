import path from "node:path";
import { ZodError } from "zod";
import type { Conversation } from "@agentmesh/core";
import { readStorageFile, storageDirectory } from "../fs/transactions.js";

// Store only known categories. Parser error messages can contain private model output.
const reasons = {
  json: "回复不是有效的 JSON。",
  text: "回复中的公开说明（text）缺失或格式不正确。",
  emptyText: "回复中的公开说明（text）为空。",
  actions: "分工指令（actions）的格式不符合要求。",
  actionsExtra: "分工或处置指令包含协议不接受的额外字段。",
  disposition: "回复状态（disposition）缺失或无效。",
  contextRead: "历史读取请求（contextRead）的格式不符合要求。",
  missingReview: "复核回复缺少复核结论（review）。",
  contextConflict: "同一条回复同时请求了读取历史和执行操作。",
  repairRefused: "回复的格式有小错误，且包含分工、文件操作或复核结论；为避免误执行，没有自动修正。",
} as const;

export function responseDiagnostic(error: unknown): keyof typeof reasons | undefined {
  if (error instanceof SyntaxError) return "json";
  if (error instanceof ZodError) {
    const issue = error.issues[0], field = issue?.path[0];
    if (field === "actions" && issue.code === "unrecognized_keys") return "actionsExtra";
    if (field === "text" && issue.code === "too_small" && issue.minimum === 1) return "emptyText";
    if (field === "text" || field === "actions" || field === "disposition" || field === "contextRead") return field;
  }
  if (error instanceof Error) {
    if (error.message === "TASK_REVIEW_EVIDENCE_REQUIRED") return "missingReview";
    if (error.message === "CONTEXT_READ_ACTION_CONFLICT") return "contextConflict";
    if (error.message === "RESPONSE_REPAIR_REFUSED") return "repairRefused";
  }
  return undefined;
}

export interface WithheldEnvelope {
  text: string;
  actions: Array<{ title: string; ownerParticipantId?: string }>;
  contextRead: boolean;
  review: boolean;
}

function readWithheld(record: Record<string, unknown>): WithheldEnvelope | undefined {
  const raw = record.withheld;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const value = raw as Record<string, unknown>;
  const text = typeof value.text === "string" ? value.text.slice(0, 4000) : "";
  const actions = Array.isArray(value.actions) ? value.actions.slice(0, 20).flatMap(action =>
    action && typeof action === "object" && typeof (action as { title?: unknown }).title === "string"
      ? [{ title: (action as { title: string }).title.slice(0, 160),
        ...(typeof (action as { ownerParticipantId?: unknown }).ownerParticipantId === "string" && (action as { ownerParticipantId: string }).ownerParticipantId
          ? { ownerParticipantId: (action as { ownerParticipantId: string }).ownerParticipantId.slice(0, 100) } : {}) }]
      : []) : [];
  const contextRead = value.contextRead === true, review = value.review === true;
  if (!text && !actions.length && !contextRead && !review) return;
  return { text, actions, contextRead, review };
}

export function responseFailureReason(root: string, conversation: Conversation, messageId: string, attemptId: string): string | undefined {
  return responseFailureDetails(root, conversation, messageId, attemptId)?.reason;
}

export function responseFailureDetails(root: string, conversation: Conversation, messageId: string, attemptId: string): { reason?: string; withheld?: WithheldEnvelope } | undefined {
  const turn = conversation.turns?.find(t => t.id === attemptId && t.messageId === messageId);
  if (!turn) return;
  try {
    const dir = storageDirectory(root, ["activity", conversation.workspaceId, "conversation-failures"]);
    const record = JSON.parse(readStorageFile(path.join(dir, `${attemptId}.json`)).toString("utf8"));
    if (record.schemaVersion !== 1 || record.conversationId !== conversation.id || record.turnId !== attemptId
        || record.participantId !== turn.participantId || record.code !== "PROVIDER_RESPONSE_INVALID"
        || !["response.parse", "response.validate"].includes(record.stage)) return;
    // Earlier receipts saved only the hash of the schema error. This exact hash
    // identifies the single empty-text issue; unknown fingerprints stay generic.
    const reason = record.reason ?? (record.causeHash === "6ec2030a6285d872766b8b206095861cca0388d07bdeec07dc92768d2a99b781" ? "emptyText" : undefined);
    const internal = conversation.transport?.messages.find(item => item.id === messageId)?.internal === true;
    const withheld = readWithheld(record);
    if (typeof reason === "string" && Object.hasOwn(reasons, reason)) {
      const tail = internal ? "这次回复中的操作未执行，请重试该步骤。" : "这次回复中的操作未执行，可在原会话修改消息后重新发送。";
      return { reason: `${reasons[reason as keyof typeof reasons]}${tail}`, ...(withheld ? { withheld } : {}) };
    }
    return withheld ? { withheld } : undefined;
  } catch { /* Missing older receipts have no trustworthy detail. */ }
  return undefined;
}
