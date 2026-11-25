import {
  ComboboxOption,
  Drawer,
  MantineProvider,
  Modal,
  MultiSelect,
  Select,
  createTheme,
  type MantineColorsTuple,
} from "@mantine/core";
import type { ReactElement, ReactNode } from "react";
import { comboboxOptionClickCapture, comboboxOptionMouseDown } from "./combobox-pointer.js";

const agentmeshCyan: MantineColorsTuple = [
  "#e9fbfc",
  "#d7f6f8",
  "#adebf0",
  "#7ddde5",
  "#58cad6",
  "#3eb8c8",
  "#2699a8",
  "#207b88",
  "#1f6570",
  "#1d535c",
];

const studioFontFamily =
  "Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif";

export const studioTheme = createTheme({
  autoContrast: true,
  cursorType: "pointer",
  colors: {
    agentmesh: agentmeshCyan,
    workspace: ["#f7f5fb","#efebf6","#e1d9ee","#c9bddd","#b1a0cc","#9580b8","#7c659f","#695589","#584674","#46365e"],
  },
  components: {
    ComboboxOption: ComboboxOption.extend({
      defaultProps: {
        onMouseDown: comboboxOptionMouseDown,
        onClickCapture: comboboxOptionClickCapture,
      },
    }),
    Modal: Modal.extend({
      defaultProps: {
        closeButtonProps: { "aria-label": "关闭" },
        centered: true,
        size: "var(--studio-dialog-form)",
        xOffset: 24,
        yOffset: 24,
      },
    }),
    Drawer: Drawer.extend({
      defaultProps: {
        closeButtonProps: { "aria-label": "关闭" },
      },
    }),
    Select: Select.extend({
      defaultProps: {
        searchable: true,
        scrollAreaProps: { offsetScrollbars: "present", type: "auto" },
      },
    }),
    MultiSelect: MultiSelect.extend({
      defaultProps: {
        checkIconPosition: "left",
        hidePickedOptions: false,
        searchable: true,
        scrollAreaProps: { offsetScrollbars: "present", type: "auto" },
        withCheckIcon: true,
      },
    }),
  },
  defaultRadius: "md",
  focusRing: "auto",
  fontFamily: studioFontFamily,
  headings: {
    fontFamily: studioFontFamily,
    fontWeight: "700",
  },
  primaryColor: "workspace",
  primaryShade: {
    light: 6,
    dark: 4,
  },
});

export function StudioThemeProvider({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  return (
    <MantineProvider defaultColorScheme="light" theme={studioTheme}>
      {children}
    </MantineProvider>
  );
}
