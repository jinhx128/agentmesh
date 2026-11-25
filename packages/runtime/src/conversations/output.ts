import { ConversationWorkOutputWithFilesSchema } from "@agentmesh/core";

/** A host visibility footer is public text, never part of the action envelope. */
export function readConversationWorkOutput(text: string, required: boolean) {
  const body = text.trim();
  const footer = /(?:\r?\n){2}(?:---\r?\n)?_used_: skills=[^\r\n]* · tools=[^\r\n]*$/.exec(body);
  const envelope = footer ? body.slice(0, footer.index).trimEnd() : body;
  const wrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(envelope);
  if (!required && !wrapped && !envelope.startsWith("{")) return { text, disposition: "done" as const, actions: [] };
  const input = JSON.parse(wrapped ? wrapped[1] : envelope);
  // Providers sometimes omit the empty list. Normalize only that omission at
  // this boundary; explicit dependencies and the public action schema stay strict.
  if (input && typeof input === "object" && !Array.isArray(input) && Array.isArray(input.actions)) {
    input.actions = input.actions.map((action: unknown) => action && typeof action === "object" && !Array.isArray(action)
      && "kind" in action && action.kind === "task.delegate" && !Object.hasOwn(action, "dependsOn") ? { ...action, dependsOn: [] } : action);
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
  return footer ? ConversationWorkOutputWithFilesSchema.parse({ ...output, text: output.text + footer[0] }) : output;
}
