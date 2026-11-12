# Gemini / OpenCode 成员失败定位与修复

2026-11-12，用户截图同一消息投递给 Gemini 和 OpenCode 均失败。工作树基线 `f4c28c2`；本轮仅定向验证，不重复既有全量或外审，不关闭 P7.Z 门禁。

## 现场事实和根因

- Gemini 的旧回执为 `NATIVE_BINDING_BLOCKED`、`unspawned=true`，没有对应 invocation，实际未启动模型。旧实现将多种中文绑定异常合并为同一码，无法从原记录确定具体原因。安装前 epoch202 的实际 runtime 环境指纹与原绑定一致，零 prompt 的 ACP initialize/load/configure/close 成功，绑定文件摘要不变。
- 安装后 epoch205 再读实际进程环境，证明桌面启动的 PATH、TERM、COLORTERM、LC_ALL、LC_CTYPE 与原后台不同；旧实现将全部计入 agy 指纹，当前会因此拒绝原绑定。这复现了明确的启动环境误判路径，但不能倒推原17:21的未细分异常一定同因。修复仅排除 PATH 和终端/locale 显示变量：仍绑定已解析 agy 的绝对路径、文件身份、版本、模型/强度、固定隔离配置、home/代理/证书及其他允许环境。真实旧/新 runtime 环境计算的新语义指纹相等；证书变化仍必须拒绝。
- OpenCode 2.2.6 原生记录证明模型连续九次尝试不存在的 skill。全工具 deny 仍暴露 skill 元工具，随后虽然生成 JSON 回复，但原生工具事件不符合受控执行合同，被正确拒绝。基础及隔离 profile 显式禁用 `opencode.tool.skill` 插件，保持原生工具事件和动作校验。
- 真实修复验证又发现 OpenCode 在合法 JSON 后附加无 `---` 的终端 `_used_` 尾注。现兼容带/不带分隔线的固定尾注并保留公开文本；其他尾随文字、非法动作、超长文本仍拒绝，不放宽 JSON 动作 schema。
- 旧 UI 所有失败都显示泛化提示。现在按每位成员的 delivery → turnId → attempt.id 找原因，不借用另一成员最后一项错误；执行状态与展开回执分别显示未启动/回复校验失败及对应中文说明。

## 实现和边界

成员绑定异常新增固定错误码，区分缺失、阻塞、配置变化、身份变化和目录权限变化。准备、绑定、上下文、调用、协议解析/校验等阶段异常写入私有 `activity/<workspaceId>/conversation-failures/<turnId>.json`，只含身份、阶段、错误码、时间及原因摘要哈希，不记录 prompt、原生 session ID、环境或原始输出；不可覆盖，诊断写入失败不改变执行所有权或重试规则。永久删除会话精确清理所属诊断，保留其他会话记录。

没有恢复旧 Room 执行、放宽 unknown/原生身份校验、直接改写绑定注册表、删除用户数据、自动重发正式消息或冒充成功。

## 验证证据

有重叠的测试组不相加；修复后相关代码/依赖未变化的证据复用。

