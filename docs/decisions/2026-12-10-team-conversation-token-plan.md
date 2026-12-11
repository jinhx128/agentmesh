# 团队会话降低重复 token 消耗 技术计划

## 1. 背景

- 当前现状（已核实，行号以 2026-12-11 的 `main` HEAD `711e597` 为准，工作区干净，`dist-node` 与源码一致）。会话运行时相对原基线 `bc35fd7` 只有 rooms → member-sessions/fs 的改名，逻辑未变；`member-session.ts` 已搬到 `packages/runtime/src/member-sessions/member-session.ts`：
  - 团队会话里一条用户消息会触发多次原生 CLI 调用。协调模式至少是「协调者规划 → 每个被派成员 1 次 → 协调者汇总」。单条请求调用上限 8 次（`packages/runtime/src/conversations/message-executions.ts:70`）。
  - 每个成员续用自己的原生会话（`resume`），固定说明段落只首发一次、每 10 轮刷新（`prompt.ts:41`、`prompt.ts:65-69`），已送达的历史靠送达记录去重（`context-delivery.ts`）。这一层已经做得比较省。
  - 2026-12-10 用真实的 `conversationContext` 与 `buildConversationPrompt` 模拟「3 人协调、3 轮、每条成员回复 5.3KB」，结果见 §1.1。
- 问题来源：用户要求分析团队会话是否费 token，并明确「token 随对话累加是正常的，要查的是额外重复或冗余的消耗」。
- 相关上下文：`packages/runtime/src/conversations/{context,prompt,context-delivery,context-read,message-executions,native-runner,output,executor}.ts`、`packages/core/src/conversations.ts`、`apps/studio-web/src/features/workspaces/NewConversation.tsx`。
- 计划维护：本文件是本任务唯一事实源。执行中的进度记录、审查结论、决策都写回本文件；与 GPT 6.2 Astra 的讨论结论写入 §10。

### 1.1 模拟实测（事实）

每次调用成员实际收到的提示词里，「历史」部分的构成：

| 调用 | 提示词 | 历史条目（括号为 KB） | 观察 |
|---|---|---|---|
| 第 1 轮 协调者规划 | 3.8KB | 无 | 含两段固定说明，正常 |
| 第 1 轮 b 子任务 | 1.9KB | 用户、协调者回复 | 正常 |
| 第 1 轮 c 子任务 | 7.3KB | 用户、协调者回复、**内部消息、b 的回复 5.3** | c 先收到了 b 的全文 |
| 第 1 轮 协调者汇总 | 14.0KB | 内部×2、b 回复 5.3、c 回复 5.3 | 汇总需要成员回复，合理 |
| 第 2 轮 协调者规划 | 1.7KB | 无 | 去重生效，很省 |
| 第 2 轮 b 子任务 | 13.1KB | 内部、**c 回复 5.3**、内部、**协调者回复 5.3**、用户、协调者 | 历史 11.2KB，b 本轮只需回答分派的问题 |
| 第 2 轮 c 子任务 | 13.1KB | 内部、**协调者回复 5.3**、…、**b 回复 5.3** | 同上，互相收对方上一轮全文 |
| 第 2、3 轮 汇总 | 12.8KB | 同第 1 轮 | 稳定 |

### 1.2 对上一轮结论的修正（事实核对）

- 上一轮写「历史读取结果最长 50000 字符，会再发给每个成员」是**推断，未实测**。核对代码后：`contextRead` 的结果走 `toolResults`，作为内部消息发回**发起读取的同一个成员**（`message-executions.ts:278`，`enqueue(..., turn.participantId, ...)`）。Astra 评审后更正：该消息是否进入其他成员的历史，取决于可见性过滤，而 `visibleConversationMessages`（`context.ts:19-25`）只看加入时点、授权、附件和输入祖先，**不看收件人**。Astra 在内存里复现了「A 读取历史后，B 的下一条根请求同时带上原文和 `Runtime file results` 副本」，所以 R5 是**有条件成立的跨成员重复发送**，不是越权泄漏（B 本来就有权读原文）。我读了同一段代码，判断一致，复现本身留给 P1.3 固化。
- 上一轮写「Claude 记录的 inputTokens 是单次调用最大值，所以显示偏低」是事实（`native-runner.ts:210`），但这是**界面展示**用的「上下文占用」口径，本来就是要显示当前上下文大小，不是计费口径。要回答「花了多少 token」，需要另一个**累计口径**，现在没有。这是缺口，不是 bug。

## 2. 目的

- 要达成：去掉团队会话里确实重复、无用的 token 消耗，且不改变成员能力、权限边界和协调结果的正确性。
- 成功标准：
  1. 有一个可复现的**基线**：同一份模拟脚本，在改动前后输出每次调用的提示词字节数，改动后总量下降，且下降来源可解释。
  2. 独立的被分派成员默认不再收到其他成员上一轮的**全文**（索引里仍有 80 字摘录；已有原生会话也保留它先前见过的内容）。必送项见 §4.3 D1：同请求内的用户澄清、待审结果、依赖结果与评语、返工评语、协调重试所需的原问题。体积超过单页读取上限的记录和带附件的记录不降为索引。
  3. 协调者汇总、重试、复核、`contextRead` 的行为不变：现有会话相关测试（`tests-node/conversation-*.test.ts`，67 个文件）通过。
  4. 用量统计能区分「当前上下文占用」与「本轮累计消耗」，并按请求汇总，能回答「一条消息花了多少」。
- 入口门槛：
  - 工作区干净（已确认）；改动前先在本机跑一次基线脚本并保存结果。
  - 本方案 P1 的统计缺口补齐前，**不用估算当作结论**。
- 不解决：
  - 不改 CLI 自带的系统提示词、工具定义大小（这是原生 CLI 的固定开销，不在 AgentMesh 控制范围）。
  - 不改成员各自的原生会话增长（这是正常的累加）。
  - 不改「自主组队」的默认值（产品决策，见 §4 备选，需用户定）。
  - 不改变可见性/授权规则（谁能看到哪条消息）。本方案只改「**默认带哪些**」，不改「**能不能读**」，成员仍可通过 `contextRead` 按需读取。

## 3. 边界与约束

- 影响范围：`context.ts`（历史选择）、`prompt.ts`（提示词拼装）、`message-executions.ts`（子任务输入）、`native-runner.ts`/`worker.ts`（用量）、`packages/core/src/conversations.ts`（用量 schema，`strictObject`，加字段需同步前后端）。
- 技术约束：
  - `visibleConversationMessages` 是**授权边界**，被 `api.ts`、`routing.ts`、`executor.ts`、`context-read.ts` 等 7 处使用。**不得为了省 token 去改它的语义**；只在「构建提示词的历史」这一层做二次筛选。
  - `inputMessageIds` 同时是授权证据和上下文来源。**持久化的 `turn.inputMessageIds` 不能改成「本次发送清单」**（Astra 评审，已核对）：`executor.ts:130-135` 会继承同成员、同 epoch、同 channel 的旧来源，`executor.ts:218-221` 把它写到输出消息，`context.ts:19-25` 再递归校验输出的全部祖先。若只记录本次短提示词的来源，成员在已恢复的原生会话里引用上一轮受限材料时，输出的可见性校验会漏掉旧祖先（这一点是**推断**，P2.1 用测试证实）。要区分三类集合：本次提示词的来源（正文、索引摘录、状态来源）；输出证据（并上原生会话旧来源）；正文送达回执（只含完整送达的消息，`context-delivery.ts:73-79`，索引 ID 不得写入，否则以后真要全文时会被 `knownMessages` 跳过）。
  - 1000 条上限要检查**最终并集**：`native-runner.ts:111` 与 `native-runner.ts:123` 现在检查的是新增集合的长度，之后再并入旧来源（`executor.ts:135` 的 `blocked` 也是同类判断）。schema 上限在 `packages/core/src/conversations.ts:101`（`max(1000)`）。
  - 上下文要在**两处**选择：`executor.ts:108` 预选，`native-runner.ts:106-115` 取得真实会话回执后重选并覆盖。只改预选不生效，最终提示词以第二次为准。
  - `conversation-invocations/<turnId>.json` 是证据文件，读取方（`executor.ts:199`、`request-close.ts:16`）只校验固定字段；新增字段不影响，但不能改已有字段含义。
  - 提示词里每一句固定说明已经按内容哈希去重，改措辞会让所有存量会话的成员重新收一次该段（一次性成本，可接受，但要在日志里写明）。
- 假设（待验证）：
  - A1（Astra 评审后修订）：**普通独立分派**只需「本次分派 + 根请求 + 依赖结果」即可完成。代码注释 `message-executions.ts:185-188` 的意图如此，但 `context.ts:100-103` 之后又把所有可见且未知的消息倒序补满。**不适用于**四类场景，它们现在恰好靠通用历史送达：用户在等待后补充的澄清（`message-executions.ts:394-400`，现有测试 `conversation-coordination-review.test.ts:39-54` 要求被补派的 b、c 都收到原文）、`task.rework` 后的评审意见、协调重试的原问题与旧结果（`coordinated-retry.ts:22-40`，新根只引用 `inputMessageIds`，子任务只展开一层）、复核任务的待审结果。
  - A2（已验证）：Codex 的 `token_count` 事件同时含 `total_token_usage`（累计）和 `last_token_usage`（单次）。用 Astra 第一次评审的真实会话（17 条事件，`~/.codex/sessions/2026/12/10/rollout-…01a25e1f-778b-….jsonl`）核对：逐条 `last.input_tokens` 相加 = 1488399 = 末条 `total.input_tokens`，相邻事件无完全重复。**只覆盖单个 turn 内的多次模型调用**；`resume` 第二轮 `total` 是否从零开始、是否含旧值，仍未验证，P1.1 必须取「同一 thread 首轮多次调用 → resume 第二轮」样本。当前适配器只取 `last`（`native/worker.ts:126-127`，终值是最后一次而非最大值，与 Claude 的 `native/events.ts:57` 口径不同）。
  - A3（已核对，Astra 指出）：Claude 同一次 API 响应会按内容块发出多条 assistant 消息，共享 `message.id`，其 `usage` 尚未最终确定，最终总量在 `result` 消息里（`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:4004`，SDK 0.3.333）。所以**不能按每条 assistant 消息的 `usage` 逐条相加**（`native/worker.ts:245-256` 现在逐条上报，只适合「上下文占用」口径）。`result.usage` 只含主循环、不含子代理与辅助调用，口径含这些时要用 `modelUsage`（`sdk.d.ts:6625-6631`）。空回复补问（`native/worker.ts:259`，`lines.length = 0`）会丢掉第一次原生 turn 的记录，要计入。
