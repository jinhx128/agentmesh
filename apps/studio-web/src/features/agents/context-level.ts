import type { ContextLevel, ContextLevelSurface } from "@agentmesh/core";

// Studio cannot import runtime values from core; keep this matrix aligned with core/context-level.ts.
const CONTEXT_LEVELS: readonly ContextLevel[] = ["full", "skills", "lean"];
const SUPPORTED_CONTEXT_LEVELS: Record<string, Partial<Record<ContextLevelSurface, readonly ContextLevel[]>>> = {
  "codex-cli": { direct: CONTEXT_LEVELS, conversation: CONTEXT_LEVELS },
  "claude-code-cli": { direct: CONTEXT_LEVELS, conversation: CONTEXT_LEVELS },
  "opencode-cli": { direct: CONTEXT_LEVELS, conversation: CONTEXT_LEVELS },
  "antigravity-cli": { direct: ["full"], conversation: ["lean"] },
  command: { direct: ["full"], conversation: [] },
};

function supportedContextLevels(adapter: string, surface: ContextLevelSurface): readonly ContextLevel[] {
  return SUPPORTED_CONTEXT_LEVELS[adapter]?.[surface] ?? (surface === "direct" ? ["full"] : []);
}

export const CONTEXT_LEVEL_META: Record<ContextLevel, { label: string; description: string }> = {
  full: { label: "完整加载", description: "按 CLI 默认行为加载指令、Skills、插件、MCP、Hooks 和完整工具集。" },
  skills: { label: "仅保留技能", description: "保留指令和 Skills，关闭插件、MCP 和 Hooks。" },
  lean: { label: "精简", description: "只保留必要指令、模型、认证和权限，关闭 Skills 与扩展。" },
};

export const CONTEXT_LEVEL_HELP = "完整加载按 CLI 默认行为加载指令、Skills、插件、MCP、Hooks 和完整工具集；仅保留技能会关闭插件、MCP、Hooks 等可选扩展；精简还会关闭 Skills，只保留必要指令、模型、认证和权限控制。";

export function contextLevelLabel(level: ContextLevel | undefined): string {
  return CONTEXT_LEVEL_META[level ?? "full"].label;
}

export function contextLevelOptions(adapter: string, surface: ContextLevelSurface) {
  return supportedContextLevels(adapter, surface).map(value => ({ value, label: CONTEXT_LEVEL_META[value].label }));
}

/** Keeps a selection valid when the adapter changes, making any automatic change visible in the field. New members default to 仅保留技能 when supported. */
export function contextLevelForAdapter(value: ContextLevel | undefined, adapter: string, surface: ContextLevelSurface): ContextLevel {
  const supported = supportedContextLevels(adapter, surface);
  if (value && supported.includes(value)) return value;
  return supported.includes("skills") ? "skills" : supported[0] ?? "full";
}
