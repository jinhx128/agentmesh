# P9.SELECT.TAP 触控板轻触首次选择

2026-11-12，基线 `0d22e76`，分支 `codex/collaboration-rooms`。兼容实现、定向验证与试用更新完成；物理触控板轻触仍待用户复核，整体 P7.Z 保持 `not_ready`。

## 事实与最小修复

用户明确区分了触控板轻触和按压：前者首击不选中，后者正常。上一轮验证的是自动化按压，不能据此关闭轻触问题。

本地 Mantine 9.2.1 的 ComboboxOption 仅在 click 提交，mousedown 只阻止失焦。若轻触没有产生 click，首次选择必然丢失；测试用 mouseup→mousedown、无 click 的序列在旧实现捕获这一缺口。尚未取得用户物理轻触的原始事件日志，不能声称本机已证实乱序是唯一原因。WebKit 219670 作为候选资料尝试核实，检索无可用内容、直接读取超时，未把它当作已核实根因。

共享主题为 ComboboxOption 加入主键 mousedown 激活，仍调用 Mantine 原有 click 提交入口；用 DOM 节点级 WeakSet 区分本次合成激活与随后物理 click，后者在捕获阶段消重。每次独立按下均可激活，零 detail 的键盘/辅助点击保留，禁用/右键/Ctrl点击不激活。不依赖压力值、不改 provider/API/历史配置、不新增依赖。

适配同时覆盖成员工具/模型/强度/主 Agent 与其他 Mantine 单选、多选。上一轮成员首选保留菜单、重选关闭、外点回显的交互继续保留。源码盘点无自定义 ComboboxOption 或交互子控件与此主题冲突。

## 定向验证

- 新增 `tests-node/combobox-pointer.test.ts`：9项行为测试，旧版3通过/6失败；首次乱序无click未提交是明确红灯。实现后9/9。
- `npx tsc -p tsconfig.json`、`node scripts/rewrite-package-imports.mjs`：退出0；未删除 dist-node。
- `npx tsc -p apps/studio-web/tsconfig.json --noEmit`：退出0。
- `npm run build:studio-frontend`：退出0。
- `node --test dist-node/tests-node/combobox-pointer.test.js dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-invite-ui.test.js dist-node/tests-node/conversation-tool-catalog.test.js`：49/49，退出0。包括9项新增，不重复累加。
- `npm run check:boundaries`、`git diff --check`：退出0。
- 临时 Vite 页面挂载真实 StudioThemeProvider、MemberEditor、Select、MultiSelect，15组断言通过：首次乱序轻触、正常按压仅一次、迟到click消重、重选关闭、模型/强度勾选、外点回显、单选/多选、禁用、右键、Ctrl点击及辅助点击。另用真实输入与键盘验证搜索beta→ArrowDown/Enter及搜索model-29后按压首击，值/勾选正确。

首轮浏览器夹具未给模型输入焦点，工具4组通过后在打开模型时失败；修正夹具的focus流程并重置，随后15组完整通过。其后 getByLabel 同时匹配输入与listbox造成严格定位错误，改用明确combobox定位完成键盘验证。两次夹具错误均未计通过，未修改产品规避。

日志前缀 `/tmp/am-trackpad-`：`red.log`、`node-build.log`、`web-types.log`、`build.log`、`tests.log`；真实组件证据 `gui.json`，夹具源码 `fixture.tsx`/`fixture.html`。合成序列只能证明兼容分支，不等于物理触控板已验收。未跑全量或重复外审。

## 试用安装与原生核对

仅更新 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app` 的 frontend，备份 `trackpad-1794490194721`。源/暂存/安装摘要一致，其他Resources摘要不变；ad-hoc签名及deep/strict校验通过。

安装准备时runtime epoch206、active/unknown0。正常退出App后OWNER消失，首次安装在替换资源前退出1；使用原试用包内CLI `service start --json` 恢复服务，核对epoch207、clients0、active/unknown0后安装。重开后最终认证status/impact均200、身份匹配，epoch207、clients1、active/unknown0；不声称原实例保持。

原生按压：Codex工具首击选中且菜单保留、重选关闭回显；deepseek-flash首击勾选；搜索gpt-6.1-sol后首击选中/Escape回显；high强度首击选中且菜单保留。截图 `/tmp/am-trackpad-native.png`。自动化按压无法代表触控板轻触。

恢复本轮开始的一位空Claude Code成员：模型/名称/标题/输入均空，工具默认强度，配置展开。无真实发送/邀请/模型调用、无权限弹窗。临时页面/服务及源目录夹具清理；安装暂存精确清理，备份和证据保留。正式App/全局CLI未改，不发布推送。

主控自审核对消重、连续轻触、节点隔离、键盘及多选边界。中文提交后唯一下一步是物理触控板轻触复核；通过后回P7.Z补有效独立外审及既有deleted残留核对，整体门禁不变。
