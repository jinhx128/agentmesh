# P9.CANCEL：取消后优先继续原工具会话

日期：2026-11-13。代码基线：`7c0acfb`。用户要求所有工具尽量复用原会话及上下文，确实不能复用才明确提示新建，原因与操作放在对应消息的失败成员处。

## 根因与实现

旧runner把所有已经启动但未成功的调用绑定都settle为blocked，包含进程组已经确认退出的正常取消；下条消息因此不能继续。成功解析器又要求完整final，不能直接用于取消时的半截流。

新增取消身份读取器，只读取严格校验的生命周期身份，不把部分回复当成功，不执行其中的动作。Claude核对init/cwd/空原生工具与MCP；Codex核对thread.started、事件种类及ID；OpenCode核对step_start/sessionID和步骤顺序；agy在configure后、prompt前输出已验证的normalized init。已建立的续聊在尚未输出init时可保留原ID；未建立的首轮没有原生ID时拒绝猜测。原成功final校验不放宽。

只有spawned/cancelled/closeConfirmed/processGroupGone均为true、timeout/overflow/observerFailed均为false、stopReason为cancelled且无观测错误，才允许将合法身份保留为ready。取消不确认增量上下文送达。未知退出、错ID、非法原生工具活动、半截JSON和首轮无身份仍保持阻断。脱敏调用证据新增host与sessionReusable。

兼容旧blocked取消绑定时，在绑定事务内核对已初始化、无pending、lastAttempt、成员/通道/epoch/executionEpoch、profile/identityHash、cwd身份、相匹配的取消回执，并再次确认原进程组已消失。旧私有本地证据可能没有host/sessionReusable；只兼容缺字段，不接受明确false。此路径不修改session ID/epoch，不释放未知pending，不处理其他失败。

续聊工具明确报告session_not_found时映射为NATIVE_SESSION_UNAVAILABLE，不自动fresh fallback。界面在成员执行状态下直接显示中文原因和信息图标；原会话缺失/无法读取时可点击“新建工具会话”，经确认走原member.config/expectedEpoch/replaceSession。下次发送生效，公开历史和授权范围保留，旧工具内部记忆可能无法保留，当前消息不自动重发。unknown/blocked不提供该快捷入口。团队已有成员原因时移除底部重复笼统提示，unknown提示仍保留。

## 定向验证与失败处理

| 范围与命令 | 结果与来源 |
| --- | --- |
| 旧实现：`node --test dist-node/tests-node/conversation-cancel-resume.test.js`（当时8项） | 1通过/7失败；其中OpenCode两项最初停在fixture等待边界，不能仅凭等待超时判定产品问题。随后OpenCode/agy四项定向红灯均明确续聊失败，0通过/4失败。`/tmp/am-cancel-red.log`、`/tmp/am-cancel-red2.log` |
| 旧UI：`node --test --test-name-pattern 'native recovery' dist-node/tests-node/workspace-conversation-ui.test.js` | 0通过/1失败，原因默认藏在详情中；`/tmp/am-cancel-ui-red.log` |
| 修复后首组cancel/agy取消定向 | 10/10；`/tmp/am-cancel-green.log` |
| 首轮关联8文件 | 91通过/1失败，共92项；`/tmp/am-cancel-associated.log`。失败为agy并发fixture只等B成功就假定A已到prompt，单独原样复跑1/1。随后增加等待两个prompt的真实条件，并保留并发数量及独立ID断言 |
| `node --test`：cancel-resume、antigravity、room-member-session、workspace-conversation-ui、conversation-message-executions、conversation-execution-unknown六个编译后文件 | 109/109，退出0；`/tmp/am-cancel-final-targeted.log` |
| 真实Codex配置诊断兼容：先运行`--test-name-pattern 'Codex startup diagnostics'`，修复后运行cancel-resume与conversation-codex-isolation两个编译后文件 | 先0通过/1失败，后23/23，退出0；`/tmp/am-cancel-diagnostic-red.log`、`/tmp/am-cancel-diagnostic-green.log` |
| 旧证据最终兼容：`node --test --test-name-pattern 'legacy cancelled\|cancellation identity\|only a confirmed\|Codex startup' dist-node/tests-node/conversation-cancel-resume.test.js` | 删除新host/sessionReusable字段模拟真正旧格式，5/5，退出0；`/tmp/am-cancel-legacy-final.log` |
| Node编译及包导入重写：`npx tsc -p tsconfig.json`、`node scripts/rewrite-package-imports.mjs` | 退出0；`/tmp/am-cancel-finish-build.log`、`/tmp/am-cancel-diagnostic-green-build.log`、`/tmp/am-cancel-legacy-final-build.log` |
| `npx tsc -p apps/studio-web/tsconfig.json --noEmit`、`npm run build:studio-frontend` | 退出0；`/tmp/am-cancel-finish-types.log`、`/tmp/am-cancel-finish-frontend.log` |
| 最后UI调整定向 | 3/3；`/tmp/am-cancel-finish-ui.log` |
| `npm run check:boundaries` | 退出0；`/tmp/am-cancel-boundaries-final.log` |
| `git diff --check` | 初次计划EOF多空行已清理；最终收尾再次检查，工具输出为准 |

