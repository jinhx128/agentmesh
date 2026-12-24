import type { Conversation, ConversationCommand, ConversationEvent } from "@agentmesh/core";

type Notice = NonNullable<ConversationEvent["notice"]>;
type Message = NonNullable<Conversation["transport"]>["messages"][number];
const short = (text: string) => text.length > 600 ? `${text.slice(0, 599)}…` : text;
const effort = (value?: string) => value === "default" || !value ? "工具默认" : value;
const contextLevel = (value?: string) => value === "skills" ? "仅保留技能" : value === "lean" ? "精简" : "完整加载";
const name = (value: Conversation, id: string) => value.participants.find(p => p.id === id)?.name ?? "已退出成员";
export function activityActor(clientId: string): Notice["actor"] {
  if (clientId === "desktop" || clientId.startsWith("desktop:")) return "desktop";
  if (clientId === "cli" || clientId.startsWith("cli:")) return "cli";
  if (clientId.startsWith("sdk:") || /^[a-f0-9-]{36}$/.test(clientId)) return "sdk";
  return "client";
}

/** Copy only bounded metadata needed for audit, never the full chat or provider bindings. */
export function activitySnapshot(value: Conversation, command?: ConversationCommand) {
  const target = command && "messageId" in command ? value.transport?.messages.find(m => m.id === command.messageId) : undefined;
  const attachment = command?.kind === "attachment.permissions" ? value.attachments?.find(a => a.id === command.attachmentId) : undefined;
  return {
    state: value.state, frozen: value.transport?.queue.frozen ?? false,
    primaryCoordination: value.primaryCoordination ?? false, coordinatorAutoParticipation: value.coordinatorAutoParticipation ?? false,
    rebind: value.rebindOnRouteChange ?? false,
    pending: value.pendingControl?.kind, primary: value.primaryParticipantId,
    members: value.participants.map(p => ({ id: p.id, name: p.name, enabled: p.enabled, profile: p.profile ? { ...p.profile } : undefined, configRevision: p.configRevision })),
    message: target ? { sequence: target.sequence, text: short(target.text), recipients: [...(target.effectiveParticipantIds ?? target.addressedParticipantIds)] } : undefined,
    attachment: attachment ? { name: attachment.name, permissions: attachment.permissions.map(p => ({ participantId: p.participantId, access: p.access })) } : undefined,
    history: command?.kind === "history.grant" ? [...new Set(value.historyGrants.filter(g => g.recipientParticipantId === command.participantId && g.epoch === command.expectedEpoch).flatMap(g => g.selectedMessageIds))] : [],
    executions: (value.executions ?? []).filter(e => e.pendingControl).map(e => ({ id: e.id, pending: e.pendingControl, messageId: e.rootMessageId })),
  };
}
type Snapshot = ReturnType<typeof activitySnapshot>;

