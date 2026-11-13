# P10 主Agent协调方案审查记录（2026-11-13）

本文件只保存方案审查证据和处理结论；根plan.md的P10是唯一设计与执行状态源。本轮范围为整理方案并请Opus 5.5审查，未改产品实现、未安装、未提交、未发布推送。

- 基线：`codex/collaboration-rooms`，`cc83c1f`，起始工作树干净。
- 已读规则：my-coding-plan、项目agentmesh技能、brainstorming、using-superpowers、receiving-code-review、verification-before-completion及适用AGENTS。按用户要求沿用根计划，不另建并行实施计划；只要方案时不顺手实现或提交。
- 事实核对：runtime多@按根消息/成员各建execution，切主没有会话空闲守卫；权限/因果过滤和session绑定的增量送达账本已存在。方案是新增拟议合同，不能把旧验证视为已实现证据。
- 当前合同：不@给主、单@直达、多@唯一主协调；其他成员并行、各成员FIFO；当前会话所有请求结束且取消退出核对后才可切主；原生session保留，主按需补获准未读公开信息。

## 首轮独立审查

- AgentMesh CLI：已安装`0.3.5`，未覆盖；doctor已通过（ready=true、auth_probe=passed）。
- reviewer：`a-4fe00e0b`，label `Claude Code Opus 5.5 High`，model `claude-opus-5-5[1M]`，未以Opus 5替代。
- workflow：Review Gate `w-9d94d0db`；run `workflow-20261113164849`，review=Opus 5.5，decide=current；模式independent，超时240秒。
- 冻结输入：`/var/folders/z7/5qhdvww90052dvmch53l7_lm0000ks/T/am-primary-plan-20261113-KGezSu/submitted-plan.md`，SHA-256 `62dbb6969a0df35429d2e2afbedf47e854a7540dafeed962ef5f798b9e7b3a13`；内容为根计划P10的原始提交快照，14675字节节选。上下文包39368字节（不是token计数），仅审该方案及必要代码。
- 命令：`agentmesh run --workflow w-9d94d0db --review a-4fe00e0b --decide current --task-file <临时task.md> --title 主Agent协调方案审查 --timeout-seconds 240 --review-session-mode independent --context-file <submitted-plan.md> --scope plan.md --scope packages/runtime/src/conversations/lifecycle.ts --scope packages/runtime/src/conversations/message-executions.ts --scope packages/runtime/src/conversations/context.ts`；创建退出0。
- 派发：`agentmesh flow dispatch workflow-20261113164849 --stage review --timeout-secs 240`；退出1，status确认`timed_out`、240084ms，无模型实质输出；findings只有派发失败说明。失败不计通过。`flow prompt --stage decide`可读，但`attach`退出1，CLI拒绝在review未完成前附加决定；原run保留timed_out。主控失败决策文件保留于临时目录，记录needs_decision，由第二次独立审查补缺口，不伪造review完成。
- 本轮曾误传空`/dev/null`作为task-file，CLI退出2且未创建run；修正为实际任务文件后创建成功，不是审查调用失败或通过证据。

## 验证及边界

- `git diff --check`：当前退出0；只证明差异格式，不能代表功能验收。
- 本轮产品代码、依赖、配置未变；不跑功能测试、构建、原生安装或全量，复用先前事实用于方案分析。
- 首轮没有可接受或拒绝的模型发现，外审缺口尚未关闭；超时不计通过。
- 保留P7.Z、P9.SYSTEM外审、真实触控板轻触与deleted残留门禁；整体not_ready。

## 同模型缩小范围重试

- run `workflow-20261113165545`；仍为同一Opus 5.5/independent，360秒上限，只审合同自身，不再要求扩展读代码或整份旧计划。没有换模型或放宽结论标准。
- 原始快照保持不改；主控自审另补两点后保存`submitted-plan-retry.md`：根提前失败/取消由runtime在原消息确定性收口，不突破终态fence再唤醒模型；状态投影也必须过滤后发控制命令的因果影响，不能直接取最新revision穿越旧请求。
- 自审依据：`message-executions.ts:settleMessageExecution`在根终态直接返回且子失败可置根failed；`context.ts`现有请求cutoff不可穿越的合同。它们是主控自查，不能称为Opus已提出的发现。
- 创建/派发退出0，review完成94823ms，`fresh/hermetic=true`、`registry_write=false`；原始结论为暂不进入实现、1 Must/4 Should/0 Nit。原文保存[P10 Opus 5.5原始意见](P10-opus55-plan-review-original-20261113.md)。状态/输入hash及计时见同名JSON。调用成功只证明拿到结论，不证明方案通过。

## 发现核对及处理

