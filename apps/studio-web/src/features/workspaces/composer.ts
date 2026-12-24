import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";

export const conversationSlashCommands = ["进度", "先出方案", "暂停", "取消", "重试", "邀请", "主"] as const;
export const everyoneMention = "所有人";
export function allowsEveryoneMention(text: string, messageOnly = false): boolean {
  const command = /^\/(\S+)/.exec(text.trimStart())?.[1];
  return messageOnly || command === "先出方案" || !conversationSlashCommands.some(item => item === command);
}
export function insertConversationSlash(command: string, draft = ""): string {
  const prefix = /^\/([^\s]*)(?:\s+|$)/.exec(draft);
  const rest = prefix && conversationSlashCommands.some(item => item.startsWith(prefix[1])) ? draft.slice(prefix[0].length) : draft;
  return `/${command} ${rest}`;
}
export type ComposerResult = { type: "command"; command: ConversationCommand; confirm?: string } | { type: "invite" } | { type: "progress" };
export interface DraftAddressing {
  participantIds?: string[];
  // Autocompleted @ mentions keep their priority over checkbox selections.
  mentionIds?: string[];
  coordinatorParticipantId?: string;
}
export const composerRoutingVersion = (value: ConversationView) => value.capabilities?.routingVersions?.includes(2) ? 2 : 1;
function coordinationExpectation(value: ConversationView) {
  return { ...(value.primaryCoordination === undefined ? {} : { expectedPrimaryCoordination: value.primaryCoordination }),
    ...(value.coordinatorAutoParticipation === undefined ? {} : { expectedCoordinatorAutoParticipation: value.coordinatorAutoParticipation }) };
}
export function initialConversationCommand(value: ConversationView, text: string, attachmentIds: string[] = []): ConversationCommand {
  const plan = /^\/先出方案(?:\s+|$)/.exec(text.trimStart());
  const body = plan ? text.trimStart().slice(plan[0].length).trim() : text;
  if (plan && !body && !attachmentIds.length) throw new Error("请输入要规划的任务或选择附件");
  return { kind: "intent.submit", text: body || "请查看已发送的附件", ...(plan ? { planOnly: true } : {}), participantIds: value.participants.filter(member => member.enabled).map(member => member.id), attachmentIds, routingVersion: composerRoutingVersion(value), expectedPrimaryRevision: value.primaryRevision, ...coordinationExpectation(value) };
}
export function canChooseRoundCoordinator(version: 1 | 2, selected: string[], primary: string, coordination?: boolean): boolean {
  return version === 2 && !coordination && selected.length > 1 && !selected.includes(primary);
}
export function composerRoute(value: ConversationView, selected: string[], override?: string) {
  const version = composerRoutingVersion(value), primary = value.primaryParticipantId;
  const peerRound = canChooseRoundCoordinator(version, selected, primary, value.primaryCoordination);
  const manual = peerRound && override && selected.includes(override) && value.participants.some(p => p.id === override && p.enabled) ? override : undefined;
  const primaryRound = value.primaryCoordination === undefined && version === 1 ? selected.length > 1
    : selected.some(id => id !== primary) && (selected.includes(primary) || value.primaryCoordination === true && selected.length > 1);
  const coordinator = peerRound ? manual ?? selected[0] : primaryRound ? primary : undefined;
  return { coordinator, manual, attachmentRecipients: [...new Set(coordinator ? [coordinator, ...selected] : selected.length ? selected : [primary])] };
}
/** Auto-participation rounds pick from candidates, so the preview must not promise they take part. The
 * coordinator already has its own role, so it is not listed among the candidates it may choose from. */
export function coordinatedLabel(value: ConversationView, selected: string[], coordinator = value.primaryParticipantId, candidates = false): string {
  const name = (id: string) => value.participants.find(member => member.id === id)?.name ?? "已退出成员";
  const members = candidates ? selected.filter(id => id !== coordinator) : selected;
  return `由 ${name(coordinator)} 协调，${members.map(name).join("、")} ${candidates ? "候选" : "参与"}`;
}
export function composerAddressing(text: string, value: ConversationView, options: DraftAddressing & { messageOnly?: boolean }, strict = false) {
  const input = text.trimStart(), match = options.messageOnly ? null : /^\/([^\s]+)(?:\s+|$)/.exec(input), command = match?.[1];
  let rest = input.slice(match?.[0].length ?? 0), everyone = false, consumed = false;
  const selected = options.participantIds ?? [], typed: string[] = [];
  const members = value.participants.filter(member => member.enabled);
  while (rest.startsWith("@")) {
    const token = /^@([^\s]+)(?:\s+|$)/.exec(rest); if (!token) break;
    if (token[1] === everyoneMention && members.length > 1 && allowsEveryoneMention(input, options.messageOnly)) {
      everyone = true;
    } else {
      const member = members.find(member => member.name === token[1] || member.id === token[1]);
      if (!member) { if (strict) throw new Error(`成员 ${token[1]} 不存在或已退出`); break; }
      typed.push(member.id);
    }
    consumed = true; rest = rest.slice(token[0].length);
  }
  const mentionIds = everyone ? [] : [...new Set([...(options.mentionIds ?? []).filter(id => selected.includes(id)), ...typed])];
  const mentioned = everyone ? members.map(member => member.id) : [...new Set(composerRoutingVersion(value) === 2 ? [...mentionIds, ...selected] : [...selected, ...typed])];
  const defaultsToTeam = !mentioned.length && options.participantIds === undefined && !options.messageOnly && allowsEveryoneMention(text);
  return { command, rest: rest.trim(), mentioned, mentionIds, participantIds: defaultsToTeam ? members.map(member => member.id) : mentioned,
    withoutMentions: consumed ? (match?.[0] ?? "") + rest : text };
}
/** Toggle a member, or the whole enabled roster, from the @ suggestion menu. */
export function toggleMentionSelection(input: {
  participantIds: string[];
  mentionIds: string[];
  id: string | null;
  memberIds: string[];
  routingVersion: 1 | 2;
}): { participantIds: string[]; mentionIds: string[] } {
  const { participantIds, mentionIds, id, memberIds, routingVersion } = input;
  if (id === null) {
    const allSelected = memberIds.length > 0 && memberIds.every(memberId => participantIds.includes(memberId));
    return { participantIds: allSelected ? [] : [...memberIds], mentionIds: [] };
  }
  if (participantIds.includes(id)) {
    return { participantIds: participantIds.filter(memberId => memberId !== id), mentionIds: mentionIds.filter(memberId => memberId !== id) };
  }
  const nextMentions = [...new Set([...mentionIds, id])];
  return {
    participantIds: [...new Set([...(routingVersion === 2 ? nextMentions : []), ...participantIds, id])],
    mentionIds: nextMentions,
  };
}

