import { randomUUID } from "node:crypto";
import { ConversationIntentProposalSchema, type Conversation, type ConversationIntentProposal } from "@agentmesh/core";
export function classifyConversationIntent(value: Conversation, messageId: string, text: string, participantIds?: string[]): ConversationIntentProposal {
  const request = text.trim(), explicit = participantIds?.length ? participantIds : [value.primaryParticipantId];
  const clarify = /^(不确定|不清楚|哪个|哪一个|刚才那个|那个)/.test(request), work = /^(请|帮我|需要|交办|实现|修复|分析|整理|完成)/.test(request) || /^(review|implement|fix|build)\b/i.test(request) || /任务|工作项|交办/.test(request);
  const kind = clarify ? "clarify" : work ? "work.create" : "chat";
  return ConversationIntentProposalSchema.parse({ messageId, kind, participantIds: explicit, targetWorkItemId: null, title: request.slice(0, 80), request, explanation: clarify ? "需要用户明确目标或对象" : work ? "识别为明确交办，等待结构化提交" : "识别为普通会话消息", ambiguity: clarify ? "needs_user_choice" : "none", proposedSteps: work ? ["确认目标和协调成员", "创建工作项"] : [] });
}
export function workGoalForProposal(proposal: ConversationIntentProposal, conversationId: string, coordinatorParticipantId: string) {
  const goalId = `g-${randomUUID()}`;
  return { goal: { id: goalId, revision: 0, title: proposal.title, request: proposal.request, state: "queued" as const, generation: 1, criteriaVersion: 1, criteria: ["完成用户交办并在会话中公开结果"], deliveries: [{ id: `d-${randomUUID()}`, kind: "custom" as const, title: "会话成果", required: true, reviewRequired: false, state: "draft" as const, acceptedVersionId: null }], budget: { maxCalls: 4, reservedClosingCalls: 1, activeDurationMs: 120000, maxConcurrency: 2, chargedCalls: 0, startedCalls: 0, activeElapsedMs: 0 }, completion: null }, authority: { id: goalId, conversationId, originMessageId: proposal.messageId, presentation: "lightweight" as const, ownerParticipantId: coordinatorParticipantId, coordinatorParticipantId, authorityRevision: 0, budgetRevision: 0 }, tasks: [] };
}
