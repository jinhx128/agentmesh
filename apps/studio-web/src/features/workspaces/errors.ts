import { StudioApiError } from "../../api/client.js";
import { isRuntimeConnectionError } from "./connection.js";
import { memberProfileErrorMessage, type MemberChoice } from "./model.js";

const messages: Record<string, string> = {
  INVALID_PACKAGE_ORIGIN: "请使用有效的 HTTPS 包源地址，仅含主机和可选端口。",
  PACKAGE_ORIGIN_LIMIT: "当前工作空间最多信任 32 个自定义包源，请先移除不再使用的来源。",
  FULL_ACCESS_CONFIRMATION_REQUIRED: "请重新核对将获得完全访问的成员并确认。",
  PERMISSION_ROOT_CHANGED: "工作目录已变化。请重新选择并核对目录后设置权限。",
  CONFIRM_SETTING_CHANGED: "确认修改或命令网络设置已变化，编辑草稿已保留，请重新核对后再提交。",
  MESSAGE_NOT_LATEST: "这条消息已不是最近一条可修改消息。编辑草稿已保留，请复制草稿或回到最新消息操作。",
  MESSAGE_NOT_EDITABLE: "这条消息已被修订或不是可修改的用户消息，编辑草稿已保留。",
  MESSAGE_NOT_ROOT: "这里只能修改原始根消息。请找到发起这棵任务树的消息后统一修改。",
  MESSAGE_REVISION_CONFLICT: "这条消息已被修改，编辑草稿已保留。请对照最新版本后重新打开修改。",
  MESSAGE_REVISION_LOCKED: "这条消息正在处理或尚待核对，请先等待暂停成功并核对结果。编辑草稿已保留。",
  MESSAGE_REVISION_WAITING: "原请求仍在停止，请等待退出确认后再提交修改，草稿已保留。",
  MESSAGE_REVISION_LIMIT: "这条消息的版本数量已达上限，请保留草稿并另发消息。",
  MESSAGE_SUPERSEDED: "这条消息已有修正版，请到最新版本继续操作。",
  RETRY_BINDING_CONFIG_CHANGED: "工具的服务配置仍与该成员原会话不同，这条消息没有重新排队。改回原配置后可以直接重试，也可以换新会话重试。",
  RETRY_BINDING_STALE: "成员或会话状态已变化，请重新打开消息详情核对。",
  RETRY_REQUIRES_UNSPAWNED: "这条消息当前无法重试，请重新查看执行记录。",
  PRIMARY_CHANGE_BUSY: "请先完成或取消当前请求，再切换主 Agent；结果待核对时请到原请求查看。",
  PRIMARY_REVISION_CONFLICT: "主 Agent 已变化，草稿已保留。请核对新的协调者和附件授权后再发送。",
  COORDINATION_CLIENT_UPGRADE_REQUIRED: "请更新客户端后再发送多成员请求。",
  PRIMARY_REVISION_REQUIRED: "请刷新会话，核对主 Agent 后再发送。",
  EXECUTION_RETRY_UNSAFE: "这轮请求的状态已变化。请先核对执行详情。",
  EXECUTION_REVISION_CONFLICT: "请求状态已更新，请刷新后核对再继续。",
  RESUME_TARGET_UNAVAILABLE: "继续目标已变化或已不可恢复，请刷新后核对。",
  MEMBERS_RUNNING: "仍有成员请求正在运行，请等待完成后再继续。",
  HISTORY_SCOPE_DENIED: "请核对历史授权，确保协调者和所选成员均可读取此次引用的内容。",
  REQUEST_EXIT_UNCONFIRMED: "关联进程的退出尚未确认，请先在原请求旁核对执行证据。",
  REQUEST_REVISION_CONFLICT: "请求状态已更新，请核对最新结果后再操作。",
  REQUEST_TERMINAL: "请求已结束，请核对现有结果。",
  REQUEST_ALREADY_CLOSED: "此请求已人工结束，已有结果和执行证据已保留。",
  EXECUTION_NOT_ACTIVE: "请求当前已暂停，请先继续或取消后再处理会话选择。",
  WORK_NOT_ACTIVE: "当前工作已暂停或正在停止，请先继续或取消后再处理会话选择。",
  EXECUTION_REPLY_NOT_WAITING: "这条请求当前不在等待补充，请核对最新状态后再操作。",
  DELEGATION_WAIT_CYCLE: "成员队列出现等待循环，请调整分工或取消相关请求后再继续。",
  COORDINATION_SETTING_CHANGED: "主 Agent 协调设置已变化，请核对收件人后重新发送。",
  FROZEN_ROUTING_IMMUTABLE: "这条消息的接收关系已确定，请取消后重新选择成员发送。",
  TOOL_DISCOVERY_UNAVAILABLE: "工具列表暂时无法读取，请稍后刷新工具配置。",
  REVISION_CONFLICT: "会话内容或状态已更新，请核对最新状态后再操作。",
  DUPLICATE_MEMBER_NAME: "成员名称重复，请修改名称后再试。",
  WORKSPACE_UNAVAILABLE: "工作空间目录无法访问，请检查目录是否存在及系统文件访问权限。",
  WORKSPACE_RECONFIRM_MISMATCH: "所选文件夹与原工作空间不一致，请选择原来的文件夹。",
  WORKSPACE_IDENTITY_CHANGED: "工作空间目录身份与登记记录不一致，请重新选择原目录并核对。消息未自动重发。",
  WORKSPACE_NOT_FOUND: "工作空间已不可用，请重新选择工作空间。",
  WORKSPACE_IDENTITY_INVALID: "目录未通过工作空间校验，请重新选择目录并核对。",
  SERVICE_DRAINING: "本地服务正在停止，请等待重新连接后再重试。",
  CONVERSATION_DELETED: "此会话已删除，请切换到其他会话。",
  CONVERSATION_DELETING: "此会话正在删除，请等待完成后再操作。",
  CONVERSATION_NOT_ACTIVE: "此会话当前不能接收新消息，请先核对会话状态。",
  CONTROL_PENDING: "上一项会话操作尚未完成，请等待状态更新。",
  WAITING_RECONCILE: "上次调用的结果尚未确认，请先在消息详情中核对。",
  INVALID_ROUND_COORDINATOR: "本轮协调人必须在所选成员中。请核对成员和协调设置后再发送。",
  ROUND_COORDINATOR_UNAVAILABLE: "本轮协调人已退出，无法沿用原分工重试。请另发一条消息并选择协调人。",
  INVALID_RECIPIENT: "所选成员已不可用，请重新选择接收成员。",
  PARTICIPANT_NOT_FOUND: "成员已被移除，请核对当前成员后再操作。",
  REQUEST_ID_CONFLICT: "原请求与当前内容不一致，请先核对会话中的消息和状态。",
  ATTACHMENT_PERMISSION_SCOPE: "接收成员没有附件访问权限，请在附件设置中授权后再发送。",
  ATTACHMENT_SCOPE_DENIED: "无法访问此附件，请核对附件权限及所属会话。",
  ATTACHMENT_PERMISSION_CONFLICT: "附件权限已更新，请刷新并核对后再操作。",
  ATTACHMENT_NOT_READY: "附件尚未上传完成，请等待上传完成后再发送。",
  ATTACHMENT_NOT_FOUND: "附件已不存在，请移除后重新添加。",
  ATTACHMENT_IN_USE: "附件已被消息引用，不能删除。",
  ATTACHMENT_NOT_REMOVABLE: "该附件不能从会话中删除。",
  UPLOAD_SOURCE_CHANGED: "附件内容已变化，请移除后重新添加。",
  UPLOAD_CANCELLED: "附件上传已取消。",
  REQUEST_TOO_LARGE: "内容或附件过大，请减少内容或附件后再发送。",
  SESSION_EPOCH_CONFLICT: "成员配置已更新，请重新打开成员设置或刷新会话，核对后再操作。",
  PARTICIPANT_TOOL_FIXED: "已有成员的 CLI 工具不能直接更换，请添加新成员。",
  SESSION_REPLACEMENT_REQUIRED: "此配置需要新建成员会话绑定，请在成员设置中确认后保存。",
  SESSION_REPLACEMENT_CONFIRMATION_REQUIRED: "成员会话状态已变化，请刷新后重试。",
  SESSION_DECISION_NOT_FOUND: "这条消息的会话处理记录已不存在，请刷新后核对。",
  SESSION_DECISION_NOT_PENDING: "这项新建会话操作已处理或状态已变化，请刷新后核对。",
  SESSION_DECISION_STALE: "成员配置或会话状态已变化，请刷新后重新核对。",
  SESSION_DECISION_PENDING: "当前消息正在等待选择是否新建工具会话，请先处理该选择。",
};

