import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";

export const conversationSlashCommands = ["进度", "暂停", "继续", "取消", "重试", "邀请", "主"] as const;
export const everyoneMention = "所有人";
export function allowsEveryoneMention(text: string, messageOnly = false): boolean {
  const command = /^\/(\S+)/.exec(text.trimStart())?.[1];
  return messageOnly || !conversationSlashCommands.some(item => item === command);
}
export function insertConversationSlash(command: string, draft = ""): string {
  const prefix = /^\/([^\s]*)(?:\s+|$)/.exec(draft);
  const rest = prefix && conversationSlashCommands.some(item => item.startsWith(prefix[1])) ? draft.slice(prefix[0].length) : draft;
  return `/${command} ${rest}`;
}
export type ComposerResult = { type: "command"; command: ConversationCommand; confirm?: string } | { type: "invite" } | { type: "progress" };
function coordinationExpectation(value: ConversationView) {
  return value.primaryCoordination === undefined ? {} : { expectedPrimaryCoordination: value.primaryCoordination };
}
export function initialConversationCommand(value: ConversationView, text: string, attachmentIds: string[] = []): ConversationCommand {
  return { kind: "intent.submit", text, participantIds: value.participants.filter(member => member.enabled).map(member => member.id), attachmentIds, routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, ...coordinationExpectation(value) };
}
export function needsCoordinator(value: ConversationView, selected: string[]): boolean {
  // Older runtimes have no switch and coordinate every multi-selection.
  if (value.primaryCoordination === undefined) return selected.length > 1;
  return selected.some(id => id !== value.primaryParticipantId) && (value.primaryCoordination === true || selected.includes(value.primaryParticipantId));
}
export function routingRecipients(value: ConversationView, selected: string[]): string[] {
  return [...new Set(needsCoordinator(value, selected) ? [value.primaryParticipantId, ...selected] : selected.length ? selected : [value.primaryParticipantId])];
}
export function coordinatedLabel(value: ConversationView, selected: string[], coordinator = value.primaryParticipantId): string {
  const name = (id: string) => value.participants.find(member => member.id === id)?.name ?? "已退出成员";
  return `由 ${name(coordinator)} 协调，${selected.map(name).join("、")} 参与`;
}
export function parseConversationComposer(text: string, value: ConversationView, options: {
  participantIds?: string[]; retryMessageId?: string; attachmentIds?: string[]; executionId?: string; messageOnly?: boolean;
} = {}): ComposerResult {
  const input = text.trim(), attachmentIds = options.attachmentIds ?? [];
  if (!input && !attachmentIds.length) throw new Error("请输入消息或选择附件");
  const match = options.messageOnly ? null : /^\/([^\s]+)(?:\s+|$)/.exec(input), command = match?.[1];
  let rest = match ? input.slice(match[0].length).trim() : input;
  let mentioned = [...(options.participantIds ?? [])];
  const members = value.participants.filter(member => member.enabled);
  while (rest.startsWith("@")) {
    const token = /^@([^\s]+)(?:\s+|$)/.exec(rest); if (!token) break;
    if (token[1] === everyoneMention && members.length > 1 && allowsEveryoneMention(input, options.messageOnly)) {
      mentioned = members.map(member => member.id);
    } else {
      const member = members.find(member => member.name === token[1] || member.id === token[1]);
      if (!member) throw new Error(`成员 ${token[1]} 不存在或已退出`);
      if (!mentioned.includes(member.id)) mentioned.push(member.id);
    }
    rest = rest.slice(token[0].length).trim();
  }
  if (mentioned.some(id => !value.participants.some(member => member.id === id && member.enabled))) throw new Error("寻址成员已变化，请重新选择");
  if (command === "邀请") return { type: "invite" };
  if (command === "进度") return { type: "progress" };
  if (command === "主") {
    if (mentioned.length !== 1) throw new Error("请选择一位启用成员作为主 Agent");
    return { type: "command", command: { kind: "primary.set", targetParticipantId: mentioned[0], expectedPrimaryRevision: value.primaryRevision } };
  }
  if (command === "重试") {
    if (!options.retryMessageId) throw new Error("请先打开失败消息的投递证据");
    return { type: "command", command: { kind: "retry", messageId: options.retryMessageId } };
  }
  if (command === "暂停" || command === "继续" || command === "取消") {
    const candidates = (value.executions ?? []).filter(e => !["completed", "failed", "cancelled"].includes(e.state)
      && (!mentioned.length || mentioned.includes(e.ownerParticipantId)) && (!options.executionId || e.id === options.executionId));
    if (command !== "取消" && !options.executionId && !mentioned.length && !rest) return { type: "command", command: { kind: command === "暂停" ? "pause" : "resume" } };
    if (candidates.length !== 1) throw new Error("请在原消息旁选择要操作的执行记录，避免影响其他请求。");
    const execution = candidates[0], action = command === "暂停" ? "pause" : command === "继续" ? "resume" : "cancel";
    if (action === "resume" && execution.waitingReason === "budget") throw new Error("执行额度已用尽，请在原消息旁明确增加额度后继续。");
    if (action === "resume" && rest && attachmentIds.length) throw new Error("补充这条请求暂只支持文字，请在原消息旁补充后继续。");
    return { type: "command", command: { kind: "execution.control", executionId: execution.id, action, expectedExecutionRevision: execution.revision, ...(action === "resume" && rest ? { text: rest } : {}) },
      ...(action === "cancel" ? { confirm: "取消这条请求及其子调用，已产生的文件变更和执行证据会保留。" } : {}) };
  }
  // Older draft prefixes remain message shortcuts; they never create a product work object.
  const legacyText = command === "总结" ? `请总结当前消息中已验证的进展和未完成项。${rest}` : rest;
  if (!legacyText && !command && !attachmentIds.length) throw new Error("请输入消息或选择附件");
  const body = command && !["交办", "补充", "总结"].includes(command) ? input : legacyText || "请查看已发送的附件";
  // A fresh draft addresses the current team. Explicit mentions, cleared selections,
  // revisions and slash controls keep their own recipients.
  if (options.participantIds === undefined && !options.messageOnly && !mentioned.length) {
    mentioned = members.map(member => member.id);
  }
  return { type: "command", command: { kind: "send", text: body, ...(mentioned.length ? { participantIds: mentioned } : {}), attachmentIds, routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, ...coordinationExpectation(value) } };
}

export function messageRevisionCommand(value: ConversationView, message: NonNullable<ConversationView["transport"]>["messages"][number], text: string, options: { participantIds?: string[]; attachmentIds?: string[] }): Extract<ConversationCommand, { kind: "message.revise" }> {
  const result = parseConversationComposer(text, value, { ...options, messageOnly: true });
  if (result.type !== "command" || result.command.kind !== "send") throw new Error("请修改消息内容后重新发送。");
  return { kind: "message.revise", messageId: message.id, expectedMessageRevision: message.messageRevision ?? 0, text: result.command.text,
    participantIds: result.command.participantIds ?? [value.primaryParticipantId], attachmentIds: options.attachmentIds ?? [], routingVersion: 1, expectedPrimaryRevision: value.primaryRevision, ...coordinationExpectation(value) };
}
