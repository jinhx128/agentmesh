# P9.UI 弹窗分档与删除冲突

2026-11-12，前端切片完成；整体 P7 仍 `not_ready`。

## 原因与修改

旧版左侧列表保存较早 revision，选中会话自动恢复或后台变化后仍用列表 revision 删除，真实隔离 GUI 稳定复现 `REVISION_CONFLICT`，旧弹窗还会关闭并仅显示英文错误。后端 CAS 正确，未移除。

删除确认改为独立组件：打开先 GET 权威快照，读取期间禁确认；确认带快照 revision。确认后并发变化时保留弹窗，用中文要求刷新、重新核对，绝不自动提交第二次永久删除。网络、超时、5xx 或响应解析失败保留同一次请求身份和 revision，用户显式核对后才重发；404 再读确认目标不存在。`stopping` 保留会话、显示停止与刷新入口。读取/提交时禁关闭和重复提交；完成移除本地列表，再独立刷新，列表读取失败不反转删除结果。

弹窗按用途三档：确认 460px、普通表单 680px、复杂配置/历史 960px。前两档按内容高度，复杂档固定 680px，均受视口总边距 48px 限制。统一头部保留；邀请的配置、历史区域内部滚动。旧页面的 Modal 仅调整尺寸，不恢复旧 Room 执行路径。无 schema、公共 API、权限或依赖改动。

## 验证

- 红灯：旧版合成会话推进 sidebar 之后的 revision，点击永久删除实际出现英文冲突，会话仍在；确认框 900×672。
- `npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs`：退出 0，串行完成，没有删除 dist-node。
- `npx tsc -p apps/studio-web/tsconfig.json --noEmit`、`npm run build:studio-frontend`：退出 0，日志 `/tmp/am-dialog-build.log`。
- 原组合命令：`node --test dist-node/tests-node/{conversation-deletion-ui,conversation-connection-ui,conversation-invite-ui,workspace-conversation-ui,conversation-client}.test.js`，47 项中 46 通过、1 失败。失败是新增真实 HTTP 测试遗漏 runtime 身份握手头；已补齐，其他 43 项证据继续有效，不重跑。
- `node --test dist-node/tests-node/conversation-deletion-ui.test.js`：修复后 4/4，覆盖旧列表、确认后冲突拒绝、显式重新读取确认、网络不自动重试和原请求身份、停止回执保留、中文错误及歧义 5xx；日志 `/tmp/am-dialog-delete-tests.log`。
- `node --test --test-name-pattern 'pause bypasses|unknown active ownership' dist-node/tests-node/conversation-dispatch.test.js dist-node/tests-node/conversation-member-lifecycle.test.js`：2/2，日志 `/tmp/am-dialog-control-tests.log`。
- `node --test --test-name-pattern 'Studio silver responsive rules preserve accessibility' dist-node/tests-node/studio-ui.test.js`：1/1，日志 `/tmp/am-dialog-theme-tests.log`。
- `node scripts/check-boundaries.mjs`、`git diff --check`：退出 0。
- 合成 GUI：旧列表删除成功；确认后推进 revision 出现中文冲突且弹窗保留，刷新后恢复确认按钮；断开一次请求保留核对按钮，两次请求身份和 revision 相同；受控 `stopping` 回执保持弹窗/会话并禁再次删除。确认 460×281、普通表单 680×260；复杂 960×672（720px 视口），刷新不变；600×620 视口下复杂 552×572、距边24px、内部滚动。
- 配置夹具初版把工具目录路由错误返回 tools，导致成员配置白屏，已修正夹具后验证通过；不是产品修复项。网络夹具二次转发消费了正文，因此仅用来证明显式重试请求身份；重试后真实删除成功由 HTTP 自动化覆盖，不把夹具二次返回结果算通过。
- 未运行全量、真实模型调用或新增外审。自审覆盖尺寸分类、异步迟到、CAS、请求身份、停止与未知保护；已有 P7 整体外审缺口保留。

## 安装与现场界限

仅替换隔离 `AgentMesh Workspace Client Verified.app` 的前端；备份、安装摘要见 [脱敏证据](P9-UI-dialogs-install-20261112.json)。其余 Resources 摘要一致，严格 codesign 验证通过。退出仅关闭界面，runtime 实例不变、epoch194，HTTP status/impact 200、active/unknown 均0。原生会话已连接、文件列表正常，删除确认正确显示最新1成员/2消息/0附件后取消，没有删除真实会话或发送消息。截图 `/tmp/am-dialog-native-confirm.png`。

现场另观察到一条既有 `state=deleted` 记录仍在磁盘，以及更新前顶层 `AUTHORITY_UNAVAILABLE`；重开后顶层提示消失。只读核对后，在私有复制 authority 中执行 purge 成功，源文件摘要保持不变；该结果不能证明现场清理已完成，也不能据此判断是权限或缓存问题。未对真实记录再次执行删除或清理。此缺口进入 P7.Z，整体硬删除验收不得标通过。

临时浏览器、夹具进程及其本次数据目录、安装暂存已清理；备份与日志保留。README/索引无新增公共能力，无需同步。代码与记录随中文提交保存，未发布、推送或替换正式 App/全局 CLI。
