# P11.REPLY 分工回复格式兼容与原会话续用

2026-11-14，用户反馈发送消息后出现“回复校验未通过”。基线 `ceb4323`，开始时工作树干净；本片仅排障和修复，不安装或重启试用 App。

## 已确认的根因

只读核对用户实际 invocation、分阶段失败诊断及 OpenCode 2.x 的原生消息库。进程退出码为 0，退出及进程组回收确认，未超时、未取消、无输出溢出或观察器错误；原生身份/活动校验已经通过。失败位于 `response.parse`：主 Agent 返回两条 `task.delegate`，均省略 `dependsOn`。本地重放同一回复得到两个 `actions.*.dependsOn` 缺失错误，错误消息 SHA-256 与现场 `causeHash` 完全一致。首条成功回复是合法空 actions，可正常解析。

因此失败发生在分工落盘/派发之前。后续两个 `service_restart` 冻结/恢复事件发生在该调用之后，是独立的后台重启记录，不是这次约 18 秒调用失败的原因。本片未改变重启冻结、显式恢复或 CLI 不解冻的规则。

用户正文、原生 session ID、环境和凭据不写入本记录或仓库。提取的原始回复只用于私有本地回放，结束后删除本次创建的临时副本，原始用户数据和失败证据保留。

## 修复与边界

- 仅在 provider 回复入口，将 `task.delegate` **缺省**的 `dependsOn` 归一为 `[]`，表示没有声明前置依赖。显式依赖保持原样；`null`、非数组、非法项、额外字段和未知动作仍拒绝。核心公开 schema 仍严格要求依赖数组，后续成员范围、权限、等待图/环、深度和预算校验继续执行。两处分工 prompt 明确要求无依赖也填写 `[]`。
- 原生生命周期/身份通过后，回复解析或执行前格式校验失败使用 `PROVIDER_RESPONSE_INVALID`。本次仍失败，其中动作不执行，不确认上下文账本；已确认的原生绑定保持 ready，后续用户新发送/修改重发继续同 session、同 epoch。原生身份、活动、进程观察或退出异常仍沿用阻断，禁止静默新建和自动重放。
- 兼容旧版已经 initialized 的 blocked 绑定：只有 lastAttempt、成员、通道/代际、profile、配置指纹、目录匹配，且私有诊断明确为 `response.parse`/`response.validate`，同机的原始 resume 回执完整、退出码 0、进程组现已消失时，才允许下次用户请求继续原绑定。不释放 pending 所有权；缺诊断、错误阶段/turn/host、未确认退出、观察器失败和配置漂移均保持阻断。历史 `sessionReusable:false` 仅用于旧取消回执语义，不覆盖独立的解析失败证据。未在现场改写用户绑定或重发失败消息。
- 就地提示改为“成员回复格式有误”“成员回复格式不符合要求，其中的操作未执行。原工具会话已保留，可修改消息后重新发送。”原有身份/活动异常仍有各自提示。

## 定向验证

所有模型输出均来自受管合成 CLI 夹具，无真实模型请求。Node 构建串行；构建后再补回前端产物，没有并行删除 `dist-node`。

1. 红灯：`npm run build:node` 退出 0；`node --test dist-node/tests-node/conversation-output.test.js dist-node/tests-node/conversation-response-recovery.test.js` 退出 1，27 项中 19 通过/8 失败，明确捕获缺省字段、格式失败误锁和旧绑定不能恢复。日志 `/tmp/am-response-red-build.log`、`/tmp/am-response-red.log`。
2. 修复后 Node 构建退出 0；`node --test --test-concurrency=2 dist-node/tests-node/{conversation-output,conversation-response-recovery,conversation-native-protocol,conversation-cancel-resume,room-member-session,conversation-opencode2,workspace-conversation-ui}.test.js` 退出 0，7 文件 **102/102**。日志 `/tmp/am-response-green-build.log`、`/tmp/am-response-green.log`。覆盖 Claude/Codex/OpenCode 首轮和续聊格式失败后同 ID 续用、失败不确认账本/不自动重放、旧证据恢复和拒绝矩阵、原有取消续聊、执行前文件动作拒绝及就地中文提示。agy 本轮没有独立合成或真实工具验收，不冒称四工具真实通过。
3. 补充现有协调测试，让两条原始模型分工实际省略依赖，再经过生产解析器进入调度。最终 Node 构建及 `node --test dist-node/tests-node/conversation-coordination-execution.test.js` 均退出 0，**9/9**；B/C 并行、主成员 FIFO/最终汇总、越权/环/预算/取消边界通过。日志 `/tmp/am-response-final-build.log`、`/tmp/am-response-coordination.log`。前一项源码未变证据复用，没有重跑 102 项或全量。
4. 真实原始回复只读离线回放：解析得到两条动作及两个空依赖列表。当前已终态 execution 直接检查仍被 `EXECUTION_AUTHORITY_CONFLICT` 拒绝；仅在内存还原当时 active/revision 后，现有分工授权检查通过。未应用动作或改动用户文件，脱敏结果 `/tmp/am-response-private-replay.log`。这不是一次真实重新执行或失败消息恢复。
5. `npm run build --workspace @agentmesh/studio-web`（含类型检查及前端构建）、`npm run check:boundaries`、`git diff --check` 均退出 0。日志 `/tmp/am-response-frontend.log`、`/tmp/am-response-boundaries.log`。机器摘要见 [P11-reply-format-20261114.json](P11-reply-format-20261114.json)。

主控自核：省略兼容位于 provider 边界，不丢弃非法动作伪装成功；回复失败只在执行任何 runtime 动作之前允许保留绑定。旧绑定恢复在私有事务内核对原 lastAttempt，不重置 session/epoch、不移除未知执行 fence，原取消分支规则保持。分工/队列/文件权限的最终守卫未改；失败请求不会因本片安装或重启自动重放。

本片源码与定向验证完成，无全量、付费外审、真实模型调用、安装、发布或推送。试用 App 仍是旧安装，P11 修改消息、侧栏修复及本片均未安装，需用户明确安排后更新及原生复验。集中独立审查留既有 P7.Z，整体 `not_ready`、P9.SYSTEM 外审、真实触控板轻触、deleted 残留及 agy 暂缓保持；根 `plan.md` 为唯一状态源。
