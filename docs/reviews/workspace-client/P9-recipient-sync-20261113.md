# P9.RECIPIENT：移除成员后同步清理接收人

日期：2026-11-13。基线：`cfbabd9`。用户反馈成员已移除，但输入框下方仍显示对应接收人标签。

## 根因与修复

真实 React/Mantine 页面复现：移除 B 后成员栏只剩 A，接收区仍保留 `@A @B`，摘要出现“本会话 · A、 接收”。成员列表已更新，父组件按会话保存的 `composerOptions.participantIds` 没有随之清理。

`ConversationComposer` 从当前选择中筛出仍存在且启用的成员，保留原顺序；发现失效项后通过 `onOptions` 同步清理父级草稿。标签、摘要、发送解析、`@`候选追加和附件接收人统一使用有效选择。全部失效时留空，沿用默认主 Agent 的既有规则。输入文字和附件选择不改；文本中手输已退出成员、直接向 parser 传失效 ID 仍严格拒绝，不静默改写文字。历史“移除了成员”系统记录保留。

## 定向验证

新增 `conversation-recipient-selection-ui.test.ts` 三项：失效/不存在成员不再显示且有效顺序与文字保留；全部失效恢复主成员默认展示；parser 仍拒绝失效 ID 和文字寻址。

首轮测试导入了不存在的 `sdk/src/types.js`，编译退出2；纠正为实际的 `sdk/src/client.js`，未为此修改产品。随后旧实现为1通过/2失败，修复后关联测试30/30。红灯日志为 `/tmp/am-recipient-node-red.log`、`/tmp/am-recipient-red.log`。

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| `npx tsc -p tsconfig.json`、`node scripts/rewrite-package-imports.mjs` | 退出0 | `/tmp/am-recipient-node.log` |
| `node --test dist-node/tests-node/conversation-recipient-selection-ui.test.js dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-attachment-composer.test.js` | 30/30，退出0 | `/tmp/am-recipient-tests.log` |
| `npx tsc -p apps/studio-web/tsconfig.json --noEmit` | 退出0 | `/tmp/am-recipient-types.log` |
| `npm run build:studio-frontend` | 退出0 | `/tmp/am-recipient-build.log` |
| `npm run check:boundaries` | 退出0 | `/tmp/am-recipient-boundaries.log` |
| `git diff --check` | 退出0；文档补齐后再次检查 | 工具输出 |

没有重跑全量、外审或真实模型调用。以上有效证据对应当前产品代码，收尾仅补文档，不重复构建或测试。

## 页面行为复验

内存 API 夹具不接用户数据或模型，已验证：

- 选择 A+B 后移除 B，立即只剩 A，文字保留；切换会话再返回仍一致。
- 将 B 恢复启用后不会重新自动选中，确认父级缓存也已清理。
- 模拟发送只带 `participantIds: ["a"]`；全部显式接收人失效后标签清空、摘要默认 A，发送不带显式 `participantIds`。

证据：`/tmp/am-recipient-ui.json`、`/tmp/am-recipient-send-mixed.json`、`/tmp/am-recipient-send-default.json`、`/tmp/am-recipient-after.png`。模拟发送仅到内存夹具。临时服务已停止（主动退出130），浏览器标签已关闭。

## 试用安装与原生复验

仅替换 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app/Contents/Resources/dist-node/apps/studio-web/frontend`。源/暂存/安装摘要一致，其他 Resources 摘要不变，ad-hoc签名及deep/strict校验退出0。通过App自身“后台继续并退出”正常重开，共享runtime保持同实例、epoch244；认证status/impact身份匹配，最终clients1、active0、unknown0，没有权限弹窗。

用户已自行移除两位Claude成员。持久参与者5位、启用3位、消息3条、附件0个；已移除成员仍作为历史主体保留，接收标签不再显示。原生恢复有效接收顺序 gpt-6.1-sol → gemini-3.8-flash → deepseek-flash，摘要没有空顿号，接收人区域展开、下拉关闭、输入为空。只读对比确认这次安装未改变两份既有会话的成员profile/sessionEpoch、有效人数、消息或附件：分别为5/3/3/0与3/3/2/0（参与者/有效/消息/附件）。未保存成员配置、邀请、删除或发送真实消息。

安装记录：`/tmp/am-recipient-install.json`、`/tmp/am-recipient-prepare.log`、`/tmp/am-recipient-install.log`、`/tmp/am-recipient-verify.log`、`/tmp/am-recipient-sign*.log`。原生截图 `/tmp/am-recipient-native.png`，脱敏AX `/tmp/am-recipient-native.ax.txt`，只读核对 `/tmp/am-recipient-user-verified.json`、`/tmp/am-recipient-data-check.log`。同名JSON归档脱敏摘要。

暂存 `app-updates/recipient-1794544740200` 已清理，备份 `app-backups/recipient-1794544740200` 保留；正式App/全局CLI未改，未发布或推送。

## 自审与下一步

主控核对渲染、发送及附件使用同一有效接收列表，父缓存清理保留顺序与其他草稿字段，parser边界没有放宽。本切片完成，随中文提交保存。

唯一下一步仍为真实触控板轻触复核；通过后回P7.Z有效独立外审及既有deleted残留核对。P9.SYSTEM外审缺口与整体 `not_ready` 保持。
