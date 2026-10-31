# P1 阶段门禁

- 日期：2026-10-30；P1.1 `45a0280`，P1.2 `156218a`。
- 已交付：通用协作群数据合同、3 成员总览 fixture、30 项合同测试、7 项能力测试、真实 Claude 工具禁用/最终通道/分离 cwd/活动中取消探针及明确降级矩阵。
- 验证：`npm test` 770/770，边界和 whitespace 检查退出 0；`.agentmesh/p1.2-full-test.log`、`.agentmesh/p1.2-boundaries.log`；真实探针见 `p1.2.md`。全局样例能定位三位成员、两个阻塞任务、一个待决策与文档分叉。
- 阶段外审：Opus 5.5 independent `workflow-20261030181429`；300 秒首次超时，600 秒重试于 2026-10-30T10:27:44Z 完成。0 Must / 6 Should / 5 Nit，明确 P1→P2 无阻断项，可以开始 P2。
- 主控处置：以下均采纳为 P3.1 启用前检查，未冒充已实现。P1 能力模块当前仍 fail-closed，仅提供合同和诊断；P2 持久化不执行 provider，暂不受到这些缺口影响。

## P3.1 必须关闭的能力证据待办

1. 实际 env 全量 hash 过于易变：采用一致的受控环境或稳定身份投影，保留路由/模型/配置目录/代理/显式覆盖等敏感配置变化失效，排除 PWD/SHLVL 等无关启动噪声；不能盲目删除未知执行相关环境。变更后重跑真实探针。
2. 宿主隔离不可由 toolsDisabled 推断：新增 hostIsolation=unsupported，观测实际模型、hook/plugin；核实固定 safe-mode profile 的真实行为。没有观测证据时继续 unknown，不宣称无副作用或沙箱。
3. 取消保存触发事件和停止后是否出现 final；只有明确活动信号且最终无 result 才满足活动中取消。
4. 工具/MCP/cwd/工具事件统计覆盖取消实例，不能只汇总三个成功实例。
5. invocation/attempt 证据冻结 profileVersion/CLI/configHash/probe ID 或时间；这属于 P3 调用记录，不能强塞进不感知真实执行身份的 parser 返回值。P2 blob 存储接受有 schema 的调用证据，公共 Turn 若需引用在实际接线前扩展并回归。
6. 定义 evidence maxAge 和未来时间拒绝，或明确无过期政策；默认模型须绑定实际观测模型。P3 上线门禁完成前不可启用自主调用。

## 诊断与健壮性待办（同属 P3.1）

- hash 使用确定性 ASCII/code-unit 排序；工具事件匹配覆盖后缀形式并拒绝非空 permission_denials。
- 失败取消保留可解析的失败观测，用能力不满足解释失败，避免伪称证据格式坏。
- stderr/parser error 不持久化任意原文，改为脱敏或摘要 hash/长度；当前探针仅合成输入，历史日志是本地诊断，不能保证所有未来 provider 日志无密钥。
- capabilities 使用固定 key 联合类型，避免 typo 静默漏检。

## 范围校准

P1 阶段 ready，表示可进入持久化实现。产品 `not_ready`；P2 事务、P3 调用、P4 API、P5 Studio、P6 验收及 P7 扩展均未完成。README/用户手册此时不宣称可用，暂无需修改。没有发布、推送或合并。

唯一下一步：P2.1（实现已准备，15 项首轮测试通过；仍需修复锁审查问题与正式外审）。

Verdict: ready

## P3.1 关闭记录（2026-10-31）

以下为后续实现证据，不改写上面 P1 当时尚未实现的结论。

1. 环境身份：probe 与实际 spawn 共用 `roomProcessEnv`；仅剔除 PWD/OLDPWD/SHLVL/`_`/实测易变的 CODEX_TOOL_CALL_ID，未知变量继续纳入 hash。
2. 宿主边界：profile v2 记录实际模型/插件及 hook 事件；hostIsolation 固定 unsupported，hostContext 保持 unknown。
3. 活动取消：记录触发 type/subtype/index、停止信号、finalObserved 和 processGroupGone；不满足即不具备能力。
4. 全实例统计：三个成功实例及取消实例共同验证工具/MCP/cwd/两处 canary/工具和 hook 事件；插件漂移不能被 null 吞掉。
5. 调用证据：Turn 关联 intent/started/result/protocol blob，冻结 profile/CLI/configHash/probeRef/id/time、模型/插件、两个目录、快照 hash；started 保存 PID/host/start。
6. 有效期与模型：24 小时过期及未来时间拒绝；默认或别名模型绑定真实观测值，每次调用再次校验。

诊断待办也已实现：code-unit 稳定排序、工具事件后缀与 permission_denials 校验、失败取消保留合法失败观测、stderr/parser error 仅摘要 hash/长度、capabilities 固定联合 key。凭据和 PEM 的 JSON 解码后脱敏另有回归。

真实重新探针 `probe-cBsoM5` 通过，真实 Room runner smoke 已通过；详细测试、限制及独立复核见 [p3.1.md](p3.1.md)。能力待办实现已齐备，P3.1 最后门禁仍以该文档最终裁决为准。