/** Translate expected failures without exposing arbitrary server output. */
export function conversationErrorMessage(error: unknown, options: { reading?: boolean; fallback?: string } = {}): string {
  const fallback = options.fallback ?? "请求未完成，请核对消息与会话状态后再试。";
  if (isRuntimeConnectionError(error)) return options.reading && !String(error).includes("操作未收到确认")
    ? "正在重新连接本地服务，请稍候。" : "正在重新连接本地服务。刚才的操作未收到确认，恢复后请核对消息与会话状态。";
  if (error instanceof StudioApiError && error.kind === "auth") return "应用与本地服务的连接凭据已失效，请重新打开应用连接。";
  if (error instanceof StudioApiError && error.kind === "parse") return options.reading ? "本地服务返回的数据无法读取，请刷新后再试。" : "操作未收到确认，本地服务返回了无法识别的结果，请先核对状态。";
  const profile = memberProfileErrorMessage(error);
  if (profile) return profile;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const code = message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/)?.[0];
  if (code) return messages[code] ?? fallback;
  // Only already-localized UI messages may pass through. HTTP failures always
  // use a known translation or fallback, even if a server includes Chinese.
  if (!(error instanceof StudioApiError) && /^[\u3400-\u9fff]/u.test(message) && message.length <= 180 && !/[\r\n]/.test(message)) return message;
  return fallback;
}

export function conversationCreationFailure(error: unknown, members: Pick<MemberChoice, "name">[]) {
  const index = error instanceof StudioApiError ? error.details?.participantIndex : undefined;
  const participantIndex = typeof index === "number" && Number.isInteger(index) && index >= 0 && index < members.length ? index : undefined;
  const message = conversationErrorMessage(error);
  return { message: participantIndex === undefined ? message : `成员“${members[participantIndex].name || `成员 ${participantIndex + 1}`}”：${message}`,
    participantIndex, refreshTools: !!memberProfileErrorMessage(error) };
}