上述测试有重叠，不累加为一个总数。context-delivery/native-protocol在首轮关联组通过，相关成功路径代码后续未修改，复用有效证据。最终Codex诊断兼容与旧证据fixture调整后只复验其影响范围，不声称最终代码重新全量通过。Node构建顺序执行，未争抢dist-node。

## 真实Codex演练

`node /tmp/am-cancel-real.mjs`使用临时独立authority/workspace、真实Codex/gpt-6.1-sol/low与codex-v1隔离。先发暗号建立会话，再发长回复请求，确认真进程启动后取消，最后新发消息询问暗号。

前两次取消均已确定退出，但身份读取器把合法的item.completed/error配置诊断误当活动，返回CANCELLED_SESSION_UNCONFIRMED；没有静默新建或假装通过。脱敏观察与新增红灯确认deprecated/unstable-feature警告来源，兼容规则沿用现有隔离校验器的诊断范围，命令/工具/文件活动仍拒绝。

修复后：seed成功，取消为CANCELLED_SESSION_REUSABLE、进程组退出确认，后续新消息成功；sameSession=true、sameEpoch=true、remembersSeed=true，取消请求记录只有1条。证据`/tmp/am-cancel-real.json`、`.log`；两次失败单独保留`/tmp/am-cancel-real-first-failed.json`与`/tmp/am-cancel-real-second-failed.json`。三个演练目录均已清理，无unresolved调用。

Claude/OpenCode/agy本轮取消验证使用真实受管子进程fixture与协议，不是三种真实模型取消演练；不据此声称所有真实CLI均已验收。此前其他功能的四工具真实验证也不替代本轮取消场景。

## 界面与安装复验

临时API/合成runner页面验证就地错误、显式新建弹窗、取消保留原会话，以及确认后pending文案和不自动重发。只修改临时authority，不调用模型或用户会话。截图`/tmp/am-cancel-gui-final.png`；临时浏览器页已关闭，服务SIGTERM正常退出并清理目录。

仅更新`/Users/zz/Applications/AgentMesh Workspace Client Verified.app`的frontend/core/runtime三个目录。安装前备份及源/暂存/安装摘要核对通过，其他Resources摘要保持，严格codesign校验通过。首次App未完全退出、第二次OWNER消失均在替换前拒绝；用原安装包ensureAppRuntime恢复epoch245，再认证空闲/clients0受控停止并安装。重开后认证status/impact及响应身份匹配，最终epoch246、clients1、active0、unknown0。不是保持原epoch244实例。

两份既有会话通过完整API只读前后对比：消息19/2、成员profile/sessionEpoch/pending、消息及附件摘要完全一致。重开选择原会话会按既有规则产生service_restart冻结与恢复系统事件，不能声称整个事件列表不变。原生已连接，3位有效成员、22项文件，成员失败原因可直接阅读、笼统重复提示移除。恢复接收顺序gpt→gemini→deepseek，菜单关闭、输入为空；未发真实用户消息、邀请或保存成员配置，没有系统权限弹窗。

安装记录`/tmp/am-cancel-resume-install.json`，脱敏摘要归档同名JSON。暂存`app-updates/cancel-resume-1794552376192`已清理，备份`app-backups/cancel-resume-1794552376192`保留。正式App与全局CLI未变，未发布或推送。

## 自审、限制与下一步

主控核对取消身份读取与成功解析分离、取消不ack上下文、不执行半截动作、不重放；pending/unknown/身份错配/目录与配置漂移仍拒绝。新建按钮仅在确定原会话无法读取的失败上出现，并走已有CAS配置流程。旧host缺字段兼容只针对本机私有持久记录，不作为跨主机迁移能力。

本切片实现、定向验证与试用更新完成，随中文提交保存。未运行全量、未发起本轮独立外审；阶段外审缺口并入P7.Z，P9.SYSTEM外审、既有deleted数据残留与真实触控板轻触门禁保持，整体not_ready。

唯一下一步为真实触控板轻触复核，通过后回P7.Z集中外审及残留核对。多人@仅讨论了“共同目标主Agent协调、独立问答各成员并行”的建议，未改变调度，不恢复付费分类、自动合并或全局串行。