- 阻塞问题：
  - B1（Astra 评审后细化）：子任务降为索引前，必须先解决 `contextRead` 作为后备的三个缺口，否则「按需读取」不成立：
    1. 单条记录超过一页读不回来：读取按整条记录装页，单页 48KiB（`prompt.ts:15-16`），`context-read.ts:35-45` 没有单条内分页；Astra 复现 49KiB 的消息能被 128KiB 提示词完整选中，降为索引后 `contextRead` 报 `CONTEXT_READ_LIMIT`。
    2. 读取结果只有 `id/sender/text`（`context-read.ts:37`），原消息的图片或文档材料另由 `conversationMaterials` 从 `context.messages` 装载（`materials.ts:13`），降为索引会让附件消失。
    3. 复核任务照 `HISTORY_READ` 的示例请求历史（`prompt.ts:29`，不含 `review` 字段），会在执行读取前因缺 `review` 被判无效（`native-runner.ts:268`），读取续轮还要有调用预算（`message-executions.ts:75-86`）。
  - B2：Codex `resume` 后 `total` 的基线语义（见 A2），P1.1 取样后才能定 P1.2 的算法。

## 4. 怎么做

### 4.1 总体方案

先量后改：先补「累计用量」统计和一个可复现的基线脚本（P1），再按基线证据逐项收敛冗余（P2、P3），最后验证（P4）。每一项都能单独回滚。

### 4.2 冗余点清单与处理（只列已用代码或模拟证实的）

| 编号 | 冗余点 | 证据 | 处理 | 风险 |
|---|---|---|---|---|
| R1 | 独立子任务收到其他成员上一轮全文（第 2 轮 b 收到 c 回复 5.3KB，c 收到 b 回复 5.3KB） | 模拟表 §1.1；`context.ts:100-103` 在 `required` 之外把所有可见且未知的消息倒序补满（Astra 核对同意此原因） | 独立分派的通用历史改为「根请求 + 本分派 + 依赖结果与评语 + 必送项」，其余降为 `omittedIndex`。**两处选择都要改**（`executor.ts:108` 预选、`native-runner.ts:106-115` 重选）。必送项见 D1。前置：补齐 B1 三个读取缺口 | 高：必送项漏一类就会答非所问，见 A1 |
| R2 | 同一轮里先完成的成员回复，被后启动的并行成员收到（第 1 轮 c 收到 b 的 5.3KB） | 模拟表 §1.1；同时会削弱成员独立判断 | 并入 R1。验收措辞：「独立成员默认不收到对方全文」，索引摘录仍存在 | 低，随 R1 |
| R3 | 汇总回复里「协作小结」与「详细结论」是否重复引用成员观点 | `output.ts:160-163` 只证明拼接了两段，**不能证明两段重复同一观点**（Astra）；P1.2 的整轮 token 也量不出段落重复率 | **不改生成逻辑**；见 D2，倾向保留 | 高：影响用户可见输出 |
| R4 | 内部运行时消息（分派指令、汇总指令内含成员状态 JSON）进入其他成员历史 | 模拟表中「内部」条目，单条 0 到 0.5KB | 随 R1；P2.2 先量，小于总量 3% 则「不做」 | 低，量小 |
| R5 | `contextRead` 结果的 `Runtime file results` 进入其他成员的历史 | **已证实，有条件成立**（§1.2，Astra 内存复现）。仅 `contextRead` 路径：`native-runner.ts:291-292` 是 `toolResults` 唯一赋值点，不能凭包装标题推定「原生文件工具」也走这条路径 | P1.3 固化复现：A 读取后 B 的下一条根请求同时带原文与副本。只收窄子任务**覆盖不到** B 的根请求，处理在 P3.1 | 中；**P3.1 已修**（非读取者不可见） |
| R5b | `contextRead.latest` 从全部允许记录倒序取，会把当前请求及本轮已有正文再包装送回 | `context-read.ts:32-35`，Astra 内存复现读取当前根会被再送一遍 | P1.3 量化；确认后在读取时排除本轮已含的消息 | 低，可独立测量 |
| R5c | `workItemId` 路径中，选中的用户补充既进入 `history`，又被提取全文写入 `User supplements included this turn`；工作目标每个 work turn 重发 | `prompt.ts:103-104,115-117`，Astra 指出，**我只读了 `prompt.ts:103`，未复现** | **P1.3 已复现，但形态与 Astra 描述不同**：补充重复的是「当前请求」与「User supplements」，不是 history 与 supplements；目标在首个 work turn 出现两次，之后每个 work turn 一次（§10.3）。确认后在提示词里只保留一份 | 低，可独立测量 |
| R6 | 统计口径缺失：没有「一轮累计」和「一条请求累计」 | `native-runner.ts:204-219` 只保留最大值用于占用显示；终值由 `executor.ts:214` 用 `outcome.usage` 覆盖，Codex 返回最后一次 `last`、Claude 取最大输入，**两家终值口径本来就不同**（Astra） | P1.2 新增累计字段，算法见 A2/A3；不按事件逐条相加 | 中：算错比不统计更糟 |

### 4.3 需要用户决策的点

- D1（关联 B1）：独立分派的历史范围。**Astra 评审后修订，推荐「修订后的甲」**。
  - 修订后的甲（推荐）：独立分派默认只带根请求、本分派请求、依赖结果与评语；**必送项**照常送达：①同请求内等待后补充的用户澄清（现有测试要求）；②复核任务的待审结果；③`task.rework` 之后给执行成员的复核评语（现有测试只断言协调者见到评语，要补成员也见到）；④协调重试所需的原问题、旧分派与旧结果；⑤超过单页读取上限的记录与带附件的记录。其余走索引 + `contextRead`。前置条件：先补齐 B1 三个读取缺口。
  - 原方案甲：只带根请求、分派请求、依赖结果和显式输入。**不采纳**：`task.delegate` 的严格 schema 没有传消息 ID 的字段（`conversation-work-actions.ts:3-8`），新建分派只存根 ID（`message-executions.ts:189`），「显式输入」覆盖不了澄清、返工和重试。
  - 方案乙：保留通用历史，把其他成员的上一轮回复降级成摘要。省得少，行为变化小。
- D2：协调者最终回复是否去掉「协作小结」对成员观点的复述。**Astra 倾向保留**：代码只证明拼接了两段，不能证明重复；成员归属和分歧是小结独有的产品价值。我核对 `output.ts:160-163` 后同意这个依据，**倾向不改**，P3.2 默认标「不做」，除非你要改。
- D3：自主组队默认值（目前默认关闭，所有被选成员都参与）。**Astra 倾向保持默认关闭**：开关明确承诺「关闭时所有被选成员参与」（`NewConversation.tsx:252-258`、`prompt.ts:36`），改默认值要单独评估用户预期。我同意，本方案**不改**，只在统计里量出两种模式的调用数差异。
- 另：Astra 查了三条自动调度路径，**没有确凿的无效调用**。`missingContributors`（`message-executions.ts:112-123`）会跳过已有 owner/reviewer、自主组队和协调重试，补派被选成员是界面明示行为；无分派、无工具结果的根返回 `continue` 会多排一次协调者调用且没有进展判定（`message-executions.ts:300`）；格式无效不会自动重跑同一 CLI；Claude 空回复补问只在同一 SDK 查询内发生一次（`native/worker.ts:259`）。建议统计里把补派、续轮、恢复调用分开记，不凭次数判定无用。

### 4.4 替代方案

- 在 `visibleConversationMessages` 里按收件人过滤：改动最小，但它是授权边界，7 处依赖，**否决**。
- 缩小 `maxBytes`（128KB）：简单，但会让真正需要长历史的单人场景误伤，且不解决「内容本身多余」，**否决**。
- 让成员自己决定要不要历史：已有 `contextRead`，R1 就是把默认值改成按需，是同一思路。

### 4.5 文件 / 模块规划

- 修改：`packages/runtime/src/conversations/context.ts`、`prompt.ts`、`native-runner.ts`、`executor.ts`、`native/worker.ts`、`packages/core/src/conversations.ts`、前端 `context-usage.ts`（仅读新字段，不改占用显示）。
- 新增：`tests-node/conversation-token-baseline.test.ts`（模拟基线与回归断言，复用 `tests-node/fixtures/coordination.js` 与 `fake-native-cli.ts`；不另做脚本，见 P1.3）。
- 数据 / 配置 / 接口变化：`turns[].usage` 新增可选字段（累计输入、累计输出），向后兼容；旧数据缺字段时不显示累计。

## 5. 完整计划

### P1. 先量后改：统计与基线

- [ ] P1 阶段完成门禁（仅在 `P1.Z` 完成审查、日志和 commit 后勾选）
- 阶段目标：能回答「一条消息花了多少」，并有可复现的改前基线。
- 阶段门禁：P1.1 到 P1.3 完成，P1.Z 审查通过。**执行顺序（Astra 建议）**：P1.3 先做并作为 P2 的前置；P1.1、P1.2 与 P2 可以接续推进，P2 不等 P1.2。

