import { Tooltip } from "@mantine/core";

/** A small "?" that explains a setting on hover or focus instead of taking a line of text. */
export function HelpHint({ label, width = 260 }: { label: string; width?: number }) {
  return <Tooltip label={label} multiline w={width} position="top" withArrow openDelay={150}>
    <span className="help-hint" role="img" aria-label={label} tabIndex={0}>?</span>
  </Tooltip>;
}
