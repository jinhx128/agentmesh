import { stripVTControlCharacters } from "node:util";
import { redactRoomContext } from "../member-sessions/context.js";

// A diagnostic is display-only. It must never affect session ownership, retry or tool execution.
const limit = 500;
type Env = Record<string, string | undefined>;
function clean(value: unknown, env: Env): string | undefined {
  if (typeof value !== "string" || value.length > 65536) return;
  const text = stripVTControlCharacters(value).trim();
  if (!text || /^[{[<]/.test(text) || /-----BEGIN .*PRIVATE KEY-----/.test(text)) return;
  const secrets = Object.entries(env).filter(([key, v]) => /key|token|passw|secret|credential|cookie|auth/i.test(key) && v && v.length >= 4).map(([, v]) => v!);
  // A CLI may append the serialized request to its error. Keep the reason, never the request payload.
  const diagnostic = text.split(/(?:\s+(?:request(?: body| payload)?|headers|prompt)\s*[:=]\s*[{["']|[,{]\s*"(?:messages|prompt|request|headers|input)"\s*:)/i, 1)[0];
  const line = redactRoomContext(diagnostic
    .replace(/\b(?:Bearer|Basic)\s+[\w./+~=-]+/gi, "[REDACTED]")
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, url => { try { return new URL(url).origin; } catch { return "[URL]"; } })
    .replace(/\b(?:cookie|set-cookie|proxy-authorization)\s*:[^\r\n]*/gi, "[REDACTED]")
    .replace(/\b(?:session[_-]?id|token|signature|credential)\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&]+)/gi, "[REDACTED]")
    .replace(/\b(?:ses_[\w-]{8,}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/gi, "[ID]"), { secretValues: secrets }).content
    .split(/[\r\n]/, 1)[0].replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return line || undefined;
}
function bodyMessage(body: unknown): unknown {
  if (typeof body === "string" && /^\s*[{[]/.test(body)) {
    try { body = JSON.parse(body); } catch { return; }
  }
  if (typeof body === "string") return body;
  if (body && typeof body === "object" && "error" in body) {
    const error = body.error;
    if (error && typeof error === "object" && "message" in error) return error.message;
    if (typeof error === "string") return error;
  }
  if (body && typeof body === "object" && "message" in body) return body.message;
  return undefined;
}
function nativeLine(tool: string, line: string, env: Env): string | undefined {
  if (!line.startsWith("{") || line.length > 131072) return;
  try {
    const r = JSON.parse(line);
    if (tool === "opencode-cli" && r.type === "error") {
      const e = r.error, status = e?.status ?? e?.data?.statusCode;
      const message = clean(bodyMessage(e?.response?.body ?? e?.data?.responseBody), env) ?? clean(e?.data?.message ?? e?.message, env);
      const http = Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}` : undefined;
      return [http, message].filter(Boolean).join(" · ") || undefined;
    }
    if (tool === "codex-cli" && (r.type === "turn.failed" || r.type === "error")) return clean(r.error?.message ?? r.message, env);
    if (tool === "claude-code-cli" && r.type === "result" && r.is_error === true) {
      const messages = Array.isArray(r.errors) ? r.errors.map((e: unknown) => clean(e, env)).filter(Boolean) : [];
      return messages.join("；") || clean(r.result, env);
    }
    // Workers report the CLI's own error text this way for every tool.
    if (r.event === "rpc_error") return clean(bodyMessage(r.message) ?? r.message, env);
  } catch { /* A partial event or normal chat output is not an error message. */ }
  return undefined;
}

export function cliFailureDetail(tool: string, output: { stdout: string; stderr: string; exitCode?: number | null }, env: Env = {}): string | undefined {
  let detail: string | undefined;
  const events = output.stdout.trimEnd().split("\n").reverse();
  // A successful CLI can emit retry errors before its final reply. A later AgentMesh
  // validation failure must not be attributed to one of those recovered errors.
  for (const line of output.exitCode === 0 ? events.slice(0, 1) : events) {
    if ((detail = nativeLine(tool, line.trim(), env))) break;
  }
  if (!detail && output.exitCode !== 0) {
    const lines = stripVTControlCharacters(output.stderr).trim().split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
    // Do not publish stack traces, request dumps, successful output or incidental debug lines.
    lines.reverse();
    for (const line of lines) {
      if (!line.startsWith("{") || line.length > 131072) continue;
      try {
        const log = JSON.parse(line);
        if (log?.level !== "error" && log?.level !== "fatal") continue;
        detail = clean(log.error?.message ?? log.message ?? log.msg, env);
        if (detail) break;
      } catch { /* Not a structured diagnostic. */ }
    }
    const diagnostic = lines.find(line => !/^(?:at |[<{[]|(?:TRACE|DEBUG|INFO|WARN)\b)/i.test(line)
      && /\b(?:error|fatal|failed|denied|refused|not found|unavailable|unauthorized|forbidden|quota|limit exceeded|ENOTFOUND|EAI_AGAIN|ECONN\w+|ETIMEDOUT|AGY_\w+|PROVIDER_AUTH_REQUIRED)\b|错误|失败|超时|拒绝|配额/i.test(line));
    const single = lines.length === 1 && !/^(?:at |[<{[]|(?:TRACE|DEBUG|INFO|WARN)\b)/i.test(lines[0]) ? lines[0] : undefined;
    detail ??= clean(diagnostic ?? single, env);
    if (!detail && output.exitCode && /^(?:error|fatal):[^\r\n]+$/i.test(output.stdout.trim())) detail = clean(output.stdout, env);
  }
  return detail && detail.length > limit ? detail.slice(0, limit - 1) + "…" : detail;
}