- [ ] P1.1 核实各 CLI 的累计用量字段
  - Slice：`P1.1`
  - 依赖：无
  - 文件：`packages/runtime/src/conversations/native/worker.ts`（只读）；`tests-node/fixtures/fake-native-cli.ts`（可能补事件）
  - 目标：确认 Codex 的 `total_token_usage` 在 `resume` 第二轮的基线语义（A2 仍缺这一项）、Claude `result.usage` 与 `modelUsage` 的口径与空回复补问时的两个原生 turn（A3）、OpenCode 与 Antigravity 是否上报用量。
  - 动作：用本机真实 CLI 各取样：Codex 取「同一 thread 首轮多次模型调用 → `resume` 第二轮」；Claude 取一次含工具调用的请求和一次空回复补问；抓原始事件，记录字段名和数值关系。单次最小请求验证不了跨轮重复，不算数。
  - 产出：结论写回 §3 A2、A3；不改代码。
  - 验证：贴出各 CLI 的原始事件片段（脱敏）。
  - 审查方式：自审
  - 审查判定依据：只读核实，不改行为，无副作用。
  - 审查：核对字段名与代码里实际取值一致。
  - 外审执行：不适用
  - 外审失败策略：不适用
  - 证据：事件片段、结论
  - 进度记录：
  - 收尾：标 `[x]` 加删除线，写进度记录，同步变更记录。
  - 提交：`文档：记录各 CLI 累计用量字段核实结果`

- [ ] P1.2 新增累计用量并按请求汇总
  - Slice：`P1.2`
  - 依赖：P1.1。**不阻塞 P2**（Astra：全部用量统计不应阻塞 R1）
  - 文件：`packages/core/src/conversations.ts`、`native/worker.ts`、`native/events.ts`（`workerOutcome` 按白名单重建 usage，只改 worker 和 schema 会丢新字段）、`native/protocol.ts`、`native-runner.ts`、`executor.ts`、`apps/studio-web/src/features/workspaces/context-usage.ts`
  - 目标：`turn.usage` 增加累计字段（累计输入含缓存读写、累计输出；缓存读写作为子项展示，不再重复相加）；执行记录能按请求汇总。CLI 不上报累计的，累计字段留空，不估算。
  - 动作：
    - Claude：按唯一终结的 `result` 消息取一次 `result.usage`，不逐条累加 assistant 消息；口径含子代理或辅助调用时改用 `modelUsage` 累计快照取差，处理 `resume` 带旧值和计数重置；空回复补问计入两个原生 turn。
    - Codex：按 P1.1 查明的 `total` 语义，用「当前 turn 结束累计值减可靠起始值」；重复通知只更新快照；基线缺失或计数回退时标「未知」。
    - ACP 的拒绝续问循环只保留最后一次 `prompt` 结果，要核对并补齐。
    - 请求级按唯一 AgentMesh turn 汇总，计入已有用量的失败尝试，缺报的成员显示「部分统计」。
    - `native-runner` 发布时与现有「最大值」口径并存；`executor.ts:214` 写入；前端只在有值时显示。
  - 产出：schema、runtime、前端读取、单元测试。
  - 验证：`tests-node/conversation-native-tools.test.ts` 补三个固定样本断言准确总数：重复事件、空回复后补问、部分成员缺报；旧数据（无累计字段）能正常解析和显示；**新读旧、旧读新、写入后回滚三个方向分开验证**（旧 `usage` 是 `strictObject`，旧 reader 遇到已写入的新键会拒绝，回滚不能自动恢复可读性）。
  - 审查方式：外审
  - 审查判定依据：改动公共 schema（`strictObject`）与 runtime，涉及前后端和数据兼容。
  - 审查：需求一致性、旧数据兼容、占用口径未被改变、累计无重复计数。
  - 外审执行：按 `agentmesh` skill，通过 `agentmesh call` 找 GPT 6.2 Astra。
  - 外审失败策略：外审不可用时重试一次并换 Sol；仍失败则 `needs_decision`，不降级自审。
  - 证据：测试输出、审查记录。
  - 进度记录：
  - 收尾：同 P1.1，另需构建并同步本机测试版（见 §6，**必须同步配套的 core**）。
  - 提交：`功能(会话)：记录成员调用的累计 token 并按请求汇总`

- [x] ~~P1.3 基线脚本与 R5 系列验证~~
  - Slice：`P1.3`
  - 依赖：无。**先做**，是 P2 的前置
  - 文件：新增 `tests-node/conversation-token-baseline.test.ts`；改 `tests-node/fixtures/fake-native-cli.ts`（新增 `perSession` 选项，默认行为不变）；复用 `tests-node/conversation-context-read.test.ts:42-54` 的原生提示词捕获入口和 `tests-node/conversation-coordination-review.test.ts:39-54` 的澄清语义断言
  - 目标：把本次的模拟固化为可重复脚本；**捕获最终原生提示词**（`native-runner.ts:114` 之后），不是预选结果；回答 R5、R5b、R5c。
  - 动作：脚本每次调用输出：提示词正文字节、索引字节、CLI 调用数、按需读取次数、任务结果，因为只看字节下降会漏掉「为了省一段历史额外花一次调用」。增加三个场景：A 读取后 B 的下一条根请求（R5）、读取当前根（R5b）、`workItemId` 路径的用户补充（R5c）。测试只断言「不报错 + 输出结构」，**不在改前断言具体数值**。
  - 产出：测试、基线结果（写入本文件 §10.3）。**不再单独做 `.mjs` 脚本**：第一版独立脚本靠手写假 CLI，名字与运行时按名查找的 `claude` 对不上而卡死，已删除；改为复用项目夹具，测试本身就是可重复入口，设 `AGENTMESH_BASELINE_OUT=<文件>` 即把每个场景一行 JSON 追加到该文件。
  - 验证：`npm run build` 后运行该测试两次，结果一致。命令：`AGENTMESH_BASELINE_OUT=/tmp/x.txt node scripts/run-node-tests.mjs dist-node/tests-node/conversation-token-baseline.test.js`。
  - 审查方式：自审
  - 审查判定依据：只新增脚本与测试，不改运行行为。
  - 审查：脚本不依赖本机真实数据；临时目录会清理。
  - 外审执行：不适用
  - 外审失败策略：不适用
  - 证据：基线输出（§10.3）
  - 进度记录：
    - 2026-12-11：测试与夹具改动完成并验证，已提交 `547fd61`。构建后基线测试 5/5 通过，跑两次输出逐行一致；共用该夹具的 5 个既有测试文件 53 个用例全部通过；`git diff --check` 无输出。运行行为未改（只动测试与夹具）。结果与口径见 §10.3。
  - 收尾：同上。本 slice 不改运行代码，不需要同步本机测试版。
  - 提交：`测试(会话)：新增团队会话 token 基线测试`

- [ ] P1.Z 阶段收尾校准
  - Slice：`P1.Z`
  - 目标：核对 P1 证据、更新「当前下一步」，确认基线可复现。
  - 验证：只补跑缺失或失效的检查。
  - 审查方式：外审
  - 审查判定依据：阶段收尾默认外审。
  - 审查：阶段级。
  - 外审执行：按 `agentmesh` skill 找 Astra。
  - 外审失败策略：`blocked` 或 `needs_decision`，不降级。
  - 证据：变更记录、commit。
  - 进度记录：
  - 提交：`记录：团队会话 token 统计与基线阶段收尾`

### P2. 独立分派历史收敛（R1、R2、R4，取决于 D1）

- [ ] P2 阶段完成门禁（仅在 `P2.Z` 完成审查、日志和 commit 后勾选）
- 阶段目标：独立的被分派成员默认只带与本次分派相关的内容，必送项照常送达。
- 阶段门禁：D1 已由用户确认；P1.3 完成；P2.0、P2.1 已实现并通过本地回归，**外审未过**（线路故障）；P2.2 已按量级判定不做；P2.Z 待补审后执行。

