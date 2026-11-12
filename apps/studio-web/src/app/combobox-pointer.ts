import type { MouseEventHandler } from "react";

const pendingClicks = new WeakSet<HTMLDivElement>();
const activating = new WeakSet<HTMLDivElement>();

// A missing or reordered trackpad click must not drop the option selection.
// Submit through Mantine's existing click path on down, then consume only the
// trailing physical click. Keyboard/assistive clicks (detail=0) remain intact.
export const comboboxOptionMouseDown: MouseEventHandler<HTMLDivElement> = event => {
  const option = event.currentTarget;
  if (event.button !== 0 || event.ctrlKey || option.hasAttribute("data-combobox-disabled")) return;
  event.preventDefault();
  pendingClicks.add(option);
  activating.add(option);
  try {
    option.click();
  } finally {
    activating.delete(option);
  }
};

export const comboboxOptionClickCapture: MouseEventHandler<HTMLDivElement> = event => {
  const option = event.currentTarget;
  if (activating.has(option)) return;
  const invalid = event.button !== 0 || event.ctrlKey || option.hasAttribute("data-combobox-disabled");
  if (invalid || (event.detail > 0 && pendingClicks.has(option))) {
    pendingClicks.delete(option);
    event.preventDefault();
    event.stopPropagation();
  }
};
