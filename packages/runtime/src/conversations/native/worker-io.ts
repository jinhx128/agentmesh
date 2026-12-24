import { createInterface } from "node:readline";
import type { ApprovalRequest, QuestionAnswer, QuestionRequest, WorkerControl, WorkerEvent, WorkerStart } from "./protocol.js";

const MAX_START_BYTES = 24 * 1024 * 1024;

/** User route flags come first; AgentMesh's enforced context flags win when names collide. */
export const codexAppServerArgs = (config: readonly string[], args: readonly string[] = []): string[] =>
  ["app-server", ...args, ...config.flatMap(value => ["-c", value])];

/** The worker side of the runner protocol: one start line, then approval answers until stdin closes. */
export class WorkerChannel {
  private readonly answers = new Map<string, (answer: { allow: boolean; message?: string }) => void>();
  private readonly cancelHandlers = new Set<() => void>();
  private readonly questions = new Map<string, (answer: QuestionAnswer) => void>();
  private constructor(readonly start: WorkerStart) {}

  /** Reads the start line and keeps listening for control lines. */
  static async open(input: NodeJS.ReadableStream = process.stdin): Promise<WorkerChannel> {
    const lines = createInterface({ input, crlfDelay: Infinity });
    let channel: WorkerChannel | undefined;
    return new Promise((resolve, reject) => {
      let bytes = 0;
      lines.on("line", line => {
        bytes += line.length;
        if (!channel) {
          if (bytes > MAX_START_BYTES) { reject(new Error("WORKER_INPUT_OVERFLOW")); return; }
          try { channel = new WorkerChannel(parseStart(JSON.parse(line))); resolve(channel); }
          catch (error) { reject(error instanceof Error ? error : new Error("WORKER_INPUT_INVALID")); }
          return;
        }
        channel.receive(line);
      });
      lines.on("close", () => {
        if (!channel) reject(new Error("WORKER_INPUT_INVALID"));
        // The runner went away: every pending question is refused.
        else channel.closeAll();
      });
    });
  }

  private receive(line: string) {
    let control: WorkerControl;
    try { control = JSON.parse(line); } catch { return; }
    if (control?.type === "approval" && typeof control.id === "string") {
      const answer = this.answers.get(control.id);
      if (answer) { this.answers.delete(control.id); answer({ allow: control.allow === true, ...(typeof control.message === "string" ? { message: control.message.slice(0, 2000) } : {}) }); }
    } else if (control?.type === "question" && typeof control.id === "string") {
      const answer = this.questions.get(control.id);
      if (!answer) return;
      this.questions.delete(control.id);
      const answers: Record<string, string[]> = {};
      if (control.action === "submit" && control.answers && typeof control.answers === "object")
        for (const [key, values] of Object.entries(control.answers)) if (Array.isArray(values)) answers[key] = values.filter(v => typeof v === "string").slice(0, 20);
      answer({ action: control.action === "submit" ? "submit" : control.action === "expire" ? "expire" : "skip", answers });
    } else if (control?.type === "cancel") for (const handler of this.cancelHandlers) handler();
  }

  private closeAll() {
    for (const [id, answer] of this.answers) { this.answers.delete(id); answer({ allow: false }); }
    for (const [id, answer] of this.questions) { this.questions.delete(id); answer({ action: "expire", answers: {} }); }
  }

  /** Asks the person questions through the runner; a call that ends first gets "expire". */
  askQuestions(request: QuestionRequest, signal?: AbortSignal): Promise<QuestionAnswer> {
    return new Promise(resolve => {
      const done = (answer: QuestionAnswer) => { signal?.removeEventListener("abort", abort); resolve(answer); };
      const abort = () => { if (this.questions.delete(request.id)) { this.emit({ event: "agentmesh.question.closed", id: request.id }); done({ action: "expire", answers: {} }); } };
      this.questions.set(request.id, done);
      signal?.addEventListener("abort", abort, { once: true });
      this.emit({ event: "agentmesh.question", ...request });
    });
  }

  emit(event: WorkerEvent) { process.stdout.write(JSON.stringify(event) + "\n"); }

  /** Asks the person through the runner; resolves with their decision, or a refusal if the call ends first. */
  ask(request: ApprovalRequest, signal?: AbortSignal): Promise<{ allow: boolean; message?: string }> {
    return new Promise(resolve => {
      const done = (answer: { allow: boolean; message?: string }) => { signal?.removeEventListener("abort", abort); resolve(answer); };
      const abort = () => { if (this.answers.delete(request.id)) { this.emit({ event: "agentmesh.approval.closed", id: request.id }); done({ allow: false }); } };
      this.answers.set(request.id, done);
      signal?.addEventListener("abort", abort, { once: true });
      this.emit({ event: "agentmesh.approval", ...request });
    });
  }

  onCancel(handler: () => void) { this.cancelHandlers.add(handler); }
}

function parseStart(value: unknown): WorkerStart {
  const start = value as WorkerStart;
  const tools = ["codex-cli", "claude-code-cli", "opencode-cli", "antigravity-cli"];
  if (!start || typeof start !== "object" || !tools.includes(start.tool) || typeof start.command !== "string" || typeof start.cwd !== "string"
    || typeof start.model !== "string" || typeof start.effort !== "string" || typeof start.prompt !== "string"
    || (start.args !== undefined && (!Array.isArray(start.args) || start.args.some(argument => typeof argument !== "string")))
    || !["full", "skills", "lean"].includes(start.contextLevel)
    || !start.session || !["fresh", "resume"].includes(start.session.mode) || typeof start.session.sessionId !== "string"
    || !["read-only", "workspace-write", "full-access"].includes(start.level) || typeof start.confirm !== "boolean"
    || !start.env || typeof start.env !== "object" || !start.spec || typeof start.spec !== "object") throw new Error("WORKER_INPUT_INVALID");
  return start;
}

/** Bounded text for an approval card. */
export const short = (value: unknown, limit = 300) => {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
};