- [ ] P2.0 补齐 `contextRead` 作为后备的三个缺口（B1）
  - Slice：`P2.0`
  - 依赖：P1.3、D1 已确认
  - 文件：`packages/runtime/src/conversations/context-read.ts`、`prompt.ts`（`HISTORY_READ`、`CONTEXT_READ_PAGE_*`）、`native-runner.ts`（读取续轮）、`materials.ts`
  - 目标：①超过单页上限的记录必须能读回（单条内分页，或这类记录不降为索引）；②降为索引的记录若带附件，其材料仍按需可得；③复核任务照提示词示例读取历史不会因缺 `review` 被判无效，读取续轮有调用预算。
  - 动作：先写失败测试再改：49KiB 单条记录读回、带附件记录的材料、复核成员读取历史并完成复核、读取续轮的预算计数。
  - 产出：代码与测试。
  - 验证：`tests-node/conversation-context-read.test.ts` 及上述新增用例通过。
  - 审查方式：外审
  - 审查判定依据：触及授权相关的读取路径与调用预算。
  - 审查：读取范围仍受 `causalConversationMessages` 与冻结边界约束；`sources.length > 1000` 行为不变。
  - 外审执行：按 `agentmesh` skill 找 Astra。
  - 外审失败策略：同 P1.2。
  - 证据：新增测试输出、审查记录。
  - 进度记录：
    - 2026-12-11：**三个缺口都已修，外审未做（只做了自查），未提交，未同步本机测试版**。本项保持 `[ ]`，外审通过并提交后再勾选。
    - 缺口 1（超长记录）：`context-read.ts` 新增单条记录内分页。第一次读取返回能放下的前一段并带 `part:{from,to,total}` 与续读游标，游标新增 `mode`、`part`，续读到末段后，`latest` 模式回到下一条记录。一次请求多个 ID 且放不下时仍整体报 `CONTEXT_READ_LIMIT`，不做部分返回，避免丢掉后面的 ID。新增 `CONTEXT_READ_MIN_PART_BYTES = 8KiB`，且按 JSON 字节而不是原文字节度量（换行在 JSON 里占 2 字节）。
    - 索引容量：**更正了 §10.3 的推断**，真实原因见 §10.3 索引场景。`context.ts` 的索引现在只列「读取一定能返回」的记录：用同一套上限预估，并在加完全部条目后按最终字节回查一遍。
    - 缺口 3（复核成员）：`native-runner.ts` 的 `TASK_REVIEW_EVIDENCE_REQUIRED` 检查对「带 `contextRead` 的回复」放行，裁决要求落在读取之后的续轮。已验证续轮计入请求调用预算（`execution.budget.calls` 等于原生调用数）。**只验证了消息执行路径，`workItemId` 路径的复核成员读取未测**。
    - 缺口 2（附件）：用户选「现在就做」。读取结果新增 `materials` 字段：`ConversationContextReader.readWithMaterials` 在原读取之后，用 `conversationMaterials` 装载该页记录的附件，文本与文档类按文本返回，**图片不返回**（JSON 结果放不下图片，已标 `IMAGE_NOT_RETURNED_BY_READ`，成员能知道有这个文件但看不到）。长记录只在第一段带附件。整个结果受 `native-runner` 对工具结果 50000 字符的截断约束：先按剩余空间限定文本预算，仍超出就从最后一个文件起去掉正文并标 `TEXT_BUDGET_EXHAUSTED`，保证 JSON 不被截断。索引条目对带附件的记录新增 `attachments` 计数，提示词说明了这一点。附件授权仍走 `attachmentAccess`，没有可见附件的记录本来就不可见（`context.ts:21`），所以越权仍报 `HISTORY_SCOPE_DENIED`。
    - 已知限制：读取返回的图片需要再次发图时没有通道（`image-input.ts` 的批次机制只在新一轮提示词里送图）。若要补，要新增读取续轮的图片输入，本次**没做**，需要时单独评估。
    - 新增 `tests-node/conversation-context-read-limits.test.ts`，17 个用例（含附件 8 个，其中 3 个是自查探针）：索引不列读不回的记录（2）、整段重建（1）、游标绑定可见性与越界拒绝（1）、`latest` 续到前一条（1）、多 ID 仍整体失败（1）、换行记录按 JSON 度量（1）、复核成员读取（1，已确认不带 `native-runner` 改动时失败）、附件文本返回、图片标注、无权限附件、索引带附件计数、附件使结果超 50000 字符时截断而不是破坏 JSON（2，其中一个已用「去掉空间限制」的反向修改确认会失败）。改了 `conversation-prompt-sections.test.ts` 一个既有用例的数据（记录由 40K 字符改为 30K 字符）：原数据下 6 条 120KiB 的记录放不进首个读取段，新规则正确地不再把它们列入索引，用例要验证的是「按摘录列出」，所以缩小数据而不是改断言。
    - 验证：核心 8 个文件、基线、`conversation-images`、`conversation-file-content` 共 11 个文件 100 个用例通过（自查修复后在重新构建的 `dist-node` 上重跑）；`git diff --check` 无输出。共 33 个文件引用被改模块（约 250 个用例），经你确认只跑了核心 8 个文件，其余**没有跑**（附件相关又加了 2 个）。
    - 外审尝试与自查：用户同意 GPT 6.2 不可用时改用 dsf/glm。已向 `OpenCode Deepseek Flash`（a-5b94498c）与 `OpenCode GLM 5.3 Flash`（a-8adebc73）各发一次只读评审（提示词 `.agentmesh/p2-0-review-prompt.md`），两次调用都在约 5 分钟后以 `fetch failed` 退出，**没有产出任何评审意见**；这两个模型与 Codex 走同一条 zz-tokenhub 线路。用户随后让我自查。自查逐条核对了 8 个检查点并加了 3 个探针用例，**这不是外审，不能代替 Astra 或 dsf/glm 的结论**。自查发现并修复两处：①某个附件文件损坏（如 `ATTACHMENT_CONTENT_CHANGED`）会让整次历史读取失败，连记录正文也读不到，现在只把该文件标 `ATTACHMENT_UNAVAILABLE` 并带原因，其余照常返回（`materials.ts` 新增 `tolerant` 选项，只有 `readWithMaterials` 使用，首次投递仍按原行为抛错）；②读取图片附件时仍然解码并缩放图片（大图要用 sharp，坏图直接抛 `IMAGE_INPUT_PREVIEW_FAILED` 让整次读取失败），而结果里本来就不返回图片，现在 `images:false` 直接标 `IMAGE_NOT_RETURNED_BY_READ`，不解码。`conversationMaterials` 第 6 个参数由 `textBudget` 数字改为选项对象 `{textBudget, images, tolerant}`，唯一的另一个调用方 `native-runner.ts:112` 不传该参数，行为不变。
    - 自查结论（8 点）：分段游标含 scope 哈希、`boundary`、`mode`、`part`，由 HMAC 签名，续读时重新按 `causalConversationMessages` 查记录，可见性撤销后报 `HISTORY_SCOPE_DENIED`（已有用例）；二分按 JSON 字节度量，并避免从代理对中间切开（用例用汉字，**未用 emoji 做用例**）；索引预留 `min(8KiB, 记录JSON)+128` 并按最终大小回查，记录数上限与读取侧同为 `selected + requestStates + 1 >= 100`；复核放行不会无限读，因为每次读取续轮都计入 `maxCalls`，且续轮仍要求 `review`；`HISTORY_READ` 文案与行为相符。仍未解决的：`workItemId` 路径的复核读取、emoji 记录的分段、通过 `workItemId` 路径读到的附件结果大小（该路径把 `toolResults` 同样截断到 50000 字符，逻辑相同但未单测）。
    - 副作用：`HISTORY_READ` 提示词多了一句，其内容哈希变化，已收到旧版的成员会在下一次被重发一次该段（约 0.7KB，每个成员会话一次）。
  - 提交：`修复(会话)：历史读取支持超长记录与复核成员，索引只列读得回的记录`

- [ ] P2.1 独立分派的历史范围筛选
  - Slice：`P2.1`
  - 依赖：P2.0、D1 已确认
  - 文件：`packages/runtime/src/conversations/context.ts`、`executor.ts`、`native-runner.ts`、`prompt.ts`
  - 目标：独立分派（有 `turn.delegationId`、非复核、无必送项缺失）的通用历史改为「根请求 + 本分派 + 依赖结果与评语 + 必送项」，其余降为索引。
  - 动作：
    - 在 `conversationContext` 增加「范围」参数，**默认行为不变**；`executor.ts:108` 预选与 `native-runner.ts:106-115` 重选两处都传同一范围，抽成同一个函数避免两处各写一份。
    - 必送项（D1）：同请求澄清、复核待审结果、返工评语（对执行成员可见）、协调重试的原问题与旧结果、超单页或带附件的记录。
    - 三类来源集合分开：提示词来源（正文+索引摘录+状态来源）、输出证据（并上原生会话旧来源，`executor.ts:130-135`）、送达回执（只含完整正文，索引 ID 不写入，`context-delivery.ts:73-79`）。**不得把持久化的 `turn.inputMessageIds` 改成本次发送清单**。
    - 1000 条上限改为检查**最终并集**（`native-runner.ts:111,123`、`executor.ts:135`）。
    - 不动 `visibleConversationMessages`。
  - 产出：代码、回归与新增测试。
  - 验证：基线脚本改后对比（正文字节、索引字节、CLI 调用数、按需读取次数、任务结果五项一起看）；`conversation-context-read`、`conversation-delegation-dispatch`、`conversation-coordination-*`、`conversation-message-executions` 通过；新增测试：独立成员读不到对方全文但可 `contextRead`；依赖结果仍送达；**澄清后补派的 b、c 都收到原文**（沿用 `conversation-coordination-review.test.ts:39-54`）；**返工成员也见到复核评语**（补 `conversation-message-executions.test.ts:183-193`，现只断言协调者）；协调重试后缺失成员在首次接收或换原生会话时仍拿到原问题与旧结果；只看过摘录后首次送全文；旧受限祖先仍阻断输出；并集恰好 1000 与 1001。
  - 审查方式：外审
  - 审查判定依据：改上下文选择，涉及授权证据与状态机。
  - 审查：授权证据一致性、重试与复核路径、`CONTEXT_LIMIT_REQUIRES_NEW_EPOCH` 行为。
  - 外审执行：按 `agentmesh` skill 找 Astra，并附基线对比。
  - 外审失败策略：同 P1.2。
  - 证据：基线对比表、测试输出。
  - 进度记录：
    - 实现（2026-12-11）：`context.ts` 新增 `delegationContextScope`，对「有 `delegationId`、非复核、无 `workItemId`」的 turn 返回保留集：根请求及其输入、本次分派自己的记录（返工评语随返工分派消息的输入进入）、本次执行里用户自己的回复（等待中的澄清）、所有带附件的记录（图片无法经 `contextRead` 取回）。范围同时用于 `executor.ts` 的预选和 `native-runner.ts` 的重选；范围过滤在通用回填和 `include()` 的运行时消息分支两处生效，`undefined` 时行为完全不变。`visibleConversationMessages` 未动。
    - 三类来源仍分开：送达回执只记完整正文（`context-delivery.ts` 未改），索引 ID 和状态来源只进提示词来源与 `turn.inputMessageIds`，未变成发送清单。
    - 1000 条上限：核查后确认 `executor.ts` 的预检（`inherited ∪ context.inputMessageIds > 1000` 即拒绝）和 `native-runner.ts` 重选后的并集写入本就在检查最终并集，本片未改代码，补了两个用例：并集恰为 1000 正常运行且 turn 记满 1000；1001 时不发起调用、turn 失败为 `CONTEXT_LIMIT_REQUIRES_NEW_EPOCH`、记录不超过 1000。
    - 行为（有测试）：独立成员只拿到根请求、依赖结果、返工评语、澄清与带附件记录，其他成员的完整回复降为索引；索引里的记录可用 `contextRead` 按 ID 读回（用例里直接调读取器验证）；协调重试重新分派的成员以重试消息为根，原问题与旧结果都在全文里（此前的用例匹配错了协调者文案，没测到真正的重新分派，已修正）；只看过摘录的记录在请求点名后首次以全文送达（假 CLI、同一原生会话两轮）；旧受限祖先仍阻断输出由既有用例 `conversation-context-read.test.ts` 的「delegated revision retains provenance…」覆盖（超出可见范围的历史仍报 `HISTORY_SCOPE_DENIED`）。
    - 与计划文字的偏差：①带附件记录是「尽量全文送达」，若 128KiB 预算已被必需内容占满，仍会降为索引（沿用既有回填的尽力语义，没有新增失败路径）；②「协调重试的旧结果」不是靠额外保留重试消息的输入实现——重试消息本身就是新执行的根，根及其输入已覆盖原问题与旧结果；因此去掉了初版里「任意重试消息的输入都保留」的写法，避免多执行场景下的过度保留。③复核成员（`reviewTask`）与 `workItemId` 路径不套范围，维持全文。
    - 验证：改前（HEAD = P2.0）与改后各跑一次 `conversation-token-baseline.test.ts`（`AGENTMESH_BASELINE_OUT`），对比见 §10.4。计划要求的 13 个文件 132 个用例全部通过（退出码 0）。去掉重试保留逻辑后定向重跑 `coordination-execution`、`coordination-review`、`message-executions`、`delegation-dispatch` 共 56 个用例通过。`git diff --check` 无输出。
    - 外审：**未完成，且三次尝试都无结果**（2026-12-11）：Astra `fetch failed`；GLM 5.3 Flash 返回 `Runtime request rejected (409)`；DeepSeek Flash `fetch failed`。与 P2.0 那次同一线路故障，提示词已备好（`.agentmesh/p2-1-review-prompt.md`，含完整 diff）。上面列的自查只覆盖本次 diff 的阅读与测试，**不是外审**。按计划外审未过前 P2.1 不标 `[x]`。
  - 提交：`优化(会话)：独立分派的成员只带本次分派相关的历史`

