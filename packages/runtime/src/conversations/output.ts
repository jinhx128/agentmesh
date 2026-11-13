import { ConversationWorkOutputWithFilesSchema } from "@agentmesh/core";

/** A host visibility footer is public text, never part of the action envelope. */
export function readConversationWorkOutput(text: string, required: boolean) {
  const body = text.trim();
  const footer = /(?:\r?\n){2}(?:---\r?\n)?_used_: skills=[^\r\n]* · tools=[^\r\n]*$/.exec(body);
  const envelope = footer ? body.slice(0, footer.index).trimEnd() : body;
  const wrapped = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(envelope);
  if (!required && !wrapped && !envelope.startsWith("{")) return { text, disposition: "done" as const, actions: [] };
  const output = ConversationWorkOutputWithFilesSchema.parse(JSON.parse(wrapped ? wrapped[1] : envelope));
  if (output.contextRead && (output.actions.length || output.fileActions?.length)) throw new Error("CONTEXT_READ_ACTION_CONFLICT");
  // Validate the combined public text too, including its existing length limit.
  return footer ? ConversationWorkOutputWithFilesSchema.parse({ ...output, text: output.text + footer[0] }) : output;
}