export function activityNotice(value: Conversation, before: Snapshot | undefined, kind: string, actor: Notice["actor"], command?: ConversationCommand): Notice | undefined {
  const notice = (category: Notice["category"], title: string, details: string[] = []): Notice => ({ category, title: short(title), details: details.map(short).slice(0, 300), actor });
  if (!before) return notice("membership", "创建了会话", [
    ...value.participants.filter(p => p.enabled).map(p => `初始成员：${p.name}`),
    `主 Agent：${name(value, value.primaryParticipantId)}`,
  ]);
  if (command?.kind === "invite") {
    const added = value.participants.find(p => !before.members.some(old => old.id === p.id));
    if (added) return notice("membership", `添加了成员 ${added.name}`, [
      `工具：${added.profile?.toolId ?? added.profileId}；模型：${added.profile?.model ?? "未记录"}；思考强度：${effort(added.profile?.reasoningEffort)}；上下文：${contextLevel(added.profile?.contextLevel)}`,
      command.grant.selectedMessageIds.length ? `选择向该成员提供 ${command.grant.selectedMessageIds.length} 条旧记录（后续调用时投递，此处不表示已送达）。` : "不提供旧记录。",
      "添加成员不会自动授予已有附件或工作空间文件的访问权限。",
    ]);
  }
  if (command?.kind === "member.remove") return notice("membership", `移除了成员 ${name(value, command.participantId)}`, [
    command.pendingMessages?.kind === "redirect" ? `待处理消息改投给 ${name(value, command.pendingMessages.participantId)}。`
      : command.pendingMessages?.kind === "cancel" ? "已取消该成员尚未投递的待处理消息。" : "没有需要改投或取消的待处理消息。",
    ...(before.primary !== value.primaryParticipantId ? [`主 Agent：${name(value, before.primary)} → ${name(value, value.primaryParticipantId)}`] : []),
  ]);
  if (command?.kind === "confirm.set")
    return notice("permissions", command.confirmChanges ? "改动前先问我：已打开" : "改动前先问我：已关闭", ["从下一次调用开始生效。只读的成员不会改动，不需要确认。"]);
  if (command?.kind === "question.answer") {
    const question = value.questions?.find(item => item.id === command.questionId);
    const name = value.participants.find(p => p.id === question?.participantId)?.name ?? "成员";
    const first = question?.questions[0]?.question.slice(0, 80) ?? "";
    const verb = question?.state === "cancelled" ? "提问已失效" : command.action === "skip" ? "你跳过了" : "你回答了";
    const details = command.action === "submit" && question ? question.questions.filter(q => question.answers?.[q.id]?.length).map(q => `${q.header || q.question.slice(0, 40)}：${question.answers![q.id].join("、").slice(0, 200)}`) : [];
    return notice("permissions", `${verb}：${name} 的提问 ${first}`, details);
  }
  if (command?.kind === "approval.answer") {
    const approval = value.approvals?.find(item => item.id === command.approvalId);
    const name = value.participants.find(p => p.id === approval?.participantId)?.name ?? "成员";
    const verb = approval?.state === "cancelled" ? "确认已失效" : command.decision === "deny" ? "你拒绝了" : command.decision === "allow_request" ? "你允许了（本次请求内都允许）" : "你允许了";
    return notice("permissions", `${verb}：${name} ${approval?.kind === "edit" ? "修改" : approval?.kind === "command" ? "运行" : "操作"} ${approval?.title.slice(0, 80) ?? ""}`, command.message ? [`理由：${command.message}`] : []);
  }
  if (command?.kind === "network.set")
    return notice("permissions", command.commandNetwork ? "允许成员的命令联网" : "禁止成员的命令联网", ["从下一次调用开始生效。完全访问的成员始终可以联网。"]);
  if (command?.kind === "member.execution.set") {
    const name = value.participants.find(p => p.id === command.participantId)?.name ?? "成员";
    const details = [command.commandNetwork === null ? "命令联网：跟随团队" : command.commandNetwork !== undefined ? `命令联网：${command.commandNetwork ? "允许" : "禁止"}` : "",
      command.confirmChanges === null ? "改动前先问我：跟随团队" : command.confirmChanges !== undefined ? `改动前先问我：${command.confirmChanges ? "打开" : "关闭"}` : ""].filter(Boolean);
    return notice("permissions", `${name}的执行设置已更新`, details);
  }
  if (command?.kind === "request.duration.set")
    return notice("configuration", `每条请求最长运行改为 ${command.durationMs / 60000} 分钟`, ["从下一条请求开始生效；正在运行的请求不受影响。"]);
  if (command?.kind === "coordination.set" && before.primaryCoordination !== command.enabled)
    return notice("configuration", `${command.enabled ? "开启" : "关闭"}了主 Agent 全程协调`, []);
  if (command?.kind === "title.set") return notice("configuration", `会话名称改为“${command.title}”`, []);
  if (command?.kind === "participation.set" && before.coordinatorAutoParticipation !== command.enabled)
    return notice("configuration", `${command.enabled ? "开启" : "关闭"}了协调者自主组队`, command.enabled ? ["被选成员作为候选：简单问题可由主 Agent 直接回答或只邀请部分成员，从下一条消息开始生效。"] : []);
  if (command?.kind === "rebind.set" && before.rebind !== command.enabled)
    return notice("configuration", `${command.enabled ? "开启" : "关闭"}了服务配置变化时沿用原会话`, command.enabled
      ? ["成员的服务地址、账号、模型或凭据变化后，下一次调用继续原工具会话；工具本身和目录不变。"]
      : ["关闭后，只有同一服务地址下更换凭据或键顺序变化会继续原会话。"]);
  if (command?.kind === "primary.set" && before.primary !== value.primaryParticipantId)
    return notice("membership", "切换了主 Agent", [`${name(value, before.primary)} → ${name(value, value.primaryParticipantId)}`, "下次回复时补齐可见记录；已有消息不改投。"]);
  if (command?.kind === "request.close") return notice("control", "已结束此请求（结果未核实）", ["已核实相关进程退出；保留原结果和未知证据，不再生成最终汇总。"]);
  if (command?.kind === "message.revise" && before.message) return notice("queue", `修改了第 ${before.message.sequence} 条消息`, ["修正版已保存，旧版本可在会话中查看。"]);
  if (command?.kind === "history.grant") {
    const added = command.grant.selectedMessageIds.filter(id => !before.history.includes(id)).length;
    return notice("history", `更新了 ${name(value, command.participantId)} 的旧记录选择`, [`新增选择 ${added} 条旧记录；当前选择 ${command.grant.selectedMessageIds.length} 条。`, "这些记录在后续调用中按增量提供，此处不表示已送达。"]);
  }
  const permission = (items: Array<{ participantId: string; access: string }>) => items.length ? items.map(p => `${name(value, p.participantId)}：${p.access === "edit" ? "可编辑" : "只读"}`).join("；") : "无成员可访问";
  if (command?.kind === "attachment.permissions") return notice("permissions", `更新了附件“${short(before.attachment?.name ?? "附件")}”的访问权限`, [
    `变更前：${permission(before.attachment?.permissions ?? [])}`, `变更后：${permission(command.permissions)}`,
  ]);
  if (command?.kind === "permission.set" || command?.kind === "member.permission.set") {
    const mode = command.permissionMode;
    const name = command.kind === "permission.set" ? "会话" : value.participants.find(p => p.id === command.participantId)?.name ?? '成员';
    return notice("permissions", `${name}的操作权限已更新`, [mode === 'full-access' ? '完全访问' : mode === 'workspace-write' ? '工作区执行' : mode === 'read-only' ? '只读' : '跟随会话']);
  }
  if (command?.kind === "sessionDecision.answer") {
    const member = name(value, command.participantId);
    const beforeMember = before.members.find(item => item.id === command.participantId), afterMember = value.participants.find(item => item.id === command.participantId);
    const restored = !!beforeMember?.profile && !!afterMember?.profile && JSON.stringify(beforeMember.profile) !== JSON.stringify(afterMember.profile);
    return command.decision === "replace"
      ? notice("control", `为 ${member} 新建工具会话并继续当前消息`, ["已提升该成员的会话代际，当前消息重新排队；旧工具会话里的私有记忆不会带入。"])
      : notice("control", `未新建工具会话，取消 ${member} 的本次执行`, [restored ? "已恢复修改前的成员配置。" : "当前配置保留，后续消息会再次询问是否新建工具会话。"]);
  }
  if (command && ["message.edit", "message.cancel", "message.deliver", "retry"].includes(command.kind) && before.message) {
    const target = before.message, number = `第 ${target.sequence} 条消息`;
    if (command.kind === "message.edit") return notice("queue", `修改了排队中的${number}`, [`变更前：${target.text}`, `变更后：${short(command.text)}`]);
    if (command.kind === "message.cancel") return notice("queue", `取消了排队中的${number}`, [`接收成员：${target.recipients.map(id => name(value, id)).join("、")}`]);
    if (command.kind === "retry") return notice("queue", command.replacement ? `已为 ${name(value, command.replacement.participantId)} 换用新会话，${number}已重新排队` : `${number}已重新排队`, ["实际处理结果见该消息的执行状态。"]);
    return notice("queue", `明确投递了${number}`, ["请求已重新入队，实际结果以成员回复和投递状态为准。"]);
  }
  if (command?.kind === "execution.control") {
    const execution = value.executions?.find(e => e.id === command.executionId), message = value.transport?.messages.find(m => m.id === execution?.rootMessageId);
    return notice("control", `${execution?.pendingControl ? "正在停止" : command.action === "pause" ? "已暂停" : command.action === "cancel" ? "已取消" : "已继续"}第 ${message?.sequence ?? "未知"} 条消息的执行`,
      execution?.pendingControl ? [`已请求${command.action === "cancel" ? "取消" : "暂停"}，等待活动调用停止并核对。`] : []);
  }
  if (command?.kind === "pause" && value.pendingControl) return notice("control", "正在停止会话", ["已请求暂停，等待活动调用停止并核对；尚未完成暂停。"]);
  if (before.state !== value.state && value.state === "paused") return notice("control", "会话已暂停", ["新消息保留在队列中，继续会话后再投递。"]);
  if ((before.frozen || before.state === "paused") && value.state === "active" && !value.transport?.queue.frozen) return notice("control", "会话已恢复", ["队列已恢复，消息按接收成员分别依次投递。"]);
  if (!before.frozen && value.transport?.queue.frozen && !value.pendingControl && value.state === "active") return notice("interruption", "后台工作中断，队列已冻结", [kind === "queue.frozen" ? "后台服务重启；需要核对后恢复，未知结果不会自动重试。" : "调用结果需要核对，队列已停止自动投递。"]);
  const configured = value.participants.flatMap(p => {
    const old = before.members.find(m => m.id === p.id);
    if (!old || old.configRevision === p.configRevision || !p.profile || !old.profile) return [];
    return [`${p.name}：模型 ${old.profile.model} → ${p.profile.model}；思考强度 ${effort(old.profile.reasoningEffort)} → ${effort(p.profile.reasoningEffort)}；上下文 ${contextLevel(old.profile.contextLevel)} → ${contextLevel(p.profile.contextLevel)}`];
  });
  if (configured.length) return notice("configuration", "成员配置已生效", configured);
  const settled = before.executions.flatMap(old => {
    const next = value.executions?.find(e => e.id === old.id);
    return next && !next.pendingControl && ["paused", "cancelled"].includes(next.state) ? [`第 ${value.transport?.messages.find(m => m.id === old.messageId)?.sequence ?? "未知"} 条消息的执行${next.state === "paused" ? "已暂停" : "已取消"}`] : [];
  });
  if (settled.length) return notice("control", "消息执行控制已完成", settled);
  return undefined;
}

