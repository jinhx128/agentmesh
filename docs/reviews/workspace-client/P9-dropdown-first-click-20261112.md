# P9.SELECT.CHECK 成员下拉首击勾选与回显

2026-11-12，基线 `57bc953`，分支 `codex/collaboration-rooms`。本切片完成，整体 P7.Z 保持 `not_ready`。

## 事实与实现

用户要求工具、模型、思考强度、主 Agent 首击选项立即选中打勾，菜单保留；重选当前项或点击外部才关闭，并保留回显。

本轮浏览器和原生的异值首击原本能更新业务值，没有复现用户描述的偶发首击丢失，不能将旧 allowDeselect 或命中区域问题再次认定为此次根因。明确复现的差异是本地 Mantine Select 在 onOptionSubmit 中默认立刻关闭菜单，无法保留首击后的勾选反馈。旧版真实 React 基线：选择 OpenCode 后 value 已更新、菜单不可见，违反新交互断言（红灯）。

仅修改 NewConversation.tsx 共享 MemberSelect：显式控制打开状态，用 Combobox 提交入口更新业务值并清理搜索，异值保留菜单/勾选，重选仅关闭而不重复配置更新。外点、失焦、Escape 清理搜索并恢复标签。保留禁用/只读/未知项保护、整行点击及父浮层属性；新建/邀请/管理共用。API、runtime、历史授权均未改。

## 验证

- `npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs`：退出0，未删除 dist-node。
- `npx tsc -p apps/studio-web/tsconfig.json --noEmit`：退出0。
- `npm run build:studio-frontend`：退出0，日志 `/tmp/am-dropdown-first-click-build.log`。
- `node --test dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-invite-ui.test.js dist-node/tests-node/conversation-tool-catalog.test.js`：40/40，退出0，日志 `/tmp/am-dropdown-first-click-tests.log`。
- `npm run check:boundaries`、`git diff --check`：退出0。
- 真实React/Mantine GUI 17组：四工具首击/勾选/重选/外点；模型/强度/主Agent；重选工具不清空模型/强度；搜索选中/Escape/无匹配失焦；键盘选中；多成员名称联动；邀请/管理共用入口。未提交配置或邀请。

键盘检查曾因 aria-selected 断言失败：本地 Mantine 重置键盘高亮时移除此属性，实际 data-checked、SVG勾选与输入值正确，后续据此核对。原失败保留，不计通过。旧 fixture 缺新版 timeline entries，打开合成会话有读取 at 的错误；邀请/管理检查独立通过，旧夹具时间线不算通过，未改产品掩盖夹具缺项。

本次用真实GUI红绿断言覆盖交互，未新增仅匹配源码字串的测试；[脱敏结果](P9-dropdown-first-click-20261112.json)保存具体检查。未跑全量/重复外审；类型/构建及关联用例未因汇报重跑。

## 试用安装与原生复验

仅更新 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app` 的 frontend。正常退出，备份 `dropdown-first-click-1794488257755`，源/暂存/安装摘要一致，其他Resources摘要不变；ad-hoc签名与deep/strict通过。runtime同实例/epoch206，最终认证status/impact均200、身份匹配，clients1、active/unknown0。

原生单击Codex后菜单保留、勾选立即出现，再次点击关闭且回显保留；模型deepseek-flash首击勾选/外点保留，搜索gpt-6.1-sol首击选中，high强度首击/外点保留通过。AX只暴露部分选项，工具检查采用可访问索引，坐标误点未计通过。截图 `/tmp/am-dropdown-first-click-native.png`。

恢复本轮开始的一位空Codex成员，模型/名称/标题/输入均空、工具默认强度、配置展开。无真实消息/邀请/模型调用或权限弹窗。临时标签关闭、fixture主动停止（退出130）、安装暂存精确清理，备份保留。正式App/全局CLI未改，不发布推送。

主控自审核对提交唯一性、重选幂等、搜索及父浮层关闭边界。中文提交后唯一下一步回根plan.md的P7.Z；整体独立外审及既有deleted残留门禁保持。
