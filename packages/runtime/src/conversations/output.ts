import { ConversationWorkOutputWithFilesSchema } from "@agentmesh/core";

/** Thrown when a reply needed a format repair but carries actions, file actions, history reads or a
 * review verdict. Those only run from an envelope the provider wrote correctly. */
export class ResponseRepairRefusedError extends Error { constructor() { super("RESPONSE_REPAIR_REFUSED"); } }

const SEPARATORS: Record<string, string> = { "，": ",", "：": ":", "\u3000": " ", "\u00a0": " " };
/**
 * Scans the envelope once outside JSON strings: replaces full-width separators and spaces that some
 * models type between fields (never valid JSON there, so the meaning is unambiguous), and collects the
 * top-level keys exactly as written so duplicates are seen before JSON.parse keeps only the last one.
 */
function scanEnvelope(raw: string) {
  let out = "", depth = 0, inString = false, start = -1;
  const keys: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      out += c;
      if (c === "\\") { out += raw[++i] ?? ""; continue; }
      if (c === '"') {
        inString = false;
        // A depth-1 string followed by a colon is a top-level key.
        if (depth === 1 && /^[\s\u3000\u00a0]*[:：]/.test(raw.slice(i + 1))) keys.push(JSON.parse(raw.slice(start, i + 1)));
      }
      continue;
    }
    if (c === '"') { inString = true; start = i; out += c; continue; }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    out += SEPARATORS[c] ?? c;
  }
  return { repaired: out, keys };
}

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

/** A host visibility footer is public text, never part of the action envelope. */
export function readConversationWorkOutput(text: string, required: boolean, coordinatedFinal = false) {
  const body = text.trim();
  const footer = /(?:\r?\n){2}(?:---\r?\n)?_used_: skills=[^\r\n]* · tools=[^\r\n]*$/.exec(body);
  const envelope = footer ? body.slice(0, footer.index).trimEnd() : body;
  const wrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(envelope);
  if (!required && !wrapped && !envelope.startsWith("{")) return { text, disposition: "done" as const, actions: [] };
  const parsed = parseEnvelope(wrapped ? wrapped[1] : envelope);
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
  // A text-only object in a conversational turn has the same effect as plain text.
  if (!required && input && Object.keys(input).length === 1 && typeof input.text === "string") {
    input.disposition = "done";
    input.actions = [];
  }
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