const legacyTitles: Record<string, string> = {
  "conversation.created": "创建了会话", "conversation.invite": "添加了成员", "conversation.member.remove": "移除了成员",
  "conversation.primary.set": "设置了主 Agent", "conversation.history.grant": "更新了旧记录选择",
  "conversation.attachment.permissions": "更新了附件访问权限",
  "conversation.pause": "请求暂停会话", "conversation.resume": "请求恢复会话", "queue.frozen": "队列已冻结",
  "conversation.message.edit": "修改了排队消息", "conversation.message.cancel": "取消了排队消息", "conversation.retry": "请求重试消息",
};
function legacyNotice(event: ConversationEvent): Notice | undefined {
  const title = !event.createdAt && Object.hasOwn(legacyTitles, event.kind) ? legacyTitles[event.kind] : undefined;
  if (title) return { category: "control", title, details: ["旧版记录未保存操作时间或完整详情。"], actor: "client" };
  return undefined;
}

/** Session changes for the local details dialog. Delivery and message-level controls stay in chat. */
export function recentConversationActivity(value: Conversation) {
  const items: Array<{ sequence: number; createdAt?: string; title: string; details: string[] }> = [];
  const events = value.transport?.events ?? [];
  for (let i = events.length - 1; i >= 0 && items.length < 30; i--) {
    const event = events[i];
    if (event.kind === "queue.frozen" && event.payload.reason === "service_restart") continue;
    if (event.kind === "conversation.resume" && (event.notice?.actor === "desktop" || !event.notice)) {
      const prefix = "auto-resume:" + value.id + ":";
      if (event.requestId?.startsWith(prefix) && /^\d+$/.test(event.requestId.slice(prefix.length))) continue;
    }
    const notice = event.notice ?? legacyNotice(event);
    if (!notice || notice.category === "queue") continue;
    if (!event.notice && (event.kind.startsWith("conversation.message.") || event.kind === "conversation.retry")) continue;
    if (event.notice?.category === "control" && event.kind !== "conversation.pause" && event.kind !== "conversation.resume"
      && !(notice.actor === "runtime" && event.payload.conversationState === "paused")) continue;
    items.push({ sequence: event.sequence, createdAt: event.createdAt, title: notice.title, details: notice.details });
  }
  return { items };
}

