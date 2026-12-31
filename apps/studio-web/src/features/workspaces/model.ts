import type { ConversationProfile, ConversationView } from "@agentmesh/sdk";
import type { StudioAgentSummary } from "../../api/agents.js";
import { contextLevelForAdapter } from "../agents/context-level.js";
import { suggestMemberName } from "../member-name.js";

export const memberInitial = (name: string) => Array.from(name)[0];
export const conversationDraftKey = (workspaceId: string, conversationId: string) => JSON.stringify([workspaceId, conversationId]);
export function memberProfileErrorMessage(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("CONTROL_PROVIDER_UNVERIFIED")) return "当前 CLI 版本与 AgentMesh 的会话执行协议不兼容，请改用其他受支持的工具。";
  if (message.includes("PROVIDER_AUTH_REQUIRED")) return "该 CLI 需要重新登录，请完成登录后刷新工具目录并重试。";
  if (message.includes("PROVIDER_UNAVAILABLE")) return "未找到可执行的 CLI 工具，请检查工具安装后重试。";
  if (message.includes("PROFILE_UNAVAILABLE")) return "工具配置暂时无法读取，请稍后重试。";
  if (message.includes("UNSUPPORTED_PROFILE")) return "所选模型或思考强度当前不可用，请重新选择工具配置。";
  if (message.includes("CONTEXT_LEVEL_UNSUPPORTED")) return "当前工具不支持所选的上下文加载方式，请切换为可用档位。";
  return undefined;
}
export function attemptCliReason(attempt?: { state: string; code?: string | null; cliError?: string; startedAt?: string | null; endedAt?: string | null }): string | undefined {
  if (!attempt) return;
  const cliError = ownStop(attempt.code, attempt.cliError) ? undefined : attempt.cliError;
  if (cliError) return deliveryExplanation(attempt.state, attempt.code, cliError);
  if (attempt.code === "timeout" && attempt.startedAt && attempt.endedAt) {
    const seconds = Math.round((Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt)) / 1000);
    if (Number.isFinite(seconds) && seconds >= 1) return `用了 ${spoken(seconds)}，这一步分到的时间用完了，还没交回结果。可以在设置 → 通用里调长每条请求的运行时间。`;
  }
  return undefined;
}
/** A timed-out call is stopped by AgentMesh, and the tool then reports its own cancellation; that is not the tool's error. */
const ownStop = (code?: string | null, cliError?: string) => code === "timeout" && cliError === "CANCELLED";
const spoken = (seconds: number) => seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分${seconds % 60 ? ` ${String(seconds % 60).padStart(2, "0")} 秒` : "钟"}`;
export function deliveryExplanation(kind: string, code?: string | null, cliError?: string): string {
  // The runtime's own version check, not CLI output.
  if (code === "TOOL_VERSION_UNVERIFIED" && cliError) return `本次未启动：${cliError}`;
  if (code === "NATIVE_BINDING_CONFIG_CHANGED" && cliError) return `本次未发送：${cliError}`;
  if (ownStop(code, cliError) || cliError === code) cliError = undefined;
  if (cliError) {
    const context = code === "timeout" ? "调用超时。最后的 CLI 报错：" : kind === "unknown" ? "执行结果待核对。CLI 报错：" : "CLI 报错：";
    return context + cliError;
  }
  if (code === "timeout") return "这一步分到的时间用完了，还没交回结果。可以在设置 → 通用里调长每条请求的运行时间。";
  if (kind === "unknown" && code === "SERVICE_RESTART") return "执行中断，结果待确认。可展开本条消息的投递证据查看，不会自动重发。";
  if (code === "WORKSPACE_UNAVAILABLE") return "本次未启动：工作空间目录无法访问，请检查目录是否存在及系统文件访问权限。修复后可修改消息重新发送。";
  if (code === "WORKSPACE_IDENTITY_CHANGED") return "本次未启动：工作空间目录身份与登记记录不一致，请重新选择原目录并核对，再修改消息重新发送。";
  if (code === "NATIVE_OFFLINE_UNSUPPORTED") return cliError ? `本次未启动：${cliError}` : "本次未启动：该工具不能让命令离线运行。请在成员设置里打开它的命令联网，或改用 Codex / Claude Code。";
  if (code === "PROVIDER_AUTH_REQUIRED") return "需要重新登录：该工具的登录已失效，请在终端里重新登录对应 CLI，再点「重试」。";
  if (code === "PROVIDER_ROUTE_CONFIG_UNREADABLE") return "本次未启动：服务设置文件暂时无法读取或解析（可能正在被写入），请稍后重试这条消息。";
  if (code === "NATIVE_BINDING_CONFIG_CHANGED") return "工具的服务配置与该成员原会话不同，这条消息还没有发送。只换凭据或键顺序会直接沿用；地址或账号变化时，改回原配置后点「重试」，或在设置 → 通用里打开「服务配置变化时沿用原会话」；也可以确认换新会话后重试。";
  if (code === "NATIVE_BINDING_BLOCKED") return "本次未启动：原工具会话的上次调用尚未完成安全核对。请查看本条消息的执行回执，确认退出后优先继续原会话。";
  if (code === "NATIVE_BINDING_MISSING") return "本次未启动：原成员会话绑定丢失，请核对备份；不会自动新建或重复发送。";
  if (code === "NATIVE_BINDING_IDENTITY_CHANGED") return "本次未启动：成员会话或工作目录身份已变化，请在成员设置中核对绑定。";
  if (code === "NATIVE_BINDING_PERMISSIONS_CHANGED") return "本次未启动：成员会话私有目录权限发生变化，请核对目录权限。";
  if (code === "PROVIDER_PROTOCOL_INVALID") return "工具已运行，但回复格式、会话身份或原生工具活动未通过校验。请先核对调用证据，避免重复执行。";
  if (code === "PROVIDER_RESPONSE_INVALID") return "成员回复格式不符合要求，其中的操作未执行。原工具会话已保留，可修改消息后重新发送。";
  if (code === "TOOL_VERSION_UNVERIFIED") return "本次未启动：该成员的 CLI 版本缺少 AgentMesh 需要的选项，请更新该 CLI 或改用其他成员。";
  if (code === "PROVIDER_PREPARE_FAILED") return "本次未启动：工具准备失败，请检查工具安装、配置及已有登录。";
  if (code === "PROVIDER_QUOTA_EXHAUSTED") return "模型服务的本周期配额已用完。配额恢复后，可在原会话重试。";
  if (code === "PROVIDER_ACCESS_DENIED") return "模型服务拒绝访问。请检查供应商登录及模型访问权限，然后在原会话重试。";
  if (code === "PROVIDER_FAILED") return "工具执行失败，请核对退出记录及模型服务状态。";
  if (code === "IMAGE_INPUT_ORIGINAL_TOO_LARGE") return "原图超过 32 MiB，请缩小后重新添加。";
  if (code === "IMAGE_INPUT_TOO_LARGE") return "图片未发送：本轮图片超出模型输入预算，请分条发送。";
  if (code === "IMAGE_INPUT_PREVIEW_FAILED") return "原图已保留，但无法生成模型可读的预览。请缩小图片尺寸或重新导出后再发送。";
  if (code === "IMAGE_INPUT_PROCESSOR_UNAVAILABLE") return "原图已保留，但本机图片处理组件无法加载。请修复安装后重试。";
  if (code === "IMAGE_INPUT_INVALID") return "图片内容无法识别，请重新选择 PNG、JPEG、GIF 或 WebP 图片。";
  if (code === "IMAGE_INPUT_UNSUPPORTED") return "当前工具无法接收图片，请更换支持图片的工具或模型。";
  if (code === "NATIVE_SESSION_UNAVAILABLE") return "原工具会话无法读取或不存在，本次未取得回复。可以确认新建工具会话后继续当前消息，或取消本次并恢复原配置。";
  if (code === "NATIVE_PROFILE_SWITCH_UNSUPPORTED") return "当前工具会话不支持直接切换到新配置。可以确认新建工具会话后继续当前消息，或取消本次并恢复原配置。";
  if (code === "OPENCODE_MODEL_UNSUPPORTED") return "新模型在当前 OpenCode 会话中不可用，请检查 OpenCode 模型配置或更换模型后再试。";
  if (code === "OPENCODE_EFFORT_UNSUPPORTED") return "新思考强度在当前 OpenCode 会话中不可用，请改用支持的思考强度。";
  if (code === "OPENCODE_AGENT_UNAVAILABLE") return "OpenCode 缺少 AgentMesh 需要的 agent 配置，请检查 OpenCode 配置。";
  if (code === "AGY_MODEL_UNSUPPORTED") return "新模型在当前 Antigravity 会话中不可用，请检查工具版本或模型配置。";
  if (code === "AGY_EFFORT_UNSUPPORTED") return "新思考强度在当前 Antigravity 会话中不可用，请改用支持的思考强度。";
  if (code === "OPENCODE_ACP_LOAD_FAILED" || code === "AGY_ACP_LOAD_FAILED") return "载入原工具会话失败，本次未发送消息；请稍后重试，原会话仍然保留。";
  if (code === "CONTROL_PROVIDER_UNVERIFIED") return "该工具当前不能用于会话（只支持 macOS / Linux 上的 Codex、Claude Code、OpenCode、Antigravity）。";
  if (code === "UNSUPPORTED_PROFILE") return "该工具或模型不能执行会话任务。请更换为受支持的工具与模型。";
  const descriptions: Record<string, string> = {
    connection: "连接失败，消息与原请求身份保留；连接恢复后可核对或重试原请求。",
    authentication: "工具认证失败，请先登录对应 CLI，再明确重试尚未启动的请求。",
    permit: "工作目录的写许可正被占用，需等待或在恢复中心核对持有者。",
    capability: "工具能力未通过当前会话要求，请检查工具、模型和支持的参数。",
    timeout: "调用超时；先核对实际 attempt 是否已启动，不能直接重复副作用。",
    unknown: "结果未知，保留记录并先核对原 attempt，不自动重新执行。",
    queued: "消息已持久接收并排队；接受回执不表示模型已执行。",
  };
  return descriptions[kind] ?? "请查看该消息的实际调用证据和恢复状态。";
}
export function conversationHasUnresolvedUnknown(conversation: ConversationView): boolean {
  const projected = conversation.executionRecovery?.unknownBlocked;
  if (projected !== undefined) return projected;
  const closedExecutions = new Set((conversation.executions ?? []).filter(execution => execution.manualClose).map(execution => execution.id));
  const closedRoots = new Set((conversation.executions ?? []).filter(execution => execution.manualClose).map(execution => execution.rootMessageId));
  const unconfirmed = (attempt: { state?: string | null; code?: string | null }) => attempt.state === "unknown" || attempt.code === "RESULT_UNCONFIRMED";
  if (conversation.executionRecovery?.unconfirmedExecutionIds?.some(id => !closedExecutions.has(id))) return true;
  if (conversation.executionRecovery?.unconfirmedRootMessageIds?.some(id => !closedRoots.has(id))) return true;
  const turns = (conversation as { turns?: Array<{ state?: string; failureCode?: string; executionId?: string }> }).turns ?? [];
  if (turns.some(turn => (turn.state === "unknown" || turn.failureCode === "RESULT_UNCONFIRMED") && !(turn.executionId && closedExecutions.has(turn.executionId)))) return true;
  return conversation.transport?.messages?.some(message => !closedRoots.has(message.id) && !(message.executionId && closedExecutions.has(message.executionId))
    && (message.status === "unknown" || message.classificationAttempts?.some(attempt => attempt.state === "unknown")
      || message.attempts?.some(unconfirmed) || message.deliveries?.some(delivery => delivery.state === "unknown"))) === true;
}

export function shouldAutoResumeOnOpen(conversation: ConversationView): boolean {
  return conversation.state === "active"
    && !conversation.pendingControl
    && conversation.transport?.queue.frozen === true
    && conversation.transport.queue.reason === "service_restart"
    && !conversationHasUnresolvedUnknown(conversation);
}

export interface WorkspaceMeta { id: string; path: string; label: string; dev: number; ino: number; enabled?: boolean }
/** The runtime lists workspaces most-recently-used first. */
export function defaultWorkspaceId(workspaces: WorkspaceMeta[]): string {
  return workspaces[0]?.id ?? "";
}
export interface ToolOption { id: string; name: string; found: boolean; supported: boolean; version: string; diagnostic?: string; unsupportedReason?: string }
export interface ToolModels { toolId: string; models: string[]; reasoningEfforts: string[]; modelReasoningEfforts?: Record<string, string[]>; modelLabels?: Record<string, string>; diagnostic?: string; diagnosticCode?: string }

export function memberReasoningEfforts(catalog: ToolModels | undefined, model: string): string[] {
  if (!model) return ["none"];
  if (catalog?.modelReasoningEfforts) return Object.hasOwn(catalog.modelReasoningEfforts, model) ? catalog.modelReasoningEfforts[model] : ["none"];
  return catalog?.reasoningEfforts ?? ["none"];
}
/** A member whose model is still empty takes the first one its tool reports, so the form starts out complete. */
export function withFirstModel<T extends { model: string; reasoningEffort: string }>(member: T, catalog: ToolModels | undefined): T | undefined {
  const model = catalog?.models[0];
  return model && !member.model ? { ...member, model, reasoningEffort: "none" } : undefined;
}
export interface MemberChoice extends ConversationProfile {
  permissionMode?: ConversationView["permissionMode"];
  name: string;
  nameCustomized?: boolean;
  /** Audit-only origin of the initial field fill; the member never re-reads the Agent. */
  sourceAgentId?: string;
  /** @deprecated legacy snapshots only */
  responsibility?: string;
}

function copyProfile(profile: ConversationProfile): ConversationProfile {
  return {
    toolId: profile.toolId,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort,
    contextLevel: profile.contextLevel ?? "full",
    ...(profile.command === undefined ? {} : { command: profile.command }),
    ...(profile.args === undefined ? {} : { args: [...profile.args] }),
    ...(profile.env === undefined ? {} : { env: [...profile.env] }),
  };
}

export function memberProfile(member: ConversationProfile): ConversationProfile {
  return copyProfile(member);
}

/** Turns a global Agent into an editable snapshot for the current conversation draft. */
export function memberChoiceFromAgent(agent: StudioAgentSummary): MemberChoice {
  const profile: ConversationProfile = {
    toolId: agent.adapter,
    model: agent.model ?? "",
    reasoningEffort: agent.reasoning_effort ?? "none",
    contextLevel: contextLevelForAdapter(agent.context_level, agent.adapter, "conversation"),
    command: agent.command,
    args: [...agent.args],
    env: [...agent.env],
  };
  return {
    ...profile,
    name: agent.label,
    nameCustomized: true,
    sourceAgentId: agent.id,
  };
}

/** Session-only CLI override: provenance stays, while adapter-specific Agent args are not carried across. */
export function memberChoiceWithTool(member: MemberChoice, toolId: string): MemberChoice {
  const contextLevel = contextLevelForAdapter(member.contextLevel, toolId, "conversation");
  if (!member.sourceAgentId || toolId === member.toolId) return { ...member, toolId, contextLevel, model: "", reasoningEffort: "none" };
  return { ...member, toolId, contextLevel, model: "", reasoningEffort: "none", command: undefined, args: undefined, env: undefined };
}

/** Fills the default tool and keeps its context level valid when the catalog arrives late. */
export function memberWithDefaultTool(member: MemberChoice, toolId: string): MemberChoice {
  const nextLevel = contextLevelForAdapter(member.contextLevel, member.toolId || toolId, "conversation");
  if (member.toolId) return member.contextLevel === nextLevel ? member : { ...member, contextLevel: nextLevel };
  return { ...member, toolId, contextLevel: nextLevel };
}

/** Repeated use of one preset gets distinct member names; it remains an independent snapshot. */
export function uniqueMemberName(name: string, existingNames: string[]): string {
  const base = (name.trim() || "新成员").slice(0, 150), used = new Set(existingNames.map(value => value.trim()));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base} ${suffix}`)) suffix++;
  return `${base} ${suffix}`;
}