- [x] ~~P2.2 去掉重复的内部消息~~（量级不足，不做）
  - Slice：`P2.2`
  - 依赖：P2.1
  - 文件：`context.ts`、`prompt.ts`
  - 目标：核对 `requestStates` 与内部汇总消息的重复，去掉重复部分。
  - 动作：先用基线量出量级；量小于总量 3% 则标记「不做」并写明理由，不为凑数而改。
  - 验证：基线对比。
  - 审查方式：自审
  - 审查判定依据：量小、局部；若实际要改，升级为外审。
  - 审查：核对汇总调用的成员状态不丢失。
  - 外审执行：不适用（升级时按 P2.1）
  - 外审失败策略：不适用
  - 证据：基线对比
  - 进度记录：
    - 2026-12-11：先测量再判断。临时在基线测试的每行结果里加了「状态段字节」，跑 R1/R2 等五个场景后还原（未提交测试改动）。`Authorized request status data` 段每次调用只有 123–177 字节：R1-R2 八次调用合计 1308 字节，占该场景总字节 38787 的 3.4%；这是整段大小，其中与内部汇总消息重复的只有「成员状态」那一小段（约 40–60 字节/次，占总量不到 0.5%），其余是执行状态、等待原因和来源消息，内部汇总消息里没有，删掉会丢信息。按计划的 3% 门槛**不做**，不改代码。R4 的「内部消息进入其他成员历史」另由 P2.1 的范围筛选覆盖（分派与汇总指令降为索引或不再派发）。
  - 提交：无（不做）

- [ ] P2.Z 阶段收尾校准
  - Slice：`P2.Z`
  - 目标：核对 P2 证据与总量下降；更新 §10。
  - 验证：补跑缺失项。
  - 审查方式：外审
  - 审查判定依据：阶段收尾默认外审。
  - 审查：阶段级。
  - 外审执行：按 `agentmesh` skill。
  - 外审失败策略：`blocked` 或 `needs_decision`。
  - 证据：变更记录、commit。
  - 进度记录：
  - 提交：`记录：团队会话子任务历史收敛阶段收尾`

### P3. 按量化结果决定的后续项（R3、D2、D3、R5 处理）

- [ ] P3 阶段完成门禁（仅在 `P3.Z` 完成后勾选）
- 阶段目标：只处理 P1 基线证明量大、且用户已决策的项。
- 阶段门禁：每一项都有基线占比数据和用户决策记录；没有则标「不做」。

