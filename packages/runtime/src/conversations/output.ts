import { ConversationWorkOutputWithFilesSchema } from "@agentmesh/core";
import { ZodError } from "zod";

/** Public reply text and assignments withheld from a repaired envelope; never contains raw model markup. */
export interface RefusedEnvelopeSummary {
  text: string;
  actions: Array<{ title: string; ownerParticipantId: string }>;
  contextRead: boolean;
  review: boolean;
}
const MAX_REFUSED_TEXT = 4000;
function refusedSummary(input: Record<string, unknown>): RefusedEnvelopeSummary {
  const actions = Array.isArray(input.actions) ? input.actions.filter((action): action is Record<string, unknown> => !!action && typeof action === "object" && !Array.isArray(action)).slice(0, 20).map(action => ({
    title: typeof action.title === "string" && action.title.trim() ? action.title.trim().slice(0, 160)
      : typeof action.taskId === "string" && action.taskId.trim() ? `返工 ${action.taskId.trim()}`.slice(0, 160) : "未命名分工",
    ownerParticipantId: typeof action.ownerParticipantId === "string" ? action.ownerParticipantId.slice(0, 100) : "",
  })) : [];
  return {
    text: typeof input.text === "string" ? input.text.trim().slice(0, MAX_REFUSED_TEXT) : "",
    actions,
    contextRead: input.contextRead !== undefined,
    review: input.review !== undefined,
  };
}

