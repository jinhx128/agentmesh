import assert from "node:assert/strict";
import test from "node:test";
import { studioTheme } from "../apps/studio-web/src/app/StudioThemeProvider.js";

type OptionEvent = {
  button: number;
  ctrlKey: boolean;
  detail: number;
  currentTarget: { click(): void; hasAttribute(name: string): boolean };
  preventDefault(): void;
  stopPropagation(): void;
};

// Model Mantine's option boundary: capture can cancel its click-only submit.
// Real React/Mantine dispatch is also exercised by the browser fixture.
function option(submit: () => void, disabled = false) {
  const handlers = studioTheme.components?.ComboboxOption?.defaultProps as {
    onMouseDown?: (event: OptionEvent) => void;
    onClickCapture?: (event: OptionEvent) => void;
  } | undefined;
  const target = {
    click: () => click({ detail: 0 }),
    hasAttribute: (name: string) => disabled && name === "data-combobox-disabled",
  };
  const event = (overrides: Partial<OptionEvent> = {}) => ({
    button: 0, ctrlKey: false, detail: 1, currentTarget: target,
    preventDefault() {}, stopPropagation() {}, ...overrides,
  });
  function click(overrides: Partial<OptionEvent> = {}) {
    let stopped = false;
    handlers?.onClickCapture?.(event({ ...overrides, stopPropagation() { stopped = true; } }));
    if (!stopped && !disabled) submit();
  }
  return {
    down: (overrides?: Partial<OptionEvent>) => handlers?.onMouseDown?.(event(overrides)),
    up() {},
    click,
  };
}

test("trackpad tap with mouseup before mousedown and no click submits on its first tap", () => {
  let count = 0;
  const item = option(() => count++);
  item.up(); item.down();
  assert.equal(count, 1);
});

test("normal press and its subsequent click submit exactly once", () => {
  let count = 0;
  const item = option(() => count++);
  item.down(); item.up(); item.click();
  assert.equal(count, 1);
});

test("late click after reordered tap cannot close the freshly selected member menu", () => {
  let selected = false, open = true;
  const item = option(() => { if (selected) open = false; else selected = true; });
  item.up(); item.down(); item.click();
  assert.equal(selected, true);
  assert.equal(open, true);
  item.up(); item.down();
  assert.equal(open, false);
});

test("successive independent taps each activate, including after a missing click", () => {
  let count = 0;
  const item = option(() => count++);
  item.up(); item.down();
  item.up(); item.down(); item.click();
  item.down(); item.up(); item.click();
  assert.equal(count, 3);
});

test("MultiSelect neither toggles back on one press nor loses its next independent tap", () => {
  let selected = false;
  const item = option(() => { selected = !selected; });
  item.down(); item.up(); item.click();
  assert.equal(selected, true);
  item.up(); item.down();
  assert.equal(selected, false);
});

test("keyboard and accessibility clicks work with and without a preceding tap", () => {
  let count = 0;
  const item = option(() => count++);
  item.click({ detail: 0 });
  item.up(); item.down();
  item.click({ detail: 0 });
  assert.equal(count, 3);
});

test("deduplication is isolated to each DOM option", () => {
  let first = 0, second = 0;
  const a = option(() => first++), b = option(() => second++);
  a.down(); b.click(); a.click();
  assert.equal(first, 1);
  assert.equal(second, 1);
});

test("disabled options and secondary or control clicks never activate", () => {
  let count = 0;
  const disabled = option(() => count++, true);
  disabled.down(); disabled.click(); disabled.click({ detail: 0 });
  for (const input of [{ button: 1 }, { button: 2 }, { ctrlKey: true }]) {
    const item = option(() => count++);
    item.down(input); item.click(input);
  }
  assert.equal(count, 0);
});

test("click-only fallback remains available for assistive callers", () => {
  let count = 0;
  option(() => count++).click();
  assert.equal(count, 1);
});