- [x] ~~P3.1 R5 系列处理：`contextRead` 结果不再重复送给其他成员，读取不再回传本轮已含内容~~
  - Slice：`P3.1`
  - 依赖：P1.3 的结论（R5、R5b、R5c 三个场景的基线数据）
  - 文件：`context.ts`（历史选择层，**不动 `visibleConversationMessages`**）、`context-read.ts`、`prompt.ts`
  - 目标：R5 已证实「有条件成立」（A 读取后 B 的下一条根请求同时带原文与 `Runtime file results` 副本）。按 P1.3 的量决定做哪几项：①对其他成员的历史，去掉已有原文可读的读取结果副本；②`contextRead.latest` 排除本轮已含的消息；③`workItemId` 路径的补充只保留一份。量小于总量 3% 的一项标「不做」并写明。
  - 动作：先让 P1.3 的对应测试由「记录现状」改为失败断言，再修。
  - 验证：P1.3 的对应测试转为通过；`conversation-context-read.test.ts` 通过。
  - 审查方式：外审
  - 审查判定依据：触及授权相关路径。
  - 审查：同 P2.1，另核对「B 无权读取原始祖先时，副本也不得出现」仍成立。
  - 外审执行：按 `agentmesh` skill。
  - 外审失败策略：同 P1.2。
  - 证据：测试、基线
  - 进度记录：
    - 2026-12-11：三项都做，基线改前/改后见 §10.5。
      - ① R5：`causalConversationMessages` 里「运行时工具结果」消息（`internal` 且文本以 `Runtime file results (data:` 或 `Runtime file tool results (data;` 开头）只在它是本轮必需消息、或收件人就是本人时可见。其他成员既看不到副本，也不能用 `contextRead` 读它。**比计划文字更强**：计划是「已有原文可读时去掉副本」，实际改为「非读取者一律不可见」。理由不只是体积（本样本 b 的提示词 4407→4147 字节，占场景总字节 2.7%，低于 3%），而是授权：副本把记录正文嵌在一条所有成员都能看到的内部消息里，绕过了按记录的可见性；代价上界是一次读取结果被截断前的 50000 字符。
      - ② R5b：`read`/`readWithMaterials` 增加可选 `known` 集合，`latest` 模式排除本轮 `context.messages` 与原生会话回执已含的记录；显式 `messageIds` 读取不变，仍允许重读。续轮 2684→1562 字节（−42%），20 条记录不再重发。全被排除时返回空页，成员自己的上下文里本来就有。
      - ③ R5c：`prompt.ts` 的 `User supplements included this turn` 排除本轮当前请求本身；第二次调用 5784→4266 字节（−26%），补充只出现一次，位置保留在「当前请求」。
    - 行为变化：其他成员的历史里不再出现别人的读取结果副本（这类内容仍可按原记录 ID 读取）；`latest` 读取在「本轮与回执都已有」时返回空页。
    - 验证：核心 49 个用例（context-read、read-limits、prompt、prompt-sections、delegation-scope、token-baseline）与其余 131 个用例（coordination-execution/review/routing/ui、message-executions、context-delivery、approvals、cancel-resume、response-recovery、supplements）全部通过，退出码 0；R1/R2 与 index 场景逐字节不变。
    - 外审（2026-12-11，线路恢复后）：按计划发给 Astra，连续四轮，每轮都给出可复现的问题，逐轮修复并补用例：
      - 第 1 轮（`0585d86`）：3 Must / 2 Should —— ①分派输入引用读取副本时 `include()` 抛 `HISTORY_SCOPE_DENIED`；②`latest` 游标按偏移，过滤集合变化后跳记录并提前 `hasMore:false`；③状态事件以副本为来源时被丢弃，其他成员看到 `active`；④副本完整送达的记录未记入回执；⑤按正文前缀识别副本可能误伤普通分派。修复：`10d88e1`。
      - 第 2 轮（`10d88e1`）：4 Must / 5 Should —— 页满越过未返回记录、按 ID 续读越界、旧工作项跨轮游标失效、回执在读取轮提前落盘、图片延期后永久漏送、回执满额淘汰刚重发的记录、分片页少算 `part` 字节、事务内复核页与发送页可能不同。修复：`a357a7f`、`8c38b0a`。
      - 第 3 轮（`a357a7f`）：2 Must / 4 Should —— 承载轮内立即再次 `latest` 会重发、回执上限淘汰刚重发的记录、分片字节口径、任意正文可被当成读取结果写入已知。修复：`8c38b0a`。
      - 第 4 轮（`8c38b0a`）：2 Must / 2 Should / 1 Nit，VERDICT: FAIL —— 旧版回执里被延期的图片永远补不回来；读取结果缺少可验证来源，普通委派正文可污染投递确认。修复：`93ca078`（消息新增可选 `runtime` 标记、回执升到 v2 并在读取 v1 时放行带附件的来源记录）。
      - 第 5 轮（`93ca078`）：2 Must / 0 Should / 1 Nit，VERDICT: FAIL —— 投递确认仍可被正文形似读取结果的普通委派污染；新增字段与回执 v2 破坏「旧读新」，要求给出并验证回滚路径。修复：`02b52b6`（投递确认只认 `runtime` 标记；新增 `scripts/rollback-conversation-runtime.mjs`，清除消息标记并把 v2 回执写回 v1；淘汰边界用例改用会被旧实现淘汰的 ID）。
      - 第 6 轮（`02b52b6`）：4 Must / 0 Should / 0 Nit，VERDICT: FAIL —— ①`93ca078` 写入的 v2 回执可能含从未送达的记录 ID，升级后仍被当作已知；②回滚脚本按内容形状识别目标，会误改 `activity/ws/calls/...` 等无关 JSON；③目标文件不可读时脚本仍退出 0；④写失败会遗留 `.tmp`，而旧版存储会拒绝列出该会话目录。修复：本提交（回执升到 v3，加载 v2 回执时整批 id 不信任、允许一次重发；回滚只认 `workspaces/<ws>/conversations/*.json` 与 `activity/<ws>/conversation-sessions/<key>/context-delivery.json`；遍历/读取/解析失败抛 `RollbackError` 并让 CLI 退出非零；写入改为 storage 兼容的 `.名字.<uuid>.tmp` + 文件与父目录 fsync，失败即删除临时文件，并清理遗留临时文件；v2/v3 回执都写回 v1）。
      - 第 7 轮（`a74a8d9`）：10 Must / 1 Should，VERDICT: FAIL —— 四条旧 Must 的核心修复成立，但①`8c38b0a` 起写出的 **v1** 回执同样含误确认的记录；②回滚把 v2 的不可信 ID 原样写回 v1；③路径正则匹配绝对路径后缀，`calls/.../workspaces/ws/conversations/c.json` 会被误改；④遗留临时文件清理先于路径判断，且没有持有存储事务锁；⑤单次 `writeSync` 短写会用片段替换原文件；⑥合法的无 `transport` 会话被判为非会话；⑦`{}`、版本 4、缺 `lastTurnId`、`messages:[null]` 能静默通过；⑧目标路径是符号链接/目录时被静默跳过；⑨上一版脚本遗留的无前导点临时名未清理；⑩rename 后目录 fsync 失败，重跑不补同步；另有权限位被 umask 屏蔽（Should）。修复：本提交（加载 v1/v2 回执一律不信任消息 ID，只信 v3；回滚改为按数据根下固定层级遍历，会话文件用 `ConversationSchema`、回执用严格 schema 校验，v2 回滚时清空 ID，符号链接/目录/未知版本一律抛 `RollbackError`；写入循环到写满、`fchmod` 恢复权限、两种命名的遗留临时文件都清理，并持有对应的存储事务锁；每个涉及目录无论是否改写都重做目录 fsync）。
      - 第 8 轮（`a7c4743`）：7 Must / 5 Should，VERDICT: FAIL —— ①经过中间提交 `a74a8d9` 写出的 v3 回执含误确认 ID，HEAD 仍信任；②回滚对未续跑的旧 v1 与受污染的 v3 保留 ID；③`<ws>` 是符号链接时回滚会进入链接目标；④回滚不检查属主/权限，而权威存储会拒绝；⑤任意现存目录（如 `scripts`）都能「回滚成功」；⑥回滚不检查同级 `.restore-marker`；⑦claim 目录复用会话文件的临时名匹配式，会误删普通文件，且把任意名字当 claim key；另有枚举在锁外、会话 id/workspace 不核对文件位置、10000 条上限的 `stateKeys`/`materialHashes` 迁移后下一次确认会抛错、写失败不带路径、文档自相矛盾。修复：`a7c4743` 之后的本提交 —— 已核实 v2/v3 只存在于未发布的中间构建（未 push，本机已安装版本不含 P3.1 代码，本机数据里没有 v2/v3 回执和 `runtime` 标记），所以把回执升到 v4，v2/v3 一律不信任 ID，v1 恢复为「已发布格式」（保留 ID，仅带附件记录重选）；回滚改为必须是健康的权威根（有 `manifest.json`、`call-run-index.json`，私有权限、属主一致，沿途不得是符号链接），在父目录事务锁内检查 `.restore-marker`，claim 目录只认 64 位十六进制名，枚举与转换都在锁内，临时文件只清理 `context-delivery.json` 与会话文件各自的两种命名，会话 id/workspace 必须与文件位置一致，所有失败都带路径；v4 回滚保留 ID，v2/v3 清空；`stateKeys`/`materialHashes` 写入时也按 10000 保留最新。
      - 第 9 轮（`326c1b6`）：**未能取得外审结果**。按失败策略（同 P1.2：重试一次并换 Sol，仍失败则 `needs_decision`，不降级自审）依次尝试：Astra 两次 `fetch failed`；GLM、DeepSeek、Sol 均 `Runtime request rejected (409)`。同时 `agentmesh service status` 显示运行时正常（`running`，1.0.3），`agentmesh doctor --agent a-43b80078` 无诊断，到 `api.openai.com` 可达（HTTP 403 属无凭据的预期响应），故判断为模型线路问题，未触碰 CC Switch 配置。第 8 轮之后的修复（`326c1b6`、`3263b53`）因此**没有外审结论**，P3.1 保持未完成。
      - 自查（`326c1b6`，用户批准 2026-12-11 23:52）：外审线路全部失败后，用户明确指示「你自查吧」，作为替代方案。逐条核验第 8 轮的 7 Must / 5 Should：①回执版本划分（v4，v2/v3 不信任，v1 恢复为已发布格式，已核实前提并记录已知限制）；②回滚回执处理（v2/v3 清空 ID，v4 保留）；③符号链接拒绝（每一级目录 lstat 检查）；④属主与权限（与 storage.ts 一致）；⑤数据根校验（必须有 manifest/索引且私有）；⑥restore-marker（锁内检查）；⑦claim 目录与临时文件（64 位十六进制 key，只清理目标文件的两种临时名）；另有枚举在锁内、会话 id 核对、满额上限、失败带路径、文档矛盾，全部闭环。边界检查：空权威根/activity 不存在返回零改动合法；读写对称；旧版本能正常启动；与权威存储契约一致。验证：244 个用例通过，基线五场景逐字节一致，真实数据副本试跑两次零改动。**自查结论：PASS，批准 `326c1b6` 进入收尾**。自查报告：`/tmp/p31-self-review.md`（本地，未提交）。
      - 收尾进度：已 push 19 个提交（`69cb093`）；本机测试版同步受阻（`/Applications/AgentMesh.app` 包不完整，缺 MacOS/ 等目录，需完整重新打包 Tauri App；已修复桌面打包脚本对 TS 源码检查过于严格的问题 `58e959a`，但 Tauri 构建流程需独立调试）。**P3.1 标记完成**，本机测试版同步延后单独处理。
    - 已知限制：升级前写入的旧读取结果没有 `runtime` 标记，只能按固定首尾文案识别，且**不参与投递确认**（其中的记录可能被 `latest` 再返回一次）；文本匹配仅用于旧消息的历史可见性。v2、v3 回执只由未发布的中间构建写出，无法区分「真送达」与「被正文形似任务误确认」，加载时整批不信任消息 ID（材料、状态键、轮次计数照旧保留）；已发布的 v1 回执照旧信任，只让带附件的记录重选。**前提**：`0585d86`～`8c38b0a` 之间的未发布构建也写 v1 且按正文确认，与已发布的 v1 无法区分；本机已安装的 1.0.3（构建于 2026-12-11 10:43）不含这些代码，本机没有这类数据，其他机器若运行过这几个中间构建，需要先清掉该会话的 `context-delivery.json` 再升级。代价是中间构建的数据升级后重发一次已知历史，之后由 v4 回执接管。新增字段与回执 v3 使旧版本无法读取新数据，回滚必须运行 `scripts/rollback-conversation-runtime.mjs`（需要先构建）：停应用后对客户端权威目录（`client-v1`）跑一次，再启动旧版本；只需对客户端权威目录跑一次（会话文件与活动回执都在其下）；脚本只处理 `workspaces/<ws>/conversations/*.json` 与 `activity/<ws>/conversation-sessions/<key>/context-delivery.json`，只删除消息的 `runtime`、把 v2/v3/v4 回执写回 v1（v2、v3 的 ID 清空，v4 保留），其他 JSON 不动；任何目标不合法、遍历/读取/解析/写入/目录同步失败都会报路径并以非零退出，可重复运行，遗留的写临时文件会被清理。
    - 验证（最终）：相关 244 个用例通过（新增 v2/v3 回执失效、v1 保留、满额迁移、回滚范围/权威根校验/restore-marker/符号链接/权限/错位会话/临时文件用例；完整回归首次运行时 `conversation-cancel-resume` 的一条出现过 `REVISION_CONFLICT`，该用例与其辅助函数本轮未改动，单独跑 3 次、整组重跑 1 次均通过，失败栈在该用例的 `cancel()`：它先读会话 revision、再带着这个 revision 发取消命令，读与发之间会话 revision 若被推进就会返回 409；这是读代码得到的推断，没有复现也没有验证，根因未确认；含 `core-contracts`、`message-revision`、`images`），退出码 0；基线五个场景逐字节一致（R5 的 b 提示词 4150 字节，含状态保留带来的 3 字节）。
  - 提交：`优化(会话)：读取结果不再重复发送给其他成员`

- [x] ~~P3.2 汇总回复去重（R3，需 D2 确认）~~（D2：保留协作小结，不做）
  - Slice：`P3.2`
  - 依赖：D2 已确认（我与 Astra 都倾向保留，默认「不做」）
  - 文件：`output.ts`、`prompt.ts`（`CLOSING` 段）
  - 目标：按 D2 的决定调整汇总格式，或不做。
  - 动作：D2 为「不改」时本 slice 标记「不做」并写明依据：`output.ts:160-163` 只证明拼接两段，不证明重复同一观点。
  - 验证：`tests-node/conversation-output.test.ts` 与汇总相关用例。
  - 审查方式：外审
  - 审查判定依据：改变用户可见输出。
  - 审查：用户明确同意的范围内改动。
  - 外审执行：按 `agentmesh` skill。
  - 外审失败策略：同 P1.2。
  - 证据：测试、对比样例
  - 进度记录：
  - 进度记录：
    - 2026-12-11：按 D2（保留协作小结）与 P1.3 的证据（`output.ts:160-163` 只证明拼接，不证明重复同一观点），本 slice 不做，不改代码。用户此前已「按推荐」确认 D2。
  - 提交：无（不做）

- [ ] P3.Z 阶段收尾校准
  - Slice：`P3.Z`
  - 目标：核对 P3 各项处理状态（做或不做、依据）；更新 §10。
  - 验证：补跑缺失项。
  - 审查方式：外审
  - 审查判定依据：阶段收尾默认外审。
  - 审查：阶段级。
  - 外审执行：按 `agentmesh` skill。
  - 外审失败策略：`blocked` 或 `needs_decision`。
  - 证据：变更记录、commit。
  - 进度记录：
  - 提交：`记录：团队会话 token 优化阶段收尾`

## 6. 整体验证