export type MemberParticipantInput = {
  profileId: string;
  name: string;
  permissionMode?: ConversationView["permissionMode"];
  responsibility?: string;
  sourceAgentId?: string;
  profile?: ConversationProfile;
};

/**
 * Selecting an Agent only fills this member's fields. The full snapshot travels with the request;
 * sourceAgentId is provenance and never triggers another Agent lookup.
 */
export function memberParticipantInput(member: MemberChoice): MemberParticipantInput {
  const name = member.name.trim();
  const permissionMode = member.permissionMode;
  return {
    profileId: "direct",
    name,
    ...(permissionMode ? { permissionMode } : {}),
    ...(member.sourceAgentId ? { sourceAgentId: member.sourceAgentId } : {}),
    profile: memberProfile(member),
  };
}

export function defaultConversationToolId(tools: ToolOption[]): string {
  return tools.find(tool => tool.found && tool.supported)?.id ?? "";
}

export function defaultMemberName(toolId: string, model = "", reasoningEffort = ""): string {
  return suggestMemberName(toolId, model, reasoningEffort);
}

export const MAX_CONVERSATION_MEMBERS = 5;
export const MAX_DRAFT_MEMBERS = MAX_CONVERSATION_MEMBERS;

export type DraftMemberIssueField = "name" | "tool" | "model" | "reasoning" | "duplicate";
export interface DraftMemberIssue { index: number; field: DraftMemberIssueField; message: string }

