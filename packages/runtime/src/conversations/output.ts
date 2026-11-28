import { ConversationWorkOutputWithFilesSchema } from "@agentmesh/core";

/** A host visibility footer is public text, never part of the action envelope. */
export function readConversationWorkOutput(text: string, required: boolean, coordinatedFinal = false) {
  const body = text.trim();
  const footer = /(?:\r?\n){2}(?:---\r?\n)?_used_: skills=[^\r\n]* · tools=[^\r\n]*$/.exec(body);
  const envelope = footer ? body.slice(0, footer.index).trimEnd() : body;
  const wrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(envelope);
  if (!required && !wrapped && !envelope.startsWith("{")) return { text, disposition: "done" as const, actions: [] };
  const input = JSON.parse(wrapped ? wrapped[1] : envelope);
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
        && !Object.hasOwn(input, "fileActions") && !Object.hasOwn(input, "contextRead") && !Object.hasOwn(input, "review")) {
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
      && Array.isArray(input.actions) && input.actions.length === 0 && !input.fileActions && !input.review) {
    input.text = "正在读取已分享的聊天记录";
  }
  const output = ConversationWorkOutputWithFilesSchema.parse(input);
  if (output.contextRead && (output.actions.length || output.fileActions?.length)) throw new Error("CONTEXT_READ_ACTION_CONFLICT");
  // Validate the combined public text too, including its existing length limit.
  const result = footer ? ConversationWorkOutputWithFilesSchema.parse({ ...output, text: output.text + footer[0] }) : output;
  if (summary && summary.length <= 4000 && result.disposition === "done" && !result.actions.length && !result.fileActions?.length && !result.contextRead) {
    const report = '### 协作小结\n\n' + summary + '\n\n### 详细结论\n\n' + result.text;
    if (report.length <= 65536) return { ...result, text: report };
  }
  return result;
}
