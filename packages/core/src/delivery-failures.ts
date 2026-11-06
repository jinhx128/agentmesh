export function deliveryFailureReason(code: string): string {
  const reasons: Record<string, string> = {
    configuration: "成员配置或模型服务配置不可用，请检查Agent设置",
    capability: "成员能力验证缺失或已过期，请重新验证",
    resource: "工作目录许可被占用或身份变化，请到恢复中心核对",
    authentication: "模型服务认证未通过，请检查已有登录或环境配置",
    connection: "模型服务连接失败，请检查服务地址和网络；确认执行结果后再继续",
    session: "成员会话绑定待核对，请打开成员的会话恢复",
    preflight: "启动前准备失败，尚未创建模型进程",
    timeout: "调用超时，可能已执行；请先查看输出和动作证据",
    provider: "模型返回格式或会话身份验证失败，请核对成员会话",
    process: "调用进程失败，请核对退出和动作证据",
    unknown: "执行或提交结果未知，不可直接重试；先核对调用证据",
    queued: "新尝试已排队，等待成员可用，尚未实际启动",
    CONTEXT_LIMIT_REQUIRES_NEW_EPOCH: "当前可见上下文超出本回合上限，请缩小授权范围或开启新的成员 epoch",
    HISTORY_SCOPE_DENIED: "当前请求不在该成员的授权上下文中，不能自动重试",
    PARTICIPANT_NOT_FOUND: "目标成员已退出会话，不能自动重试",
    PROFILE_UNAVAILABLE: "成员配置未通过验证，不能启动本回合",
    starting: "尝试正在准备启动", running: "尝试正在执行", none: "尚无失败证据",
  };
  return reasons[code] ?? reasons.unknown;
}