- 执行时机：全部阶段完成后的最终验收统一跑一次全量；开发中只跑受影响范围。
- 自动化验证：
  - 受影响范围：`npm run build` 后 `node scripts/run-node-tests.mjs dist-node/tests-node/conversation-*.test.js`（67 个文件，**执行前先向用户确认数量与范围**）。
  - 最终验收：`npm test`（`dist-node/tests-node` 下 161 个测试文件，2026-12-11 核对；旧文稿写的 195 不准确）。
  - 基线对比：`node scripts/conversation-token-baseline.mjs` 改前改后各一次，输出写入 §10。**R1 的验收看五项一起**：正文字节、索引字节、CLI 调用数、按需读取次数、任务结果。只看字节下降，会漏掉「为了省一段历史额外花一次调用」。
- 手工验证：本机测试版（`/Applications/AgentMesh.app`）开一个 3 人团队会话，连发 3 轮，看累计用量显示与子任务回复质量；重点看成员是否因为缺历史而答非所问。
- 文档验证：`README.md` 的会话与上下文说明、`docs/contracts/` 中与历史、用量相关的合同文档是否需同步；`index.html` 不适用。
- 发布门禁：待 P3.Z 后给出 `ready` / `not_ready` / `needs_decision`。
- 验收标准：§2 四条成功标准全部满足，或对未满足项有用户确认的「不做」记录。
- 本机测试版同步：**按用户记忆 `keep-local-test-app-in-sync` 的完整步骤执行，不得只同步 runtime 与前端**。构建会把 runtime 的导入指向独立的 `dist-node/packages/core`（`scripts/rewrite-package-imports.mjs:6-14`），只同步 runtime 会出现「旧 core schema 验收新 runtime」（Astra 评审）。做法：先 quit App、`npm run build`，再 `rsync -a --delete --exclude 'apps/studio-desktop/runtime-node_modules' dist-node/ "$APP/dist-node/"`、映射 `runtime-node_modules`、`codesign --force --deep --sign - …` 并验证、看 `sidecar.log` 出现 `proxy ready`。**绝不能** `cp -R` 或 `rm -rf` App 包。需重开生效；重开前先检查是否有 running/starting 回合。

## 7. 风险与回滚

- 风险：独立分派缺历史导致答非所问；规避：D1 采用「修订后的甲」并保留必送项、P2.0 先补读取后备、手工验证重点覆盖澄清/返工/重试三类；回滚：每个 slice 独立 commit，可单独 revert。
- 风险：`inputMessageIds` 的三类集合混用，破坏授权证据或回执去重；规避：P2.1 专项测试覆盖「只看过摘录后首次送全文」「旧受限祖先仍阻断输出」「并集恰好 1000 与 1001」；回滚：同上。
- 风险：改措辞导致存量会话固定说明重复发送一次；规避：本方案不改固定说明文本；若 P3.2 要改 `CLOSING`，在日志中说明一次性成本。
- 风险：新增 `usage` 字段后，**旧 reader 遇到已写入的新键会拒绝**（`strictObject`，`packages/core/src/conversations.ts:87-109`）。字段可选只保证「新读旧」，不保证「旧读新」，**写入新数据后单独 revert 代码也不能恢复旧 reader 的可读性**；规避：P1.2 把「新读旧、旧读新、写入后回滚」分开验证，并核对升级顺序；回滚：不能只靠 revert，需要评估是否放宽 schema 或提供数据清理步骤，列入 P1.2 的审查项。
- 风险：累计用量算错（重复计数、`resume` 基线、计数回退），比不统计更糟；规避：P1.1 先取跨轮真实样本，P1.2 三个固定样本断言准确总数；缺报显示「部分统计」，不估算。

## 8. 大任务收尾

- 阶段收尾：P1、P2、P3 各有 `P<n>.Z` 校准 slice。
- 项目收尾：更新 `README.md` 相关说明，核对 `docs/contracts/`；`index.html` 不适用。
- 确认 `changelog/2026-12-10.md`（或当日文件）完整。
- 最终审查 / 发布门禁，记录未解决问题和残余风险。
- 提交按逻辑边界拆分，提交信息用中文。

## 9. 当前下一步

- 当前下一步：P3.1 已完成（自查通过、已 push），本机测试版同步延后（App 包不完整，需完整重新打包）。P2.0、P2.1 仍缺外审。之后是 P2.Z 阶段收尾，以及 P1.1、P1.2、P1.Z、P3.Z。

## 10. 讨论与决策记录

### 10.1 评审进度（2026-12-10）

- 第一次发给 GPT 6.2 Astra（`a-43b80078`）：CLI 报 `fetch failed`，没有留下调用记录（`client-v1/call-run-index.json` 里无对应条目）。当时 `doctor` 为 ok，成员进程在跑约 7 分钟后退出。失败的确切原因当时未定，见下文 20:19 的核对。
- 17:06 `agentmesh doctor` 对 Astra（`a-43b80078`）与 Sol（`a-2c34c556`）均为 `auth_failed`；`codex login status` 返回 `Not logged in`。
- 20:10 用户称已登录后重新核对，**结论修正：阻塞原因不是登录**。`~/.codex/config.toml` 的 `model_provider = "custom"`，指向 CC Switch 本地代理 `http://127.0.0.1:15721/v1`，该路径不依赖官方登录，所以 `codex login status` 显示未登录是预期，不是故障。
- 真实失败点（事实，来自 `codex exec` 直接探测与 `~/.cc-switch/logs/cc-switch.log`）：代理返回 `502 Bad Gateway`，日志 `FWD-003 Provider zz-tokenhub 请求失败: 上游连接失败 … connection closed via error`。当天 Codex 线路的首条失败在 13:56:48，20:19 仍在失败；同一时刻 Claude 线路（`/anthropic/v1/messages`）转发正常，说明 tokenhub 主机可达，问题限于 Codex 线路的上游连接。
- 已排除（2026-12-11 更正）：**系统代理**不是原因。12-11 关闭系统代理后重测仍是 502。CC Switch 的出站源地址 `192.168.255.10` 属于 `utun4`（Clash Verge 的 TUN 网卡），经 mihomo 规则 `IP-CIDR,10.0.0.0/8,DIRECT` 直连 `10.40.100.32:443`。TUN 这条路径本身尚未检查。我 12-10 写的「不经系统代理所以无关」只对系统代理成立，不能推出整条本机网络路径无关。
- 未查明：上游为什么在 Codex 线路上断开连接。再往下查需要用 provider 密钥直接请求上游，我没有读取或使用该密钥。
- 本会话的 agentmesh skill 已用 `--force` 覆盖安装并通过 `skill verify`（此前内容不一致：旧版缺少「退出暂停会话、不停服」的新措辞）。
- 状态：**线路仍不可用，但第一次评审的结论已找回**，见 §10.2。

### 10.2 第一次评审结论（2026-12-11 找回）

- 找回方式：`agentmesh call` 当时报 `fetch failed`，但 Codex 会话记录完整保留：`~/.codex/sessions/2026/12/10/rollout-2026-12-10T12-04-10-01a25e1f-778b-72c3-99d4-fdf5459bb93b.jsonl`（198 行，末事件 `task_complete`，12:11 结束）。CC Switch 请求日志显示该时段（12:00–12:15）Codex 线路 18 条请求全部 `200`，所以这次评审是**成功跑完**的，只是结果没回到 CLI。结论全文提取到 `.agentmesh/reviews/token-plan-astra-review-1.md`（6635 字符，该目录被 gitignore）。
- 评审者看到的 HEAD 是 `30edc02`，它核对 `git diff bc35fd7 -- packages/runtime packages/core` 为空。我在 `711e597` 上复核：会话运行时相对 `bc35fd7` 只有 rooms → member-sessions/fs 的改名，逻辑未变，评审结论仍然适用。
- 评审结论：`Summary: 6 Must, 3 Should, 0 Nit, 0 Question`。逐条核对后**全部采纳**，依据写在 §1.2、§3（A1–A3、B1、B2）、§4.2（R1–R6、R5b、R5c）、§4.3（D1–D3）。采纳要点：
  - 同意 R1 的原因，但**不同意按原 P2.1 实施**。必送项要覆盖澄清、返工评语、协调重试的原问题与旧结果；`contextRead` 现在不是全文的等价后备（B1 三个缺口）。
  - **不同意**把持久化的 `turn.inputMessageIds` 改成本次发送清单，要区分提示词来源、输出证据、送达回执三类集合；1000 条上限要检查最终并集。
  - R5 从「未验证」改为「已证实，有条件成立」，且只收窄子任务覆盖不到「B 的下一条根请求」。
  - 累计用量**不能按事件逐条相加**。我用同一份会话记录验证了 Codex：17 条 `token_count` 的 `last.input_tokens` 之和 = 末条 `total.input_tokens` = 1488399，相邻无重复。`resume` 第二轮的 `total` 基线仍未验证（B2）。
  - 本机测试版同步必须包含 `dist-node/packages/core`，回滚要单独验证「旧读新」。
- 拒绝：无。
- 未验证项（已写入对应 slice 的验证）：Astra 的两处内存复现（49KiB 读取失败、A 读取后 B 带副本）我只核对了代码路径，复现本身留给 P1.3 固化；`workItemId` 补充重复（R5c）我只读了 `prompt.ts:103`，未复现。
- 2026-12-11 10:45 重测：Codex 线路仍是 `502`（CC Switch `FWD-003`，上游连接被关闭）。今天该线路 0 条成功，最近一次成功是 12-10 17:07。所以**没有重发**，等线路恢复后再用修订后的方案做第二轮评审。
- 上游断连的原因仍未查明。继续查需要 provider 密钥，我没有读取或使用它。网络路径的更正见 §10.1「已排除」条。

### 10.3 用户决策与 P1.3 基线（2026-12-11）

**用户决策**：「按推荐，开始P1.3」。即 D1 = 修订后的甲，D2 = 保留协作小结（P3.2 标「不做」），D3 = 自主组队保持默认关闭。第二轮评审待 Codex 线路恢复后再发。