/** Bounded best-effort draft from a broken or truncated envelope; only for display, never executed. */
function readQuoted(raw: string, start: number): string | undefined {
  if (raw[start] !== '"') return undefined;
  let index = start + 1;
  while (index < raw.length) {
    const c = raw[index];
    if (c === "\\") { index += 2; continue; }
    if (c === '"') {
      const literal = raw.slice(start, index + 1);
      try { return JSON.parse(literal) as string; } catch { return literal.slice(1, -1).slice(0, MAX_REFUSED_TEXT); }
    }
    index++;
  }
  const escapes: Record<string, string> = { "\\n": "\n", "\\r": "\r", "\\t": "\t", '\\"': '"', "\\\\": "\\" };
  return raw.slice(start + 1).replace(/\\[nrt"\\]/g, c => escapes[c] ?? c).slice(0, MAX_REFUSED_TEXT);
}
function salvageSummary(raw: string): RefusedEnvelopeSummary | undefined {
  const body = raw.replace(/^\s*```(?:json)?\s*\n/, "");
  if (!body.startsWith("{")) return undefined;
  const textMatch = /"text"\s*[:：]\s*/.exec(body);
  const text = (textMatch ? readQuoted(body, textMatch.index + textMatch[0].length) ?? "" : "").slice(0, MAX_REFUSED_TEXT);
  const actions: RefusedEnvelopeSummary["actions"] = [];
  const actionInfo = (slice: string) => {
    try {
      const value = JSON.parse(slice) as Record<string, unknown>;
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      return { title: typeof value.title === "string" && value.title.trim() ? value.title.trim().slice(0, 160) : "未命名分工",
        ownerParticipantId: typeof value.ownerParticipantId === "string" ? value.ownerParticipantId.slice(0, 100) : "" };
    } catch {
      const title = /"title"\s*[:：]\s*("(?:[^"\\]|\\.)*")/.exec(slice);
      const owner = /"ownerParticipantId"\s*[:：]\s*("(?:[^"\\]|\\.)*")/.exec(slice);
      const name = title ? readQuoted(title[1], 0) : undefined;
      if (!title && !owner) return undefined;
      return { title: name?.trim().slice(0, 160) || "未命名分工",
        ownerParticipantId: owner ? (readQuoted(owner[1], 0) ?? "").slice(0, 100) : "" };
    }
  };
  const listMatch = /"actions"\s*[:：]\s*\[/.exec(body);
  if (listMatch) {
    let depth = 1, objectStart = -1, inString = false;
    for (let index = listMatch.index + listMatch[0].length; index < body.length && actions.length < 20; index++) {
      const c = body[index];
      if (inString) { if (c === "\\") index++; else if (c === '"') inString = false; continue; }
      if (c === '"') { inString = true; continue; }
      if (c === "{" && depth === 1) { objectStart = index; depth++; continue; }
      if (c === "{" || c === "[") { depth++; continue; }
      if (c === "}" || c === "]") {
        depth--;
        if (depth === 1 && objectStart >= 0 && c === "}") {
          const info = actionInfo(body.slice(objectStart, index + 1));
          if (info) actions.push(info);
          objectStart = -1;
        }
        if (depth === 0) break;
      }
    }
    if (objectStart >= 0 && actions.length < 20) {
      const info = actionInfo(body.slice(objectStart));
      if (info) actions.push(info);
    }
  }
  const contextRead = /"contextRead"\s*[:：]/.test(body), review = /"review"\s*[:：]/.test(body);
  if (!text && !actions.length && !contextRead && !review) return undefined;
  return { text, actions, contextRead, review };
}

/** Thrown when a reply needed a format repair but carries actions, file actions, history reads or a
 * review verdict. Those only run from an envelope the provider wrote correctly. */
export class ResponseRepairRefusedError extends Error {
  readonly summary?: RefusedEnvelopeSummary;
  constructor(summary?: RefusedEnvelopeSummary) { super("RESPONSE_REPAIR_REFUSED"); this.summary = summary; }
}

/** A schema-invalid but well-formed envelope; keeps its bounded display draft for failure evidence. */
export class WorkOutputSchemaError extends ZodError {
  readonly summary?: RefusedEnvelopeSummary;
  constructor(error: ZodError, summary?: RefusedEnvelopeSummary) { super(error.issues); this.summary = summary; }
}

const SEPARATORS: Record<string, string> = { "，": ",", "：": ":", "\u3000": " ", "\u00a0": " " };
const CONTROL_ESCAPES: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
/**
 * Scans the envelope once and repairs only typos that cannot change its meaning: full-width separators
 * and spaces between fields, a comma before a closing bracket, and raw line breaks or tabs inside a
 * string. It also collects the top-level keys exactly as written so duplicates are seen before
 * JSON.parse keeps only the last one.
 */
function scanEnvelope(raw: string) {
  let out = "", depth = 0, inString = false, start = -1;
  const keys: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      if (c === "\\") { out += c + (raw[++i] ?? ""); continue; }
      out += CONTROL_ESCAPES[c] ?? c;
      if (c === '"') {
        inString = false;
        // A depth-1 string followed by a colon is a top-level key.
        if (depth === 1 && /^[\s\u3000\u00a0]*[:：]/.test(raw.slice(i + 1))) keys.push(JSON.parse(scanString(raw.slice(start, i + 1))));
      }
      continue;
    }
    if (c === '"') { inString = true; start = i; out += c; continue; }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if ((c === "," || c === "，") && /^[\s\u3000\u00a0]*[}\]]/.test(raw.slice(i + 1))) continue;
    out += SEPARATORS[c] ?? c;
  }
  return { repaired: out, keys };
}
const scanString = (raw: string) => raw.replace(/[\n\r\t]/g, c => CONTROL_ESCAPES[c]);

/** JSON.parse keeps only the last duplicate key; scan the parsed text so every object level rejects duplicates. */
function hasDuplicateKeys(raw: string): boolean {
  let index = 0;
  const skip = () => { while (index < raw.length && /\s/.test(raw[index]!)) index++; };
  const readString = () => {
    const start = index++;
    while (index < raw.length) {
      const c = raw[index++]!;
      if (c === "\\") index++;
      else if (c === '"') return JSON.parse(raw.slice(start, index)) as string;
    }
    throw new SyntaxError("unterminated string");
  };
  const value = (): boolean => {
    skip();
    const c = raw[index];
    if (c === "{") {
      index++; skip();
      const keys = new Set<string>();
      if (raw[index] === "}") { index++; return false; }
      for (;;) {
        skip();
        const key = readString();
        if (keys.has(key)) return true;
        keys.add(key);
        skip(); index++;
        if (value()) return true;
        skip();
        if (raw[index] === ",") { index++; continue; }
        index++; return false;
      }
    }
    if (c === "[") {
      index++; skip();
      if (raw[index] === "]") { index++; return false; }
      for (;;) {
        if (value()) return true;
        skip();
        if (raw[index] === ",") { index++; continue; }
        index++; return false;
      }
    }
    if (c === '"') { readString(); return false; }
    while (index < raw.length && !/[\s,\]}]/.test(raw[index]!)) index++;
    return false;
  };
  return value();
}

/** Parses an envelope, repairing only provider typos that cannot change its meaning. */
function parseEnvelope(raw: string): { value: unknown; repaired: boolean } {
  let value: unknown, repaired = false, keys: string[] | undefined, parsed = raw;
  try { value = JSON.parse(raw); }
  catch (error) {
    const scan = scanEnvelope(raw);
    if (scan.repaired === raw) throw error;
    parsed = scan.repaired;
    value = JSON.parse(parsed);
    repaired = true; keys = scan.keys;
  }
  if (hasDuplicateKeys(parsed)) throw new SyntaxError("duplicate envelope keys");
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value, repaired };
  const record = value as Record<string, unknown>, trim = Object.keys(record).some(key => key !== key.trim());
  if (!repaired && !trim) return { value, repaired };
  // A repaired envelope, or keys such as " disposition", must not merge or overwrite two fields.
  keys ??= scanEnvelope(raw).keys;
  const trimmed = keys.map(key => key.trim());
  if (new Set(trimmed).size !== trimmed.length) throw new SyntaxError("duplicate envelope keys");
  return { value: trim ? Object.fromEntries(Object.entries(record).map(([key, item]) => [key.trim(), item])) : value, repaired: true };
}

const hasControl = (input: Record<string, unknown>) => (Array.isArray(input.actions) ? input.actions.length > 0 : input.actions !== undefined)
  || input.contextRead !== undefined || input.review !== undefined || input.title !== undefined || input.coordinationSummary !== undefined;

const ENVELOPE_KEYS = new Set(["text", "disposition", "actions", "review", "title", "contextRead", "coordinationSummary"]);
const isEnvelope = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => ENVELOPE_KEYS.has(key)) && typeof (value as any).text === "string" && Object.hasOwn(value, "disposition");

/** Top-level `{...}` spans of the reply, tracking strings only inside an object. */
function objectSpans(raw: string) {
  const spans: Array<[number, number]> = [];
  let depth = 0, inString = false, start = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) { if (c === "\\") i++; else if (c === '"') inString = false; continue; }
    if (c === '"' && depth) inString = true;
    else if (c === "{") { if (!depth++) start = i; }
    else if (c === "}" && depth && !--depth) spans.push([start, i + 1]);
  }
  return spans;
}

/**
 * Finds the one envelope a provider wrapped in prose or a fence, e.g. "好的：```json {...}``` 以上".
 * Extraction counts as a repair, so it never runs actions, history reads or a review verdict.
 * Two candidate envelopes are ambiguous: the reply is rejected rather than guessed.
 */
function extractEnvelope(raw: string) {
  const found: Record<string, unknown>[] = [];
  for (const [start, end] of objectSpans(raw)) {
    try { const { value } = parseEnvelope(raw.slice(start, end)); if (isEnvelope(value)) found.push(value); } catch { /* not an envelope */ }
  }
  if (found.length > 1) throw new SyntaxError("several envelopes");
  return found[0];
}

const DSML_END_TAG = (tag: string) => `</[|｜]{2}DSML[|｜]{2}\\s+${tag}>`;
/** The exact DSML closing-tag sequence some DeepSeek gateways append after the model's text. */
const TRAILING_PROTOCOL_NOISE = new RegExp(`^\\s*${DSML_END_TAG("parameter")}\\s*${DSML_END_TAG("invoke")}\\s*${DSML_END_TAG("calls")}\\s*$`)
const stripTrailingProtocolNoise = (raw: string) => {
  if (!raw.startsWith("{")) return;
  const spans = objectSpans(raw);
  if (!spans.length || spans[0]![0] !== 0) return;
  const end = spans[0]![1];
  return TRAILING_PROTOCOL_NOISE.test(raw.slice(end)) ? raw.slice(0, end) : undefined;
};

// Only checked on text that could not be parsed: a broken envelope that meant to run work is refused,
// while Markdown that merely quotes such keys stays plain text.
const mentionsControl = (raw: string) => (/"(?:contextRead|review|actions|fileActions)"\s*[:：]/.test(raw)
  && (/^\s*(?:```(?:json)?\s*\n\s*)?\{/.test(raw) || /"disposition"\s*[:：]/.test(raw)));

/** Trusted execution context for the only redundant field accepted on a rework action. */
export interface WorkOutputContext {
  /** True only when the original failed step is explicitly read-only and the action targets its current revision. */
  allowReadOnlyReworkWrites?: (taskId: string, expectedTaskRevision: unknown) => boolean;
}

/** A host visibility footer is public text, never part of the action envelope. */
export function readConversationWorkOutput(text: string, required: boolean, coordinatedFinal = false, context?: WorkOutputContext) {
  const body = stripTrailingProtocolNoise(text.trim()) ?? text.trim();
  const footer = /(?:\r?\n)+(?:-{3,}[ \t]*(?:\r?\n)+)?_used_:[ \t]*skills=[^\r\n]*·[ \t]*tools=[^\r\n]*$/.exec(body);
  const envelope = footer ? body.slice(0, footer.index).trimEnd() : body;
  const wrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(envelope);
  let parsed: { value: unknown; repaired: boolean };
  try {
    if (!wrapped && !envelope.startsWith("{")) throw new SyntaxError("not an envelope");
    parsed = parseEnvelope(wrapped ? wrapped[1] : envelope);
  } catch (error) {
    const extracted = extractEnvelope(envelope);
    // The surrounding prose ("好的，回复如下：") is not part of the reply; the envelope's text is.
    if (extracted) parsed = { value: extracted, repaired: true };
    // An ordinary turn may answer in any text; it only runs nothing.
    else if (mentionsControl(envelope)) throw new ResponseRepairRefusedError(salvageSummary(envelope));
    else if (required) throw error;
    else return { text, disposition: "done" as const, actions: [] };
  }
  const input = parsed.value as any;
  if (parsed.repaired && input && typeof input === "object" && hasControl(input))
    throw new ResponseRepairRefusedError(Array.isArray(input) ? undefined : refusedSummary(input as Record<string, unknown>));
  // Only the closing coordinator can provide a retrospective. Keep the detailed
  // answer readable by older clients and future turns as ordinary Markdown.
  let summary = "";
  if (coordinatedFinal && input && typeof input === "object" && Object.hasOwn(input, "coordinationSummary")) {
    if (typeof input.coordinationSummary === "string") summary = input.coordinationSummary.trim();
    delete input.coordinationSummary;
  }
  // Providers sometimes omit the empty list. Normalize only that omission at
  // this boundary; explicit dependencies and the public action schema stay strict.
  if (input && typeof input === "object" && !Array.isArray(input) && Array.isArray(input.actions)) {
    input.actions = input.actions.map((action: unknown) => {
      if (!action || typeof action !== "object" || Array.isArray(action)) return action;
      const value = action as Record<string, unknown>;
      if (value.kind === "task.delegate" && !Object.hasOwn(value, "dependsOn")) return { ...value, dependsOn: [] };
      // Some providers repeat task.delegate's inert `writes:false` on a rework. Accept it only for an
      // explicitly read-only original step at the revision the coordinator saw; its permissions stay unchanged.
      if (value.kind === "task.rework" && Object.hasOwn(value, "writes") && value.writes === false
          && typeof value.taskId === "string" && context?.allowReadOnlyReworkWrites?.(value.taskId, value.expectedTaskRevision)) {
        const { writes: _writes, ...rest } = value;
        return rest;
      }
      return action;
    });
    // A coordinator may return only assignments. Supply a public progress line;
    // the schema and execution authority still validate every original action.
    if (input.disposition === "continue" && typeof input.text === "string" && !input.text.trim()
        && input.actions.length && input.actions.every((a: { kind?: string } | null) => a?.kind === "task.delegate")
        && !Object.hasOwn(input, "contextRead") && !Object.hasOwn(input, "review")) {
      input.text = `正在安排 ${input.actions.length} 项分工。`;
    }
  }
  // An object with only public text (and maybe an empty action list) in a conversational turn has the
  // same effect as plain text, so the omitted disposition and empty list are filled in.
  if (!required && input && typeof input === "object" && typeof input.text === "string" && !Object.hasOwn(input, "disposition")
      && (!Object.hasOwn(input, "actions") || (Array.isArray(input.actions) && !input.actions.length))
      && !Object.hasOwn(input, "contextRead") && !Object.hasOwn(input, "review")) {
    input.disposition = "done";
    input.actions = [];
  }
  // An explicit reply state with no work omits only the empty list.
  if (input && typeof input === "object" && !Array.isArray(input) && typeof input.disposition === "string" && !Object.hasOwn(input, "actions")) input.actions = [];
  // Earlier prompts advertised the read-only envelope without a text field.
  if (input?.contextRead && input.disposition === "continue" && !Object.hasOwn(input, "text")
      && Array.isArray(input.actions) && input.actions.length === 0 && !input.review) {
    input.text = "正在读取已分享的聊天记录";
  }
  let output: ReturnType<typeof ConversationWorkOutputWithFilesSchema.parse>;
  let result: ReturnType<typeof ConversationWorkOutputWithFilesSchema.parse>;
  try {
    output = ConversationWorkOutputWithFilesSchema.parse(input);
    if (output.contextRead && output.actions.length) throw new Error("CONTEXT_READ_ACTION_CONFLICT");
    // Validate the combined public text too, including its existing length limit.
    result = footer ? ConversationWorkOutputWithFilesSchema.parse({ ...output, text: output.text + footer[0] }) : output;
  } catch (error) {
    if (error instanceof ZodError) {
      const summary = input && typeof input === "object" && !Array.isArray(input) ? refusedSummary(input as Record<string, unknown>) : undefined;
      throw new WorkOutputSchemaError(error, summary);
    }
    throw error;
  }
  if (summary && summary.length <= 4000 && result.disposition === "done" && !result.actions.length && !result.contextRead) {
    const report = '### 协作小结\n\n' + summary + '\n\n### 详细结论\n\n' + result.text;
    if (report.length <= 65536) return { ...result, text: report };
  }
  return result;
}
