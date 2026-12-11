# AgentMesh 楔心 M 图标设计

替代 `2026-07-15-agentmesh-converge-icon-design.md`（Converge 四色 X）。

## 目标

现有 Converge 图标的问题：中心黑环最抢眼，读成"带辐条的轮毂"；四色互相争抢，也和界面靛蓝强调色冲突；浅灰白底在 Dock 里和 ChatGPT、VS Code、Safari 等白底图标混在一起；16px 时中心孔约 1.75px，几乎消失。

新图标要在 Dock 中一眼可找到，16px 仍可辨认。

底色最初用应用内靛蓝 `#454DCC`，用户认为难看，改为黑色 `#141414`；这是唯一改动过的视觉决策。

## 方案

黑色圆角方底上一个粗白 M，M 中间折角嵌一块琥珀色 V 形楔。

- M 对应 Mesh，帮助从图标记回产品名。
- 两侧笔画向中心汇合到楔块，表示主 Agent 把成员工作汇到一起。
- 全图只有一处暖色，集中在汇合点。

方向由 Claude 与 Codex GPT 6.2 Astra 两轮讨论得出。淘汰的候选：共轨（读成斜体 E）、榫口（看不出咬合）、会话叠页（像聊天 / 笔记类 App）、网格 M（四个端点圆像矢量控制点）、星形枢纽（16px 连线消失，像"分享"按钮）。

## 几何（1024 viewBox）

- 底：`(80, 80)` 起，`864 x 864`，圆角 `198`，留白符合 macOS 图标网格
- M：`M224 736V328Q224 288 264 288H320L512 480L704 288H760Q800 288 800 328V736H672V480L512 640L352 480V736Z`
- 楔：`M416 384L512 480L608 384V544L512 640L416 544Z`，叠在 M 之上

## 配色

- 底：`#141414`（黑；在浅色与深色 Dock 上都不发灰）
- M：`#FFFCF2`
- 楔：`#FFB53E`

全部为纯色填充，无渐变、滤镜、文字或位图。

## 资源

`apps/studio-desktop/src-tauri/icons/agentmesh.svg` 是唯一可编辑源；`apps/studio-web/src/public/brand/agentmesh.svg` 必须与它逐字节一致（应用内侧栏品牌标）。Tauri 资源（`32x32.png`、`128x128.png`、`128x128@2x.png`、`icon.png`、`icon.icns`、`icon.ico`）由 `cargo tauri icon` 生成，只复制这六个文件，不手改。文件名和 Tauri 配置不变。

## 验证

1. `tests-node/studio-desktop-distribution.test.ts` 的图标契约测试通过（几何、配色、品牌图一致）。
2. 生成资源尺寸为 32 / 128 / 256 / 512，icns 与 ico 格式正确。
3. 16 / 32 / 64 / 128px 下 M 与楔块可辨认，深浅 Dock 背景下不发灰。
4. 本机安装后在 Finder、Dock、⌘Tab 中显示新图标。

已知取舍：小尺寸只能表达"汇合"，看不出成员数量；字母型图标较常见。
