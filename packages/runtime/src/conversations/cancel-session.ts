import type { InvocationProcessResult } from "../invocations/process.js";

type RecordValue = Record<string, any>;
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);

export function confirmedConversationCancellation(output: Pick<InvocationProcessResult,
  "spawned" | "cancelled" | "closeConfirmed" | "processGroupGone" | "timedOut" | "overflow" | "observerFailed" | "stopReason" | "diagnostics">): boolean {
  return output.spawned === true && output.cancelled === true && output.closeConfirmed === true && output.processGroupGone === true
    && output.timedOut === false && output.overflow === false && output.observerFailed === false && output.stopReason === "cancelled"
    && output.diagnostics?.error === null;
}

/** Only observes identity. A cancelled stream never supplies a final reply or actions. */
export function cancelledConversationSession(tool: string, stdout: string, scope: { cwd: string; expectedSessionId?: string }): string {
  const records: RecordValue[] = stdout.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const value: unknown = JSON.parse(line);
    if (!record(value)) throw new Error("CANCEL_SESSION_PROTOCOL_INVALID");
    return value;
  });
  const denied = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(denied);
    if (!record(value)) return false;
    if (typeof value.type === "string" && /tool|permission|control_request|command_execution|file_change|mcp/.test(value.type)) return true;
    if (value.is_error === true) return true;
    if (typeof value.subtype === "string" && /^hook_/.test(value.subtype)) return true;
    if (Array.isArray(value.permission_denials) && value.permission_denials.length) return true;
    return Object.values(value).some(denied);
  };
  if (denied(records)) throw new Error("CANCEL_SESSION_ACTIVITY_INVALID");
  // An already established native identity also survives cancellation before init.
  if (!records.length && scope.expectedSessionId) return scope.expectedSessionId;
  let id: unknown;
  if (tool === "claude-code-cli") {
    const inits = records.filter(r => r.type === "system" && r.subtype === "init"), init = inits[0];
    if (inits.length !== 1 || init.cwd !== scope.cwd || !Array.isArray(init.tools) || init.tools.length
      || !Array.isArray(init.mcp_servers) || init.mcp_servers.length
      || records.slice(0, records.indexOf(init)).some(r => r.type !== "system" || r.subtype !== "ui_invalidate")) throw new Error("CANCEL_SESSION_INIT_INVALID");
    id = init.session_id;
    if (records.some(r => r.session_id !== undefined && r.session_id !== id || r.type === "assistant" && r.session_id !== id)) throw new Error("CANCEL_SESSION_ID_MISMATCH");
  } else if (tool === "codex-cli") {
    const inits = records.filter(r => r.type === "thread.started");
    if (inits.length !== 1 || records[0] !== inits[0]) throw new Error("CANCEL_SESSION_INIT_INVALID");
    id = inits[0].thread_id;
    if (records.some(r => r.thread_id !== undefined && r.thread_id !== id
      || !(r.type === "error" && typeof r.message === "string" && !r.item
        || ["thread.started", "turn.started", "item.started", "item.updated", "item.completed", "turn.completed"].includes(r.type))
      || r.item && !(["agent_message", "reasoning"].includes(r.item.type)
        || r.type === "item.completed" && r.item.type === "error" && typeof r.item.message === "string"))) throw new Error("CANCEL_SESSION_PROTOCOL_INVALID");
  } else if (tool === "opencode-cli") {
    id = records[0]?.sessionID;
    let active = false;
    for (const r of records) {
      if (r.sessionID !== id || !record(r.part)) throw new Error("CANCEL_SESSION_ID_MISMATCH");
      if (r.type === "step_start" && !active) active = true;
      else if (r.type === "text" && active && r.part.type === "text" && typeof r.part.text === "string") continue;
      else if (r.type === "step_finish" && active && r.part.reason === "stop") active = false;
      else throw new Error("CANCEL_SESSION_PROTOCOL_INVALID");
    }
  } else if (tool === "antigravity-cli") {
    const init = records[0];
    if (records.length !== 1 || init?.event !== "init" || init.init?.cwd !== scope.cwd || !Array.isArray(init.init?.tools) || init.init.tools.length) throw new Error("CANCEL_SESSION_INIT_INVALID");
    id = init.conversation_id;
  }
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,200}$/.test(id) || scope.expectedSessionId !== undefined && id !== scope.expectedSessionId) throw new Error("CANCEL_SESSION_ID_MISMATCH");
  return id;
}
