# P9.SELECT 下拉选项整行点击

2026-11-12，基线 `e107372`，分支 `codex/collaboration-rooms`。

用户要求所有下拉选项整行可选，包含文字外的空白与图标。本切片只调整 Studio 共享主题和 CSS，不修改 runtime、API、权限或用户会话数据。

## 复现与根因

- 旧版浏览器和原生中，选项正文右侧的大块空白本来可以单击选择。未复现“所有组件只绑定文案”的结论。
- 旧版模型列表左侧约 4px 的留白能复现点击无效：坐标 `(618,493)` 命中 `Select-dropdown` 外壳，值不变；相同位置修正后命中 option，单击选中 gamma。
- Mantine 的事件在完整 `Combobox.Option` / `Menu.Item` 上。遗漏来自下拉外壳 padding、圆角和滚动条空间，而不是文字回调。
- 长列表另查到滑块 `::before` 的 44px 透明触摸范围会伸出 4px 轨道，滚动后遮住行右边缘。共享 CSS 将其裁在轨道内。

## 实现与检查范围

单选、多选、Autocomplete、Combobox 和 Menu 下拉统一去除左右外壳留白；选项宽度 100%、行内圆角归零。工作空间菜单的局部样式同步，保持外层圆角。Select/MultiSelect 使用 `offsetScrollbars: "present"`、`type: "auto"`：短列表不留下空轨道，长列表保留实际滚动条。没有把 `--combobox-padding` 清零，因为它也控制轨道宽度。

源码盘点 21 个 TSX 文件，包括新建/邀请/管理成员、主 Agent、接收成员、工作空间菜单、附件授权、Git/执行选择、设置资源与高级配置、导航和旧 rooms。没有自定义只绑定文案的 renderOption；`@` / `/` 候选本身也是整行 button。Git/执行与旧 rooms 的未挂载入口只做源码检查，没有恢复旧执行路径或冒充真实 GUI 验收。

| 真实 React/Mantine GUI 核对 | 结果 |
| --- | --- |
| 新会话工具、模型、思考强度、第二成员主 Agent | 左边缘、右侧空白单击选中，值已读回 |
| 禁用工具项 | 行空白点击不改变当前工具 |
| 28 项模型列表 | 滚动至末项后右侧空白可选，轨道拖动仍改变 scrollTop |
| 搜索与键盘 | 搜索 beta，ArrowDown/Enter 后值为 beta |
| 工作空间菜单 | 文件夹图标及右侧空白均命中 Menu.Item，关闭菜单 |
| 接收成员 MultiSelect | 左/右空白可多选 A/B，勾选图标可取消 A |
| 邀请成员、成员管理 | 工具/模型/强度空白与边缘可选，未提交配置或邀请 |
| 设置创建 Agent | 工具右侧、模型左侧、强度右侧空白可选，未创建 |
| 高级默认/阶段/Fallback Agent | 多选空白可选、默认项可同时选择两个，未保存 |

补充 fixture 起初缺少高级配置 `stage_types`，导致页面异常；补齐符合 API 的合成数据后重载并完成高级 GUI 检查。该夹具失败不计通过。滚动检查首轮状态读取早于滚动稳定，未据此计通过；稳定后 DOM 命中、值读回及原生验证通过。

## 定向验证

- `npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs`，退出 0。
- `npx tsc -p apps/studio-web/tsconfig.json --noEmit`，退出 0。
- `npm run build:studio-frontend`，最终 CSS 修改后退出 0；[构建日志](P9-select-hit-area-build-20261112.log)。
- `node --test dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-invite-ui.test.js dist-node/tests-node/conversation-tool-catalog.test.js`，39/39；[测试日志](P9-select-hit-area-tests-20261112.log)。
- `node --test --test-name-pattern='Studio silver theme exposes canonical tokens|Studio silver responsive rules preserve accessibility' dist-node/tests-node/studio-ui.test.js`，2/2；[主题日志](P9-select-hit-area-theme-20261112.log)。
- `npm run check:boundaries` 与 `git diff --check`，退出 0。

最终只改 CSS 选择器后复用仍有效的类型、39 项行为与 2 项主题证据，没有为汇报重跑。未跑 1703 项全量。本切片主控自审核对行命中、禁用保护、原生与浏览器、滚动/键盘边界；不发起整体外审、不关闭 P7 门禁。

## 隔离安装与原生复验

只替换 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app` 内的前端。备份 `option-hit-1794464249549`；源/暂存/安装摘要一致，其他 Resources 摘要不变，ad-hoc 签名与 deep/strict 校验通过。

准备时 epoch195。初次检查 App 仍运行、随后 OWNER 缺失，两次安装均退出 1，尚未替换资源。通过试用版原有 `ensureAppRuntime` 恢复同一套 runtime，并重新认证核对 clients/active/unknown 均0后安装成功；安装后 epoch197、身份匹配、clients1、active/unknown0。未主动停止共享服务；不声称最初实例保持。全局旧 CLI 不支持 service 子命令，尝试退出2，没有修改全局 CLI。

原生坐标单击：工具右侧空白选中 Codex CLI；模型右侧空白选中 gpt-6-astra；强度左边缘选中 high；再于工具左边缘选回 Claude Code CLI。最后恢复本轮开始的一位空成员、工具默认强度、模型/名称/输入/标题均空，配置展开。没有发送消息、真实模型调用或提交邀请，无系统权限弹窗。

临时浏览器已关闭，两项 fixture 进程及安装暂存已按路径/进程身份精确清理，备份与失败记录保留。[脱敏摘要](P9-select-hit-area-20261112.json)。唯一下一步回根 `plan.md` 的 P7.Z；既有 deleted 清理残留与整体独立外审缺口保持 `not_ready`。
