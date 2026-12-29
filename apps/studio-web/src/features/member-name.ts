export function agentToolDisplayName(toolId: string): string {
  switch (toolId) {
    case "antigravity-cli":
      return "Antigravity";
    case "codex-cli":
      return "Codex";
    case "claude-code-cli":
      return "Claude";
    case "opencode-cli":
      return "OpenCode";
    default:
      return toolId;
  }
}

export function reasoningDisplayName(reasoningEffort: string): string {
  const value = reasoningEffort.trim();
  if (!value || value === "none") return "";
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}

export function modelDisplayName(model: string): string {
  const segmented = model.split("/").filter(Boolean).at(-1) ?? model;
  const segment = segmented.replace(/\[[^\]]+\]$/, "");
  const parts = segment.split(/[-_]+/).filter(Boolean);
  const displayParts: string[] = [];
  for (const part of parts) {
    if (/^\d+$/.test(part) && /^\d+$/.test(displayParts.at(-1) ?? "")) {
      displayParts[displayParts.length - 1] = `${displayParts.at(-1)}.${part}`;
    } else {
      displayParts.push(part);
    }
  }
  return displayParts.map(modelDisplayNamePart).join(" ");
}

function modelDisplayNamePart(part: string): string {
  if (/^(gpt|glm|mimo)$/i.test(part)) return part.toUpperCase();
  if (/^v\d+/i.test(part)) return part.toUpperCase();
  return `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
}

export function suggestMemberName(toolId: string, model: string, reasoningEffort = ""): string {
  return [agentToolDisplayName(toolId), modelDisplayName(model), reasoningDisplayName(reasoningEffort)]
    .filter(Boolean)
    .join(" ")
    .trim();
}

/** Returns whether a name still matches an automatically generated display name. */
export function isSuggestedName(name: string | undefined, toolId: string, model: string, reasoningEffort: string, includeLegacyModelName = false): boolean {
  const normalized = name?.trim();
  if (!normalized) return true;
  return normalized === suggestMemberName(toolId, model, reasoningEffort)
    || normalized === suggestMemberName(toolId, model)
    || (includeLegacyModelName && !!model.trim() && normalized === model.trim());
}