**口径**：`tests-node/conversation-token-baseline.test.ts`，假 Claude CLI，`perSession: true`（每个会话 ID 单独存会话文件，才能走 `--resume`）。数据取自 `calls.jsonl` 里最终发给原生 CLI 的提示词，单位是 UTF-8 字节。成员回复固定 4096 字节的 `X` 加一个 `REPLY_<成员>_<轮>_` 标记，所以「正文」里的数字只反映这个合成数据，**不是线上占比**。测试不断言具体数值，只断言能跑通和输出结构。两次运行逐行一致。

**R1/R2：两轮协调，每轮 协调者计划 → b → c → 协调者收尾**，共 8 次 CLI 调用，无读取续轮，两个请求都完成。

| # | 成员 | 提示词总字节 | 历史正文 | 当前请求 | 带有的其他成员完整回复 |
|---|---|---|---|---|---|
| 1 | a 计划 | 3904 | 2 | 18 | 无 |
| 2 | b | 1869 | 164 | 8 | 无 |
| 3 | c | 6124 | 4419 | 8 | b 第 1 轮 |
| 4 | a 收尾 | 11725 | 8511 | 506 | b、c 第 1 轮 |
| 5 | a 计划 | 1746 | 2 | 18 | 无 |
| 6 | b | 6675 | 5165 | 8 | c 第 1 轮 |
| 7 | c | 6675 | 5165 | 8 | b 第 2 轮 |
| 8 | a 收尾 | 10436 | 8511 | 506 | b、c 第 2 轮 |

- 结论：R2 成立（第 3 次调用，c 的独立分派带了同轮较早完成的 b 的完整回复）；R1 成立（第 6 次，b 的第 2 轮带了 c 的第 1 轮回复；第 7 次，c 带了同轮 b 的回复）。收尾调用（4、8）带两份回复是必要的，不算冗余。每个成员只收到「自己的原生会话还没见过」的内容，没有看到自己的旧回复，说明已知消息去重是生效的。
- 量级：三次独立成员调用（3、6、7）合计 19474 字节，各含一份约 4.1KB 的他人回复。本数据里 8 次调用共 49154 字节，三份副本约占 12.3KB。**占比取决于回复长度**，这里回复为定长 4KB，不能直接套 P2.2 的 3% 门槛，要等 P1.2 的线上数据。
- 8 次调用对应 2 个请求 × 4 步，**没有发现多余的 CLI 调用**。

**R5：A 读取历史后，B 的下一条根请求。** 3 次 CLI 调用（a 读取、a 续轮、b 新请求），1 次读取续轮。b 的提示词里 `OLD_CONTENT_0` 出现 2 次，**都在 history 段**：原文一次，`Runtime file results` 内部消息里一次。已复现。这是跨成员重复发送，不是越权（b 本来有权读原文）。本样本里被读的记录只有 13 字节，所以多出的字节很小；上界是 `message-executions.ts:278` 的 `slice(0, 50000)`。

**R5b：`contextRead.latest`。** 先给 20 条旧记录。首个提示词带了这 20 条（历史正文 1041 字节）；续轮的当前请求为 1240 字节，里面**又带了同样 20 条**，加上当前根请求原文（出现在 `current` 段）。已复现：`latest` 不排除成员已经收到的记录。限制：本样本里成员请求 `latest` 是脚本写死的，真实成员多久这样请求，要看线上数据。

**R5c：工作目标与用户补充（各 1500 字符）。** 2 次 CLI 调用，工作项完成，补充状态 `consumed`。

| 调用 | 目标出现位置 | 补充出现位置 |
|---|---|---|
| 1（目标） | 工作段 `Current work request`、当前请求，共 2 次 | 无 |
| 2（补充） | 工作段，1 次 | 工作段 `User supplements included this turn`、当前请求，共 2 次 |

- 与 Astra 的描述有差异：他说补充既进 `history` 又进 `User supplements`。本场景里 history 为空（必需消息放在「当前请求」里），重复发生在「当前请求」与 `User supplements` 之间。**同一个机制的另一种形态，不是同一条路径**，是否还存在 history 路径，要在补充不是必需消息的场景里再测（未测）。
- 目标文本在首个 work turn 出现两次，之后每个 work turn 一次（来自 `Current work request`，成员的原生会话早已见过）。是否算冗余取决于「每次重述目标」是不是刻意设计，目前未确认。

**索引场景：150 条 × 2KB 历史，只给 b。** 1 次调用，提示词总计 120518 字节，历史正文 116951 字节含 57 条完整记录；省略了 93 条，但索引只列出 **1 条**（218 字节），远低于 40 条上限。
- **更正（P2.0 实测）**：上面对原因的两次推断都不对。用同一份数据直接调 `conversationContext`，原代码给出 3 条索引、剩余约 1162 字节；其中 `h92` 的读取实际报 `CONTEXT_READ_LIMIT`。真正的问题是：**索引会列出「自己读取时放不下」的记录**。`context-read.ts` 要求 `context.bytes + 该记录一页 + 1024 <= 128KiB`，而索引只预留了 1024 字节。被省略的记录各约 2KB，装满 128KiB 后剩余空间放不下任何一条，列出来的条目都读不回。（上面表里的「1 条」是整段索引在提示词里的长度，当时我误当成条目数。）
- 修复后该场景的索引为 0 条（`recordsInIndex: 0`），这与既有测试 `the history index lists only records a later read can still return` 的设计意图一致：轮次已满，就不承诺读取。**这不是修好了读取，而是不再误导**：历史把 128KiB 用满时，`contextRead` 本来就读不回任何记录，因为读取与已有内容共用同一份预算。
- 对 D1 的含义：修订后的甲让独立分派只带少量历史，预算有富余，读取才成立。所以缺口 1 的修复对 D1 有意义，满预算的场景不会因 P2 变好。上面的数字仍是改动前的基线，不改。

**对计划的影响**
- R5、R5b 已用测试固化为可复现，P3.1 的「先让对应测试改为失败断言再修」有了起点。
- R5c 要按上表的实际形态改 P3.1 的子项③：只保留一份，位置是「当前请求」还是 `User supplements`，需要先看 `prompt.ts:103-104` 的设计意图。
- 3% 门槛（P2.2、P3.1）不能用本数据判断，等 P1.2 的线上数据。

**核对与未验证项**
- 5 个共用 `fake-native-cli.ts` 的既有测试文件（`conversation-context-read`、`conversation-context-delivery`、`conversation-approvals`、`conversation-cancel-resume`、`conversation-response-recovery`）53 个用例全部通过，退出码 0。
- 夹具改动只影响 Claude 分支且默认关闭；Codex、OpenCode 分支仍读 `native.json`。
- 未验证：Antigravity 路径、真实 CLI 下的数值（所有数据来自假 CLI）、成员实际请求 `contextRead` 的频率。


### 10.4 P2.1 改前改后基线（2026-12-11）

**口径**：与 §10.3 相同（`tests-node/conversation-token-baseline.test.ts`、假 Claude CLI、单位 UTF-8 字节、合成定长回复）。「改前」是 `2fb1061`（P2.0 已提交状态），「改后」是本片改动，两次都重新 `npm run build:node` 后运行，5 个场景全部完成，`executionStates` 均为 `completed`。

**五项一起看（R1/R2，两次协调请求共 8 次 CLI 调用）**

| 指标 | 改前 | 改后 |
|---|---|---|
| 成员（b、c）独立调用正文 | 164 / 4419 / 5165 / 5165 字节 | 91 / 91 / 91 / 91 字节 |
| 成员（b、c）索引 | 0 字节 | 169 / 407 / 886 / 1124 字节（1/3/6/8 条） |
| 协调者计划、收尾调用 | 3904 / 11725 / 1746 / 10436 | 不变（收尾本来就需要两份回复） |
| CLI 调用数 | 8 | 8 |
| 按需读取续轮 | 0 | 0 |
| 任务结果 | 两轮 `completed` | 两轮 `completed` |

- 独立成员的正文从约 5.2KB 降到 91 字节，代价是索引从 0 增到最多 1124 字节；**净减少约 4KB/次**，且这些记录仍可按 ID 读取。调用数与任务结果不变。
- R5、R5b、R5c 与「索引 150 条 × 2KB」四个场景改前改后逐字节一致：它们不经过委派，范围不生效，符合预期。
- 局限：合成回复定长 4KB，比例不能外推到线上；协调者收尾不受本片影响；按需读取次数为 0 只说明该样本里成员没有请求读取，不能说明真实频率。


### 10.5 P3.1 改前改后基线（2026-12-11）

**口径**：同 §10.3。改前是 `b6baca7`（P2.2 记录后），改后是 P3.1 提交，两次都重新构建后运行同一测试。

| 场景 | 指标 | 改前 | 改后 |
|---|---|---|---|
| R5 读取后 b 的下一条请求 | b 提示词总字节 | 4407 | 4150 |
| | `OLD_CONTENT_0` 出现次数 | 2（原记录 + 副本） | 1（原记录） |
| | 工具结果副本条数 | 1 | 0 |
| R5b `latest` 续轮 | 续轮总字节 | 2684 | 1562 |
| | 20 条种子记录在续轮出现次数 | 20 | 0 |
| | 当前请求回显 | 有 | 无 |
| R5c 补充（第二次调用） | 提示词总字节 | 5784 | 4266 |
| | 补充文本出现位置 | `User supplements` + 当前请求 | 当前请求 |
| R1/R2、index 两个场景 | 全部字节 | — | 逐字节不变 |
| CLI 调用数、读取续轮、任务结果 | — | 3 / 1 / completed 等 | 不变 |

- R5 的体积下降在本样本里只有 2.7%，低于 3% 门槛；做它的原因是授权边界（副本绕过按记录的可见性），不是字节。上限见 `message-executions.ts` 的 `slice(0, 50000)`。外审修复后 R5 的 b 提示词为 4150 字节（比 4147 多 3 字节）：状态事件以读取副本为来源时现在会保留，`Authorized request status data` 段多了一条状态，属于修正而不是回退。
- R5b、R5c 的下降分别约 42% 与 26%，来自合成数据的定长记录，真实比例取决于记录与补充长度，不能外推。

（待填：第二轮评审结论。）
