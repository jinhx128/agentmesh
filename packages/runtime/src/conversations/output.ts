import { ConversationWorkOutputWithFilesSchema } from "@agentmesh/core";

/** Thrown when a reply needed a format repair but carries actions, file actions, history reads or a
 * review verdict. Those only run from an envelope the provider wrote correctly. */
export class ResponseRepairRefusedError extends Error { constructor() { super("RESPONSE_REPAIR_REFUSED"); } }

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

/** Parses an envelope, repairing only provider typos that cannot change its meaning. */
function parseEnvelope(raw: string): { value: unknown; repaired: boolean } {
  let value: unknown, repaired = false, keys: string[] | undefined;
  try { value = JSON.parse(raw); }
  catch (error) {
    const scan = scanEnvelope(raw);
    if (scan.repaired === raw) throw error;
    value = JSON.parse(scan.repaired);
    repaired = true; keys = scan.keys;
  }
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
  || input.contextRead !== undefined || input.review !== undefined;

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

// Only checked on text that could not be parsed: a broken envelope that meant to run work is refused,
// while Markdown that merely quotes such keys stays plain text.
const mentionsControl = (raw: string) => /"disposition"\s*[:：]/.test(raw)
  && /"(?:contextRead|review)"\s*[:：]|"actions"\s*[:：]\s*\[\s*\{/.test(raw);

/** A host visibility footer is public text, never part of the action envelope. */
export function readConversationWorkOutput(text: string, required: boolean, coordinatedFinal = false) {
  const body = text.trim();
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
    else if (required) throw error;
    // An ordinary turn may answer in any text; it only runs nothing.
    else if (mentionsControl(envelope)) throw new ResponseRepairRefusedError();
    else return { text, disposition: "done" as const, actions: [] };
  }
  const input = parsed.value as any;
  if (parsed.repaired && input && typeof input === "object" && hasControl(input)) throw new ResponseRepairRefusedError();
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
    input.actions = input.actions.map((action: unknown) => action && typeof action === "object" && !Array.isArray(action)
      && "kind" in action && action.kind === "task.delegate" && !Object.hasOwn(action, "dependsOn") ? { ...action, dependsOn: [] } : action);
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
  const output = ConversationWorkOutputWithFilesSchema.parse(input);
  if (output.contextRead && output.actions.length) throw new Error("CONTEXT_READ_ACTION_CONFLICT");
  // Validate the combined public text too, including its existing length limit.
  const result = footer ? ConversationWorkOutputWithFilesSchema.parse({ ...output, text: output.text + footer[0] }) : output;
  if (summary && summary.length <= 4000 && result.disposition === "done" && !result.actions.length && !result.contextRead) {
    const report = '### 协作小结\n\n' + summary + '\n\n### 详细结论\n\n' + result.text;
    if (report.length <= 65536) return { ...result, text: report };
  }
  return result;
}
