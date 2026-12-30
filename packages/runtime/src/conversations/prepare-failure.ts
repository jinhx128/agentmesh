/** Sanitized classification for provider preparation failures; never stores raw exception text. */
export interface PrepareFailureDetail {
  name: string;
  category: "launch" | "resource" | "prepare";
  systemCode?: string;
  retryable: boolean;
}
const TRANSIENT_SYSTEM_CODES = new Set(["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "ENOMEM", "ETIMEDOUT"]);
const LAUNCH_SYSTEM_CODES = new Set(["EACCES", "ENOENT", "ENOEXEC", "EPERM"]);
export function prepareFailureDetail(error: unknown): PrepareFailureDetail {
  let systemCode: string | undefined;
  for (let depth = 0, value: unknown = error; depth < 3 && value && typeof value === "object"; depth++) {
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" && /^E[A-Z0-9_]+$/.test(code)) { systemCode = code; break; }
    value = (value as { cause?: unknown }).cause;
  }
  const name = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
  const retryable = !!systemCode && TRANSIENT_SYSTEM_CODES.has(systemCode);
  const category = systemCode && LAUNCH_SYSTEM_CODES.has(systemCode) ? "launch" : retryable || name === "AbortError" || name === "TimeoutError" ? "resource" : "prepare";
  return { name, category, ...(systemCode ? { systemCode } : {}), retryable };
}
export function prepareFailureMessage(detail: PrepareFailureDetail): string {
  const label = detail.category === "launch" ? "无法启动工具进程" : detail.category === "resource" ? "系统资源暂时不足" : "启动前准备失败";
  return `工具${label}${detail.systemCode ? `（${detail.systemCode}）` : ""}，本次未向模型发送任何内容。`;
}