| 检查 | 命令/结果 | 日志 |
| --- | --- | --- |
| 首轮红绿 | 新增三项先准确失败，修复后 3/3 | `/tmp/am-member-failure-red.log`、`/tmp/am-member-failure-green.log` |
| 关联回归 | `node --test dist-node/tests-node/{conversation-opencode2,conversation-opencode-isolation,conversation-antigravity,room-member-session,conversation-native-protocol,conversation-client,conversation-context-delivery}.test.js`；74/74、退出0 | `/tmp/am-member-failure-related.log` |
| 成员原因归属/诊断清理 | UI、原生协议及客户端三文件 33/33、退出0；成员 attempts 逆序仍正确匹配；诊断删除不影响其他会话 | `/tmp/am-member-failure-ui-tests.log` |
| 实际裸尾注 | 原解析器准确红灯；`node --test dist-node/tests-node/conversation-output.test.js dist-node/tests-node/conversation-native-protocol.test.js`；13/13、退出0 | `/tmp/am-member-failure-footer-red.log`、`/tmp/am-member-failure-footer-tests.log` |
| Node 编译 | `npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs`；退出0；顺序构建，不删除其他构建所用 dist-node | `/tmp/am-member-failure-footer-build.log` |
| Studio 类型 | `npx tsc -p apps/studio-web/tsconfig.json --noEmit`；退出0 | `/tmp/am-member-failure-studio-types.log` |
| 前端生产构建 | `npm run build:studio-frontend`；退出0 | `/tmp/am-member-failure-frontend.log` |
| 包边界 | `node scripts/check-boundaries.mjs`；退出0 | `/tmp/am-member-failure-boundaries.log` |
| 真实工具 | 临时私有会话，共5次模型调用：Gemini首轮/同绑定续聊成功；OpenCode关闭skill后首轮发现裸尾注，复用原输出离线重解析通过，再经显式新代际首轮/同绑定续聊成功；连续标记记忆正确，原生工具事件0，全部进程确定释放 | `/tmp/am-member-failure-native-final.json`、`/tmp/am-member-failure-native-final.log` |
| 正式 Gemini 只加载 | `node /tmp/am-member-failure-load.mjs`；原 session 可加载、同配置回执/健康退出、绑定文件不变，模型调用0 | `/tmp/am-member-failure-load.json`、`/tmp/am-member-failure-load.log` |
| 桌面/终端环境补充修复 | 新增同session跨PATH/终端/locale测试先准确红灯；改后 `node --test dist-node/tests-node/conversation-antigravity.test.js dist-node/tests-node/conversation-native-protocol.test.js` 32/32、退出0；证书漂移拒绝/恢复原ID续聊仍通过。Node重编译、包边界退出0；不重复其他不受影响检查 | `/tmp/am-member-failure-environment-red.log`、`/tmp/am-member-failure-environment-build.log`、`/tmp/am-member-failure-environment-tests.log`、`/tmp/am-member-failure-environment-boundaries.log` |
| 最终 runtime 环境 | epoch206真实进程环境与原epoch202快照的新语义指纹一致，模型调用0；旧裸环境指纹确实不同，不冒称与旧binding.configHash匹配 | `/tmp/am-member-failure-environment.json` |
| 原生界面 | 原会话已连接、3成员/5消息/22项文件，Gemini与OpenCode不同失败标签及各自回执可读，空输入 | `/tmp/am-member-failure-verified.png` |

真实验证初版脚本错误地将一次 tick/idle 当作多人队列全部完成，过早读取报错；后续复用已成功 Gemini 回合继续验证，没有重复首轮。临时会话原生 OpenCode 数据精确删除，临时服务、私有目录和进程清理，失败证据保留。上述事实不代表正式失败消息已重跑或成功。

## 隔离安装和旧绑定处理

仅更新 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app` 的 frontend、core、runtime 三个目录；备份 `/Users/zz/.local/share/agentmesh/app-backups/member-failure-1794484732549` 保留。源/暂存/安装摘要一致，其余 Resources 摘要不变，ad-hoc 签名及 deep/strict 验证退出0；没有替换正式 App、全局 CLI、发布或推送。

准备时 epoch202；退出尚未完成和 OWNER 缺失两种情况均在替换前拒绝。用原安装包恢复 runtime，认证 clients/active/unknown 均0后受控停止 epoch204；更新后重开 epoch205。发现桌面启动环境误判后补上述修复，再只替换 runtime，备份 `member-failure-env-1794486064662`、源/暂存/安装摘要、其他Resources未变及严格签名通过；认证空闲并受控停止epoch205，最终重开epoch206，status/impact身份匹配、active/unknown均0。点选原会话沿用显式恢复路径，冻结/恢复记录按实保留；无目录权限弹窗。

正式 OpenCode 旧绑定为 blocked、initialized=false，首次未成功。已通过认证 `member.config`、同 profile、`expectedEpoch:1`、`replaceSession:true`（请求 `d0077b4f-2dff-40f8-8911-587e356261d1`）安排下一次安全回合启用新代际。Gemini旧绑定ready，但旧原始环境指纹不等于修复后的语义指纹，亦经同一正式配置流程安排一次代际过渡；已向用户明确旧工具内部记忆不继承。旧绑定、公开聊天、失败消息和回执完整保留，不接上已失败OpenCode原生隐藏记忆、不自动重发、不篡改binding.json。两位当前均为 epoch1 加 pendingConfig，实际新代际须用户下一次发送才创建，不称其已经在正式会话续聊成功；Codex未变。

该操作首次验收脚本错误断言不存在的 `Receipt.state`，在命令已提交后失败；随后只读原存储审计事件及API配置确认，未再次提交。SDK show不返回此无notice事件，审计从存储只读核对。正式消息 deliveries/attempts 与初始证据相同，仍是5条消息。

[脱敏安装/验证摘要](P9-member-failures-install-20261112.json)。本轮私有 runtime 环境临时文件和安装暂存清理，备份/脱敏证据保留。

本切片主控自审完成；没有新增付费外审或全量。当前唯一下一步回 P7.Z，包含 P9.SYSTEM 的有效独立外审及既有 deleted 数据残留仍未验收，整体 `not_ready`。