export function parseConversationComposer(text: string, value: ConversationView, options: DraftAddressing & {
  retryMessageId?: string; attachmentIds?: string[]; executionId?: string; messageOnly?: boolean;
} = {}): ComposerResult {
  const input = text.trim(), attachmentIds = options.attachmentIds ?? [];
  if (!input && !attachmentIds.length) throw new Error("请输入消息或选择附件");
  const { command, rest, mentioned, participantIds } = composerAddressing(text, value, options, true);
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
  if (command === "暂停" || command === "取消") {
    const candidates = (value.executions ?? []).filter(e => !["completed", "failed", "cancelled"].includes(e.state)
      && (!mentioned.length || mentioned.includes(e.ownerParticipantId)) && (!options.executionId || e.id === options.executionId));
    if (command !== "取消" && !options.executionId && !mentioned.length && !rest) return { type: "command", command: { kind: command === "暂停" ? "pause" : "resume" } };
    if (candidates.length !== 1) throw new Error("请在原消息旁选择要操作的执行记录，避免影响其他请求。");
    const execution = candidates[0], action = command === "暂停" ? "pause" : "cancel";
    return { type: "command", command: { kind: "execution.control", executionId: execution.id, action, expectedExecutionRevision: execution.revision },
      ...(action === "cancel" ? { confirm: "取消这条请求及其子调用，已产生的文件变更和执行证据会保留。" } : {}) };
  }
  // Older draft prefixes remain message shortcuts; they never create a product work object.
  const legacyText = command === "总结" ? `请总结当前消息中已验证的进展和未完成项。${rest}` : rest;
  if (!legacyText && command === "先出方案" && !attachmentIds.length) throw new Error("请输入要规划的任务或选择附件");
  if (!legacyText && !command && !attachmentIds.length) throw new Error("请输入消息或选择附件");
  const body = command && !["交办", "补充", "总结", "先出方案"].includes(command) ? input : legacyText || "请查看已发送的附件";
  const { manual } = composerRoute(value, participantIds, options.coordinatorParticipantId);
  return { type: "command", command: { kind: "send", text: body, ...(command === "先出方案" ? { planOnly: true } : {}), ...(participantIds.length ? { participantIds } : {}), ...(manual ? { coordinatorParticipantId: manual } : {}), attachmentIds, routingVersion: composerRoutingVersion(value), expectedPrimaryRevision: value.primaryRevision, ...coordinationExpectation(value) } };
}

type Message = NonNullable<ConversationView["transport"]>["messages"][number];
export function revisionDraftOptions(message: Message) {
  const route = message.routing;
  return { participantIds: [...message.addressedParticipantIds], attachmentIds: [...(message.attachmentIds ?? [])],
    ...(route?.version === 2 && route.mode === "coordinated" && route.coordinatorSource === "explicit" ? { coordinatorParticipantId: route.coordinatorParticipantId } : {}) };
}
export function messageRevisionCommand(value: ConversationView, message: Message, text: string, options: DraftAddressing & { attachmentIds?: string[] }): Extract<ConversationCommand, { kind: "message.revise" }> {
  const result = parseConversationComposer(text, value, { ...options, messageOnly: true });
  if (result.type !== "command" || result.command.kind !== "send") throw new Error("请修改消息内容后重新发送。");
  return { kind: "message.revise", ...(message.planOnly ? { planOnly: true } : {}), messageId: message.id, expectedMessageRevision: message.messageRevision ?? 0, text: result.command.text,
    participantIds: result.command.participantIds ?? [value.primaryParticipantId], ...(result.command.coordinatorParticipantId ? { coordinatorParticipantId: result.command.coordinatorParticipantId } : {}), attachmentIds: options.attachmentIds ?? [], routingVersion: composerRoutingVersion(value), expectedPrimaryRevision: value.primaryRevision, ...coordinationExpectation(value) };
}