export function draftMemberIssue(members: MemberChoice[]): DraftMemberIssue | undefined {
  if (!members.length) return { index: 0, field: "tool", message: "请先添加成员。" };
  const names = new Set<string>();
  for (const [index, member] of members.entries()) {
    const name = member.name.trim();
    if (!member.toolId.trim()) return { index, field: "tool", message: `成员 ${index + 1}：请选择工具。` };
    if (!member.model.trim()) return { index, field: "model", message: `成员 ${index + 1}：请选择模型。` };
    if (!name) return { index, field: "name", message: `成员 ${index + 1}：请填写名称。` };
    if (names.has(name)) return { index, field: "duplicate", message: `成员 ${index + 1}：名称重复，请修改。` };
    names.add(name);
  }
  return undefined;
}

/** A selection that the refreshed tool catalog no longer offers must be fixed before sending, at the field itself. */
export function catalogMemberIssue(members: MemberChoice[], models: Record<string, ToolModels>): DraftMemberIssue | undefined {
  for (const [index, member] of members.entries()) {
    const catalog = models[member.toolId];
    if (!catalog?.models.length) continue;
    if (member.model && !catalog.models.includes(member.model))
      return { index, field: "model", message: `成员 ${index + 1}：模型不可用，请重新选择。` };
    if (member.model && member.reasoningEffort !== "none" && !memberReasoningEfforts(catalog, member.model).includes(member.reasoningEffort))
      return { index, field: "reasoning", message: `成员 ${index + 1}：思考强度不可用，请重新选择。` };
  }
  return undefined;
}

export function removeDraftMember(state: { members: MemberChoice[]; active: number; primary: number }, index: number) {
  if (state.members.length <= 1 || !Number.isInteger(index) || index < 0 || index >= state.members.length) return state;
  const members = state.members.filter((_, memberIndex) => memberIndex !== index);
  const active = state.active === index ? Math.min(index, members.length - 1) : state.active > index ? state.active - 1 : state.active;
  const primary = state.primary === index ? 0 : state.primary > index ? state.primary - 1 : state.primary;
  return { members, active, primary };
}
