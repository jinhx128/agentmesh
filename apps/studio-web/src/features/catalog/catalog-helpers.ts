import { type KeyboardEvent } from "react";
import { type StudioCopyKey } from "../../app/copy.js";

export function agentDisplayName(agent: { id: string; label?: string }): string {
  const label = agent.label?.trim();
  return label && label !== agent.id ? label : agent.id;
}

export function agentToolModelLabel(agent: { adapter: string; model?: string }): string {
  return [agent.adapter, agent.model].filter(isString).join(" · ");
}

export function agentDisplayNameMap(agents: Array<{ id: string; label?: string }>): Record<string, string> {
  return Object.fromEntries(agents.map((agent) => [agent.id, agentDisplayName(agent)]));
}

export function agentStatusLabel(status: string, t: (key: StudioCopyKey) => string): string {
  if (status === "enabled") {
    return t("enabledStatus");
  }
  if (status === "disabled") {
    return t("disabledStatus");
  }
  return status;
}

export function readableError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : fallback;
}

export function isString(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

export function selectRelativeTab<T extends string>(
  event: KeyboardEvent<HTMLButtonElement>,
  tabs: T[],
  currentTab: T,
  onSelect: (tab: T) => void,
): void {
  const currentIndex = tabs.indexOf(currentTab);
  if (currentIndex < 0) {
    return;
  }
  const nextIndex = relativeTabIndex(event.key, currentIndex, tabs.length);
  if (nextIndex === undefined) {
    return;
  }
  event.preventDefault();
  onSelect(tabs[nextIndex]);
}

function relativeTabIndex(
  key: string,
  currentIndex: number,
  length: number,
): number | undefined {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (currentIndex + 1) % length;
    case "ArrowLeft":
    case "ArrowUp":
      return (currentIndex - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return undefined;
  }
}
