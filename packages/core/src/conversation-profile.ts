import { z } from "zod";
import { ContextLevelSchema } from "./context-level.js";

const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
const reasoningEffort = z.string().min(1).max(32);
const command = z.string().min(1).max(4096);
const args = z.array(z.string().max(4096)).max(128);
const env = z.array(z.string().max(8192).regex(/^[A-Za-z_][A-Za-z0-9_]*=/)).max(128);

/** The frozen configuration one conversation member runs with. It never tracks a later Agent edit. */
export const ConversationProfileSchema = z.strictObject({
  toolId: Id,
  model: z.string().min(1).max(256),
  reasoningEffort,
  contextLevel: ContextLevelSchema.optional(),
  command: command.optional(),
  args: args.optional(),
  env: env.optional(),
});
export type ConversationProfile = z.infer<typeof ConversationProfileSchema>;

/** Freeze launch inputs without duplicating credential values into every stored turn. */
export function withoutConversationProfileEnvironment(profile: ConversationProfile): ConversationProfile {
  const { env: _env, ...rest } = profile;
  return rest;
}
