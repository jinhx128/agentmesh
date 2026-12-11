import {
  Button,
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

// 全部色阶只在这里定义，styles.css 的 --studio-* 只引用 --mantine-color-*。
// 主色是石墨蓝灰：交互与选中态保持中性，红色只留给报错和删除这类真正的提醒。
// 小字和白字按钮用第 6 档（白底 6.40:1），第 7 档 8.73:1。
const agentmeshSlate: MantineColorsTuple = [
  "#f3f5f8",
  "#e7ebf1",
  "#ccd5e0",
  "#a9b6c7",
  "#8697ad",
  "#677c95",
  "#4f6079",
  "#3d4c61",
  "#2c3849",
  "#1d2633",
];

const neutralGray: MantineColorsTuple = [
  "#fafafa",
  "#f4f4f5",
  "#ececed",
  "#e2e3e5",
  "#d3d5d8",
  "#b1b4b9",
  "#868a91",
  "#61656c",
  "#3e4248",
  "#1c1f23",
];

// 危险色玫红、警告色琥珀：只在报错、待处理这类需要提醒的地方出现。
const dangerRose: MantineColorsTuple = [
  "#fdf1f5",
  "#fbdfe9",
  "#f5b9cd",
  "#ee92b2",
  "#e46b95",
  "#d54a7c",
  "#bb3266",
  "#992850",
  "#78203f",
  "#57172e",
];

const warningAmber: MantineColorsTuple = [
  "#fdf7e8",
  "#fbecc8",
  "#f6d690",
  "#efbf57",
  "#e6a830",
  "#d4921c",
  "#b0750f",
  "#8c5c0d",
  "#6b460c",
  "#4e330a",
];

const studioFontFamily =
  "Inter, \"PingFang SC\", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, \"Segoe UI\", sans-serif";

export const studioTheme = createTheme({
  autoContrast: true,
  cursorType: "pointer",
  colors: {
    agentmesh: agentmeshSlate,
    gray: neutralGray,
    red: dangerRose,
    orange: warningAmber,
    yellow: warningAmber,
  },
  components: {
    // 次要按钮（light 且未指定颜色）用暖灰，珊瑚只留给主要操作和当前位置。
    Button: Button.extend({
      vars: (theme, props) => props.variant === "light" && !props.color
        ? { root: { "--button-bg": "var(--studio-n-2)", "--button-hover": "var(--studio-n-3)", "--button-color": "var(--studio-n-8)" } }
        : { root: {} },
    }),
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
  primaryColor: "agentmesh",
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
