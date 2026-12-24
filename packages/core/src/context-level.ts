import { z } from "zod";

/** How much of a CLI's optional context a direct Call or conversation member loads. */
export const CONTEXT_LEVELS = ["full", "skills", "lean"] as const;
export const ContextLevelSchema = z.enum(CONTEXT_LEVELS);
export type ContextLevel = z.infer<typeof ContextLevelSchema>;
export const DEFAULT_CONTEXT_LEVEL: ContextLevel = "full";

/** Returns the configured level or the full default when the field is absent. */
export function contextLevelOrDefault(value: unknown): ContextLevel {
  if (value === undefined) return DEFAULT_CONTEXT_LEVEL;
  const parsed = ContextLevelSchema.safeParse(value);
  if (!parsed.success) throw new Error("context_level must be one of: full, skills, lean");
  return parsed.data;
}

export type ContextLevelSurface = "direct" | "conversation";

const SUPPORTED_CONTEXT_LEVELS: Record<string, Partial<Record<ContextLevelSurface, readonly ContextLevel[]>>> = {
  "codex-cli": { direct: CONTEXT_LEVELS, conversation: CONTEXT_LEVELS },
  "claude-code-cli": { direct: CONTEXT_LEVELS, conversation: CONTEXT_LEVELS },
  "opencode-cli": { direct: CONTEXT_LEVELS, conversation: CONTEXT_LEVELS },
  // Direct agy has no verified switch that disables MCP/plugins/hooks. Its conversation
  // runtime owns a private home with those extensions already disabled, which is the lean profile.
  "antigravity-cli": { direct: ["full"], conversation: ["lean"] },
  command: { direct: ["full"], conversation: [] },
};

export function supportedContextLevels(adapterId: string, surface: ContextLevelSurface): readonly ContextLevel[] {
  return SUPPORTED_CONTEXT_LEVELS[adapterId]?.[surface] ?? (surface === "direct" ? ["full"] : []);
}

export function isContextLevelSupported(adapterId: string, surface: ContextLevelSurface, level: ContextLevel): boolean {
  return supportedContextLevels(adapterId, surface).includes(level);
}
