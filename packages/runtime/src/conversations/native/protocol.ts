import type { ContextLevel, ConversationPermissionMode, ConversationToolCall } from "@agentmesh/core";
import type { ConversationImage } from "../image-input.js";

/**
 * The line protocol between the runner and a member's worker process. The worker drives the CLI's
 * own embedding interface (Claude Agent SDK, Codex app-server, ACP) and reports back in one format.
 *
 * runner → worker (stdin): the first line is a WorkerStart; later lines are WorkerControl.
 * worker → runner (stdout): one WorkerEvent per line.
 */
export type NativeToolId = "codex-cli" | "claude-code-cli" | "opencode-cli" | "antigravity-cli";

export interface WorkerStart {
  tool: NativeToolId;
  /** Resolved CLI executable. */
  command: string;
  /** Extra Agent configuration arguments retained for this structured interface. */
  args?: string[];
  model: string;
  effort: string;
  /** Context amount frozen into the member's turn profile. */
  contextLevel: ContextLevel;
  /** Real path of the directory the member works in. */
  cwd: string;
  /** The member's private state directory, when launched by the runner. */
  state?: string;
  session: { mode: "fresh" | "resume"; sessionId: string };
  /** AgentMesh-owned generation and any native history that must be removed before this prompt. */
  contextGeneration?: number;
  historyRecovery?: { id: string; strategy: "revert" | "rebuild"; beforeTurnId?: string };
  /** A pause-time new message must not wake a provider-owned goal from an older paused request. */
  suppressGoalContinuation?: boolean;
  level: ConversationPermissionMode;
  /** Ask the person before each change or command instead of deciding by the level alone. */
  confirm: boolean;
  prompt: string;
  images?: ConversationImage[];
  /** Full valid context used only if a pending Codex revert must fall back to a new thread. */
  fallbackPrompt?: string; fallbackImages?: ConversationImage[];
  /** Environment for the CLI process. */
  env: Record<string, string>;
  /** Tool-specific settings computed by the launcher. */
  spec: Record<string, unknown>;
}

export type WorkerControl =
  | { type: "approval"; id: string; allow: boolean; message?: string }
  /** "skip": the person chose not to answer; "expire": nobody answered in time. */
  | { type: "question"; id: string; action: "submit" | "skip" | "expire"; answers?: Record<string, string[]> }
  | { type: "cancel" };

/** One question as the person sees it; ids are stable so answers map back to the tool's own fields. */
export interface QuestionItem { id: string; header: string; question: string; options: { label: string; description?: string }[]; multiple: boolean; other: boolean; secret: boolean }
export interface QuestionRequest { id: string; questions: QuestionItem[] }
export interface QuestionAnswer { action: "submit" | "skip" | "expire"; answers: Record<string, string[]> }

/** What the person is asked to decide; titles are the tool's own words (a command, a path). */
export interface ApprovalRequest { id: string; kind: "command" | "edit" | "other"; title: string; detail?: string }

/** `spendUnknown` travels only on the wire: it tells the runner to drop the spend it has already stored; it is never persisted. */
export type WorkerUsage = { inputTokens: number; cachedTokens?: number; outputTokens?: number; contextTokens?: number; contextWindow?: number; spentInputTokens?: number; spentOutputTokens?: number; spendUnknown?: boolean };
export type WorkerEvent =
  | { event: "agentmesh.session"; sessionId: string }
  | { event: "agentmesh.tool.started"; tool: { kind: ConversationToolCall["kind"]; title: string } }
  | ({ event: "agentmesh.approval" } & ApprovalRequest)
  | { event: "agentmesh.approval.closed"; id: string }
  | ({ event: "agentmesh.question" } & QuestionRequest)
  | { event: "agentmesh.question.closed"; id: string }
  | { event: "agentmesh.usage"; usage: WorkerUsage }
  | { event: "agentmesh.outcome"; sessionId?: string; text: string; tools: ConversationToolCall[]; failure?: string; promptSent?: boolean; usage?: WorkerUsage;
      nativeTurnId?: string; historyRecoveryId?: string; historyFallback?: "rebuild"; }
  | { event: "rpc_error"; message: string };

/** A worker line, or undefined for anything that is not one. */
export function workerEvent(line: string): WorkerEvent | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && typeof value.event === "string" ? value as WorkerEvent : undefined;
  } catch { return undefined; }
}

const APPROVAL_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const text = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : "";
/** A question request as the runner may show it: bounded text, unique ids, at most ten questions. */
export function questionRequest(value: unknown): QuestionRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !APPROVAL_ID.test(item.id) || !Array.isArray(item.questions) || !item.questions.length || item.questions.length > 10) return undefined;
  const seen = new Set<string>();
  const questions: QuestionItem[] = [];
  for (const raw of item.questions as Record<string, unknown>[]) {
    const id = text(raw?.id, 200), question = text(raw?.question, 4000);
    if (!id || seen.has(id) || !question.trim()) return undefined;
    seen.add(id);
    const options = (Array.isArray(raw.options) ? raw.options : []).slice(0, 20).flatMap((option: Record<string, unknown>) => {
      const label = text(option?.label, 500); return label ? [{ label, ...(text(option?.description, 2000) ? { description: text(option.description, 2000) } : {}) }] : []; });
    questions.push({ id, header: text(raw.header, 200), question, options, multiple: raw.multiple === true && options.length > 1,
      other: raw.other === true || !options.length, secret: raw.secret === true });
  }
  return { id: item.id, questions };
}
/** An approval request as the runner may show it: bounded text, a valid id and a known kind. */
export function approvalRequest(value: unknown): ApprovalRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !APPROVAL_ID.test(item.id) || typeof item.title !== "string" || !item.title.trim()) return undefined;
  const kind = item.kind === "command" || item.kind === "edit" ? item.kind : "other";
  return { id: item.id, kind, title: item.title.slice(0, 2000), ...(typeof item.detail === "string" && item.detail ? { detail: item.detail.slice(0, 4000) } : {}) };
}
