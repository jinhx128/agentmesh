import type { ConversationView } from "@agentmesh/sdk";

export const conversationDraftKey = (workspaceId: string, conversationId: string) => JSON.stringify([workspaceId, conversationId]);
export function memberProfileErrorMessage(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("CONTROL_PROVIDER_UNVERIFIED")) return "当前 CLI 版本与 AgentMesh 的会话执行协议不兼容，请改用其他受支持的工具。";
  if (message.includes("PROVIDER_UNAVAILABLE")) return "未找到可执行的 CLI 工具，请检查工具安装后重试。";
  if (message.includes("PROFILE_UNAVAILABLE")) return "工具配置暂时无法读取，请稍后重试。";
  if (message.includes("UNSUPPORTED_PROFILE")) return "工具配置暂不可用，请核对工具和模型后再邀请。";
  return undefined;
}
export function deliveryExplanation(kind: string, code?: string | null): string {
  if (code === "IMAGE_INPUT_TOO_LARGE") return "图片未发送：单张图片最多 5 MiB，每条消息最多 8 张、合计 16 MiB。请减少图片或压缩后重新发送。";
  if (code === "IMAGE_INPUT_INVALID") return "图片内容无法识别，请重新选择 PNG、JPEG、GIF 或 WebP 图片。";
  if (code === "IMAGE_INPUT_UNSUPPORTED") return "当前工具无法接收图片，请更换支持图片的工具或模型。";
  if (code === "NATIVE_SESSION_UNAVAILABLE") return "该成员原有的工具会话无法读取或目录已变化，消息未发送。请在成员管理中核对并明确重新建立会话。";
  if (code === "CONTROL_PROVIDER_UNVERIFIED") return "该成员的工具配置未通过受控会话验证。请重新选择受支持的工具与模型并完成验证；旧尝试已保留。";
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
export function shouldAutoResumeOnOpen(conversation: ConversationView): boolean {
  return conversation.state === "active"
    && !conversation.pendingControl
    && conversation.transport?.queue.frozen === true
    && conversation.transport.queue.reason === "service_restart"
    && !conversation.transport.messages.some(message => message.status === "unknown" || message.classificationAttempts?.some(attempt => attempt.state === "unknown"));
}

export interface WorkspaceMeta { id: string; path: string; label: string; dev: number; ino: number; enabled?: boolean }
export interface ToolOption { id: string; name: string; found: boolean; supported: boolean; version: string; diagnostic?: string; unsupportedReason?: string }
export interface ToolModels { toolId: string; models: string[]; reasoningEfforts: string[]; modelReasoningEfforts?: Record<string, string[]>; diagnostic?: string }

export function memberReasoningEfforts(catalog: ToolModels | undefined, model: string): string[] {
  if (!model) return ["none"];
  if (catalog?.modelReasoningEfforts) return Object.hasOwn(catalog.modelReasoningEfforts, model) ? catalog.modelReasoningEfforts[model] : ["none"];
  return catalog?.reasoningEfforts ?? ["none"];
}
export interface MemberChoice { name: string; toolId: string; model: string; reasoningEffort: string; nameCustomized?: boolean; /** @deprecated legacy snapshots only */ responsibility?: string }

export function defaultConversationToolId(tools: ToolOption[]): string {
  return tools.find(tool => tool.id === "claude-code-cli" && tool.found && tool.supported)?.id
    ?? tools.find(tool => tool.found && tool.supported)?.id
    ?? "";
}

export function defaultMemberName(model: string): string {
  return model.trim();
}

export const MAX_DRAFT_MEMBERS = 5;

export function draftMemberIssue(members: MemberChoice[]): { index: number; message: string } | undefined {
  if (!members.length) return { index: 0, message: "请先添加一位成员。" };
  const names = new Set<string>();
  for (const [index, member] of members.entries()) {
    const name = member.name.trim();
    if (!name || !member.toolId.trim() || !member.model.trim()) {
      return { index, message: `请先完成成员 ${index + 1} 的配置：填写名称并选择工具和模型。` };
    }
    if (names.has(name)) return { index, message: `成员 ${index + 1} 的名称与其他成员重复，请修改名称。` };
    names.add(name);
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
