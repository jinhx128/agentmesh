import { Tooltip, type TooltipProps } from "@mantine/core";
import type { ReactElement } from "react";

/** Shared white tooltip card used by every "?" help trigger. */
export function HelpTooltip({ title, label, width = 260, position = "top", openDelay, children }: {
  title?: string;
  label: string;
  width?: number;
  position?: TooltipProps["position"];
  openDelay?: number;
  children: ReactElement;
}) {
  return <Tooltip
    label={<span className="help-tooltip-content">{title && <strong className="help-tooltip-title">{title}</strong>}<span className="help-tooltip-body">{label}</span></span>}
    multiline
    w={width}
    position={position}
    openDelay={openDelay}
    events={{ hover: true, focus: true, touch: false }}
    classNames={{ tooltip: "help-tooltip" }}
  >
    {children}
  </Tooltip>;
}

/** A small "?" that explains a setting on hover or focus instead of taking a line of text. */
export function HelpHint({ title, label, width = 260, section }: { title?: string; label: string; width?: number; section?: string }) {
  return <HelpTooltip title={title} label={label} width={width} openDelay={150}>
    <span className="help-hint" role="img" aria-label={label} data-studio-section={section} tabIndex={0}>?</span>
  </HelpTooltip>;
}
