import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
export const conversationSlashCommands = ["交办", "补充", "进度", "暂停", "继续", "总结", "转交", "复核", "重试", "采纳", "取消", "邀请", "主"] as const;
export function insertConversationSlash(command: string, draft = ""): string {
    const prefix = /^\/([^\s]*)(?:\s+|$)/.exec(draft);
    const rest = prefix && conversationSlashCommands.some(item => item.startsWith(prefix[1])) ? draft.slice(prefix[0].length) : draft;
    return `/${command} ${rest}`;
}
export type ComposerResult = {
    type: "command";
    command: ConversationCommand;
    confirm?: string;
} | {
    type: "invite";
} | {
    type: "progress";
    workItemId: string | null;
};
export function parseConversationComposer(text: string, value: ConversationView, options: {
    participantIds?: string[];
    workItemId?: string | null;
    taskId?: string;
    retryMessageId?: string;
    attachmentIds?: string[];
    requireAcceptance?: boolean;
} = {}): ComposerResult {
    const input = text.trim();
    if (!input && !options.attachmentIds?.length)
        throw new Error("请输入消息或选择附件");
    let rest = input;
    const mentioned = [...(options.participantIds ?? [])];
    const match = /^\/([^\s]+)(?:\s+|$)/.exec(input);
    const command = match?.[1];
    if (match)
        rest = input.slice(match[0].length).trim();
    while (rest.startsWith("@")) {
        const token = /^@([^\s]+)(?:\s+|$)/.exec(rest);
        if (!token)
            break;
        const member = value.participants.find(member => member.enabled && (member.name === token[1] || member.id === token[1]));
        if (!member)
            throw new Error(`成员 ${token[1]} 不存在或已退出`);
        if (!mentioned.includes(member.id))
            mentioned.push(member.id);
        rest = rest.slice(token[0].length).trim();
    }
    if (mentioned.some(id => !value.participants.some(member => member.id === id && member.enabled)))
        throw new Error("寻址成员已变化，请重新选择");
    const participants = mentioned.length ? { participantIds: mentioned } : {};
    const attachmentIds = options.attachmentIds ?? [];
    const work = options.workItemId === null ? undefined : options.workItemId ? value.work?.find(work => work.goal.id === options.workItemId) : value.work?.find(work => !["completed", "failed", "cancelled"].includes(work.goal.state));
    const needWork = () => { if (!work)
        throw new Error("请先选择工作项"); return work; };
    const actualText = rest || input || "请查看已发送的附件";
    if (!command || !conversationSlashCommands.some(item => item === command))
        return { type: "command", command: { kind: "intent.submit", text: command ? input : actualText, ...participants, attachmentIds } };
    if (command === "邀请")
        return { type: "invite" };
    if (command === "主") {
        if (mentioned.length !== 1)
            throw new Error("请选择一位启用成员作为主 Agent");
        return { type: "command", command: { kind: "primary.set", targetParticipantId: mentioned[0], expectedPrimaryRevision: value.primaryRevision } };
    }
    if (command === "进度")
        return { type: "progress", workItemId: work?.goal.id ?? null };
    if (command === "交办") {
        if (!rest)
            throw new Error("请填写交办内容");
        return { type: "command", command: { kind: "work.create", text: rest, ...participants, attachmentIds, requireAcceptance: options.requireAcceptance ?? false } };
    }
    if (command === "重试") {
        if (!options.retryMessageId)
            throw new Error("请先打开失败消息的投递证据");
        return { type: "command", command: { kind: "retry", messageId: options.retryMessageId } };
    }
    if (command === "补充" || command === "总结") {
        const selected = needWork();
        if (command === "补充" && !rest)
            throw new Error("请填写补充要求");
        return { type: "command", command: { kind: "work.request", workItemId: selected.goal.id, action: command === "补充" ? "supplement" : "summary", text: rest || "总结此工作的已验证进度、结果与未完成项。", expectedAuthorityRevision: selected.authority.authorityRevision } };
    }
    if (command === "采纳") {
        const selected = needWork();
        if (selected.goal.state !== "ready_for_user" || selected.resultRevision === undefined)
            throw new Error("当前成果尚不能采纳");
        return { type: "command", command: { kind: "work.accept", workItemId: selected.goal.id, expectedWorkRevision: selected.goal.revision, expectedResultRevision: selected.resultRevision } };
    }
    if (command === "转交") {
        const selected = needWork();
        if (mentioned.length !== 1)
            throw new Error("请选择一位成员接手工作");
        return { type: "command", command: { kind: "work.handoff", workItemId: selected.goal.id, targetParticipantId: mentioned[0], expectedAuthorityRevision: selected.authority.authorityRevision, reason: rest || "用户明确转交工作" }, confirm: `将「${selected.goal.title}」转交给${value.participants.find(member => member.id === mentioned[0])!.name}。原协调回合需先结束；执行步骤保持各自负责人。` };
    }
    if (command === "复核") {
        const selected = needWork(), task = selected.tasks.find(task => task.id === options.taskId);
        if (!task || mentioned.length !== 1)
            throw new Error("请选择步骤和一位复核成员");
        return { type: "command", command: { kind: "work.review", workItemId: selected.goal.id, taskId: task.id, reviewerParticipantId: mentioned[0], expectedTaskRevision: task.revision } };
    }
    if (!work && (command === "暂停" || command === "继续"))
        return { type: "command", command: { kind: command === "暂停" ? "pause" : "resume" } };
    const selected = needWork(), action = command === "暂停" ? "pause" : command === "继续" ? "resume" : "cancel";
    return { type: "command", command: { kind: "work.control", workItemId: selected.goal.id, action, expectedWorkRevision: selected.goal.revision, expectedAuthorityRevision: selected.authority.authorityRevision }, ...(action === "cancel" ? { confirm: `取消「${selected.goal.title}」将停止活动调用、保留输出和未投递补充，不能自动重放。` } : {}) };
}
