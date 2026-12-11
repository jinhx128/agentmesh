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

// 石墨珊瑚：全部色阶只在这里定义，styles.css 的 --studio-* 只引用 --mantine-color-*。
// 中性色保持中性灰（不带米黄）；主色是偏红的珊瑚，白底对比度 5.07:1；危险色用玫紫与之拉开色相。
const agentmeshCoral: MantineColorsTuple = [
  "#fdf0ee",
  "#fbe0dc",
  "#f5c1b9",
  "#ee9d92",
  "#e57b6f",
  "#d95b4f",
  "#c4403a",
  "#a2322d",
  "#802723",
  "#5f1c19",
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

// 危险色偏玫红、警告色偏琥珀，和珊瑚主色拉开色相。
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
    agentmesh: agentmeshCoral,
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