export type TimelineEntry = { type: "message"; position: number; message: Message } | { type: "system"; position: number; event: ConversationEvent; legacy?: boolean };
export function conversationTimeline(value: Conversation, before: number, limit: number, pinnedMessageId?: string) {
  const entries: TimelineEntry[] = [], buckets = new Map<number, ConversationEvent[]>();
  const push = (entry: Omit<Extract<TimelineEntry, { type: "system" }>, "position"> | Omit<Extract<TimelineEntry, { type: "message" }>, "position">) => entries.push({ ...entry, position: entries.length + 1 } as TimelineEntry);
  for (const event of value.transport?.events ?? []) {
    if (event.notice && event.messageSequence !== undefined) {
      const bucket = buckets.get(event.messageSequence) ?? []; bucket.push(event); buckets.set(event.messageSequence, bucket);
    } else {
      const notice = legacyNotice(event);
      if (notice) push({ type: "system", legacy: true, event: { ...event, notice } });
    }
  }
  for (const event of buckets.get(0) ?? []) push({ type: "system", event });
  for (const message of value.transport?.messages ?? []) {
    push({ type: "message", message });
    for (const event of buckets.get(message.sequence) ?? []) push({ type: "system", event });
  }
  const end = Math.min(entries.length, before - 1), start = Math.max(0, end - limit), page = entries.slice(start, end);
  const pinned = pinnedMessageId && !page.some(entry => entry.type === "message" && entry.message.id === pinnedMessageId)
    ? entries.find(entry => entry.type === "message" && entry.message.id === pinnedMessageId) : undefined;
  const visible = pinned ? [pinned, ...(limit > 1 ? page.slice(-(limit - 1)) : [])] : page;
  const continuation = pinned ? visible.find(entry => entry !== pinned) : visible[0];
  const changedIds = new Set(visible.flatMap(entry => entry.type === "system" ? [entry.event.payload.messageId, entry.event.payload.revisedMessageId].filter((id): id is string => typeof id === "string") : []));
  return { revision: value.revision, entries: visible, messages: visible.flatMap(entry => entry.type === "message" ? [entry.message] : []),
    updates: (value.transport?.messages ?? []).filter(message => changedIds.has(message.id)), hasMore: start > 0,
    nextBefore: continuation?.position ?? (pinned && page[0] ? page[0].position + 1 : page[0]?.position ?? before) };
}