| 发现 | 主控事实核对与处理 |
| --- | --- |
| Must：子失败使根终态，其他成员结果及主汇总丢失 | 接受设计改进。现实现确实在非成功子turn时直接置execution failed，故新coordinated根需单独处理：只终结失败edge、其他独立成员继续，依赖失败的未启动分支取消并记原因；各分支终态且退出确认后主汇总，再按真实结果置根completed/failed。主失败/用户取消才走停止、核对与runtime收口，终态不再执行动作。 |
| Should：汇总在主FIFO及因果边界未明确 | 接受需要明确排队，不采纳“等待根不占主成员FIFO、后发R3可先进入”的建议。`member-queue.ts`内部消息按根sequence排序，原生session又必须复用；让R3先进入同一session后，过滤prompt无法消除已见R3的私有记忆。选择主等待子结果时仅释放进程、保留逻辑队首，续跑/汇总用原根位置及自身衍生因果，后发主请求排队，其他成员独立执行。补对应测试。 |
| Should：附件“需要的成员”不明确 | 全接受。提交前校验主+全部被选成员都能读根、附件及必要显式引用完整来源链，否则保留草稿并拒绝，不等委派时必然权限失败。 |
| Should：省略计数/分页游标泄露隐藏记录 | 全接受。只在获准集合计数与分页，不使用原始全局序号缺口；opaque游标受成员/会话/epoch/范围/因果校验。 |
| Should：无法核对的unknown/旧work导致永久锁死 | 有条件接受。核对`conversation-transport.ts`命令和`native-runner.ts:reconcile`，P9没有现成通用人工关闭命令；P10.4明确补入口。须有可信进程退出证据，用户可结束结果未核实请求并保留unknown/副作用审计、fence及绑定阻断，不自动重发；无退出证据仍不能点击解锁。 |

未采纳的建议片段：预算耗尽一律终结根会破坏现有`controlMessageExecution`的waiting/budget和用户追加合同，继续显式等待/追加/取消，不自动扩额。不能把用户愿意放弃结果当作进程已安全退出的证据。常规送达去重与模型明确按需重读区分，重读仍受预算及权限约束。

第二次run的decide通过prompt/attach记录原提交`not_ready`及上述处理，等待修订复核；不将主控修订称为模型已经通过。

## 修订后定向复核

- run `workflow-20261113170127`，同一Opus 5.5/independent，240秒上限；仅核查上述5项和必要关联风险，未增加新模型或实现任务。
- 输入：`submitted-plan-final.md`与原始外审意见，保留前两版快照；状态与hash将写同名JSON。
- 派发退出0，review完成61703ms；`fresh/hermetic=true`、`registry_write=false`。复核原5项均关闭、0 Must/1 Should/1 Nit，结论是无剩余阻断、方案可进入实现（开工前用户确认）。原文保存[P10 Opus 5.5复核意见](P10-opus55-plan-review-followup-20261113.md)。
- 新Should：跨根等待环。经核对，现有`member-queue.ts`只有逐成员/原根sequence排序，没有等待图检测；新coordinated保留主逻辑队首后，单@与多@交叉委派须额外防环。方案已加有界等待图，在coordinated入队、委派原子批次提交及派发复验时检测，成环则拒绝新增批次并公开获准原因，既有结果保留，用户/协调者显式调整或取消，不通过让未来请求进入主session解环。示例具体能否由旧排序独立形成，取决于新保留队首实现；因此以新调度合同的预防约束接受，没有声称现代码已复现该死锁。
- 新Nit：人工关闭固定为整个根。明确控制操作requestId只是幂等键，目标用execution/work ID+revision；结束整根、停止关联调用，原处提示不会生成主汇总，只显示已有结果。本版不新增只关闭unknown子委派后继续的细粒度恢复。
- 最后两项按建议回写根方案和HANDOFF并主控核对，未再次外审，不宣称最终全文LGTM。decide通过`flow prompt/attach`记录方案范围`ready`，产品整体仍not_ready、用户尚未确认实施。

## 本轮收尾

- P10.0文档交付完成，P10.1–P10.Z未实施；根计划逐项保留未完成。唯一下一步P10.1，等待用户确认实施后启动。
- 旧合同中U5/A16/第3.2节已注明新策略覆盖，其他历史轮次记录保持其证据时点，不能当作当前产品已按P10运行。
- 本轮只改根plan.md、HANDOFF、审查日志/脱敏JSON和两份原始意见，未改README（产品行为尚未实现），未动产品/安装/全局CLI/旧数据，未运行测试/构建/全量。未自动commit，符合本轮仅方案授权范围。
- `git diff --check`及文档范围/状态/hash核对通过；功能与发布门禁保持原记录，不将文档检查当功能验收。

文档范围核对初次脚本错误使用trim移除git porcelain首行状态空白，导致路径被截短、误报产品代码改动；改为`git status --porcelain -z -uall`按NUL分隔并保留状态列后，6份文件均为文档。计划勾选、实施未开始状态及最终计划SHA-256一致；此为校验脚本自身失败，不是产品或测试结果。
