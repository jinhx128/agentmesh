# 团队会话降低重复 token 消耗 技术计划

## 1. 背景

- 当前现状（已核实，基于 HEAD `bc35fd7`，工作区干净，`dist-node` 与源码一致）：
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

- 上一轮写「历史读取结果最长 50000 字符，会再发给每个成员」是**推断，未实测**。核对代码后：`contextRead` 的结果走 `toolResults`，作为内部消息发回**发起读取的同一个成员**（`message-executions.ts:278`，`enqueue(..., turn.participantId, ...)`）。它只发给读取者本人，是否会进入其他成员的历史，取决于它能否通过可见性过滤，**未验证**。方案里把它列为「需要先验证」，不当作已确认的冗余。
- 上一轮写「Claude 记录的 inputTokens 是单次调用最大值，所以显示偏低」是事实（`native-runner.ts:210`），但这是**界面展示**用的「上下文占用」口径，本来就是要显示当前上下文大小，不是计费口径。要回答「花了多少 token」，需要另一个**累计口径**，现在没有。这是缺口，不是 bug。

## 2. 目的

- 要达成：去掉团队会话里确实重复、无用的 token 消耗，且不改变成员能力、权限边界和协调结果的正确性。
- 成功标准：
  1. 有一个可复现的**基线**：同一份模拟脚本，在改动前后输出每次调用的提示词字节数，改动后总量下降，且下降来源可解释。
  2. 子任务（被协调者分派的成员）的历史里，不再出现与本次分派无关的其他成员上一轮全文，除非它是该分派的显式输入。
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
  - `inputMessageIds` 同时是授权证据和上下文来源（`executor.ts:132-135`，超过 1000 条会 `CONTEXT_LIMIT_REQUIRES_NEW_EPOCH`）。筛选后记录的来源必须与实际发送内容一致，不能多记也不能少记。
  - `conversation-invocations/<turnId>.json` 是证据文件，读取方（`executor.ts:199`、`request-close.ts:16`）只校验固定字段；新增字段不影响，但不能改已有字段含义。
  - 提示词里每一句固定说明已经按内容哈希去重，改措辞会让所有存量会话的成员重新收一次该段（一次性成本，可接受，但要在日志里写明）。
- 假设（待验证）：
  - A1：子任务只需「本次分派 + 根请求 + 依赖结果」即可完成，不需要其他成员上一轮全文。依据是代码注释 `message-executions.ts:187-188` 已经按这个意图设计，但 `conversationContext` 之后又补入了通用历史。**需要看 Astra 和用户是否同意这个语义。**
  - A2：Codex 的 `tokenUsage/updated` 事件含整轮累计字段（`total`）。**未验证**，当前代码只取了 `last`（`worker.ts:126-127`）。P1.1 先查真实事件再定。
- 阻塞问题：
  - B1：子任务「不带通用历史」会不会损害用户依赖的场景（例如用户在第 3 轮说「按刚才 b 说的做」，而被派的是 c）？需要定规则：显式引用优先，还是一律只给分派输入。

## 4. 怎么做

### 4.1 总体方案

先量后改：先补「累计用量」统计和一个可复现的基线脚本（P1），再按基线证据逐项收敛冗余（P2、P3），最后验证（P4）。每一项都能单独回滚。

### 4.2 冗余点清单与处理（只列已用代码或模拟证实的）

| 编号 | 冗余点 | 证据 | 处理 | 风险 |
|---|---|---|---|---|
| R1 | 子任务收到其他成员上一轮全文（第 2 轮 b 收到 c 回复 5.3KB，c 收到 b 回复 5.3KB） | 模拟表 §1.1；`context.ts:100-102` 在 `required` 之外把所有可见且未知的消息补入 | 子任务（`turn.delegationId` 存在）只带：根请求、本分派请求、依赖的结果、显式 `inputMessageIds`；其余历史降级为 `omittedIndex`（80 字摘要 + ID），成员需要时用 `contextRead` 读 | 中：改变子任务可见历史，见 B1 |
| R2 | 同一轮里先完成的成员回复，被后启动的并行成员收到（第 1 轮 c 收到 b 的 5.3KB） | 模拟表 §1.1；同时会削弱成员独立判断 | 并入 R1：无依赖关系的子任务互不可见 | 低，随 R1 |
| R3 | 汇总回复里「协作小结」与「详细结论」重复引用成员观点，下一轮每个成员又各收一份 | `output.ts:161`；模拟中汇总回复进入下一轮所有成员的历史 | **不改生成逻辑**（需要用户定，见 §4.3 D2）；先在 P1 的统计里量出占比，再决定 | 高：影响用户可见输出 |
| R4 | 内部运行时消息（分派指令、汇总指令内含成员状态 JSON）进入其他成员历史 | 模拟表中「内部」条目，单条 0 到 0.5KB | 随 R1：子任务不带无关内部消息；协调者汇总需要的状态已由 `requestStates` 提供，核对后可去掉重复 | 低，量小 |
| R5 | `contextRead` 结果与 `Runtime file results`（最长 50000 字符）是否进入其他成员的历史 | `message-executions.ts:258,278`；**未验证** | P1.3 先写测试量化：触发一次读取，看其他成员下一轮的提示词是否含该内容。有则按 R1 同一机制过滤 | 待定 |
| R6 | 统计口径缺失：没有「一轮累计」和「一条请求累计」 | `native-runner.ts:210` 只保留最大值，用于上下文占用显示 | P1.2 新增累计字段与请求级汇总，不改现有占用口径 | 低 |

### 4.3 需要用户决策的点

- D1（关联 B1）：子任务的历史范围。
  - 方案甲（推荐）：子任务只带根请求、分派请求、依赖结果和显式输入；其余走索引 + `contextRead`。省得最多，语义最清晰。
  - 方案乙：保留通用历史，但把「其他成员的上一轮回复」降级成摘要。省得少一些，行为变化小。
- D2：协调者最终回复是否去掉「协作小结」中对每个成员观点的复述，只保留详细结论。省 token，但改变用户看到的内容，我不会擅自改。
- D3：自主组队默认值（目前默认关闭，所有被选成员都参与）。它决定「一条消息调用几次」，是比 R1 更大的杠杆，但属于产品行为变化，本方案**不改**，只在统计里量出差异供决策。

### 4.4 替代方案

- 在 `visibleConversationMessages` 里按收件人过滤：改动最小，但它是授权边界，7 处依赖，**否决**。
- 缩小 `maxBytes`（128KB）：简单，但会让真正需要长历史的单人场景误伤，且不解决「内容本身多余」，**否决**。
- 让成员自己决定要不要历史：已有 `contextRead`，R1 就是把默认值改成按需，是同一思路。

### 4.5 文件 / 模块规划

- 修改：`packages/runtime/src/conversations/context.ts`、`prompt.ts`、`native-runner.ts`、`executor.ts`、`native/worker.ts`、`packages/core/src/conversations.ts`、前端 `context-usage.ts`（仅读新字段，不改占用显示）。
- 新增：`tests-node/conversation-token-baseline.test.ts`（模拟基线与回归断言）、`scripts/conversation-token-baseline.mjs`（可重复运行的基线脚本，复用 `tests-node/fixtures/coordination.js`）。
- 数据 / 配置 / 接口变化：`turns[].usage` 新增可选字段（累计输入、累计输出），向后兼容；旧数据缺字段时不显示累计。

## 5. 完整计划

### P1. 先量后改：统计与基线

- [ ] P1 阶段完成门禁（仅在 `P1.Z` 完成审查、日志和 commit 后勾选）
- 阶段目标：能回答「一条消息花了多少」，并有可复现的改前基线。
- 阶段门禁：P1.1 到 P1.3 完成，P1.Z 审查通过。

- [ ] P1.1 核实各 CLI 的累计用量字段
  - Slice：`P1.1`
  - 依赖：无
  - 文件：`packages/runtime/src/conversations/native/worker.ts`（只读）；`tests-node/fixtures/fake-native-cli.ts`（可能补事件）
  - 目标：确认 Codex 的 `tokenUsage/updated` 是否含 `total`、Claude 的 `result` 消息是否带整轮 `usage`、OpenCode 与 Antigravity 是否上报用量。
  - 动作：用本机真实 CLI 各跑一次最小请求，抓取原始事件，记录字段名。
  - 产出：结论写回 §3 假设 A2；不改代码。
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
  - 依赖：P1.1
  - 文件：`packages/core/src/conversations.ts`、`native/worker.ts`、`native-runner.ts`、`executor.ts`、`apps/studio-web/src/features/workspaces/context-usage.ts`
  - 目标：`turn.usage` 增加累计字段（累计输入、累计缓存读取、累计输出）；执行记录能按请求汇总。CLI 不上报累计值的，累计字段留空，不估算。
  - 动作：worker 里对每次 API 调用累加；`native-runner` 发布时与现有「最大值」口径并存；`executor.ts:214` 写入；前端只在有值时显示。
  - 产出：schema、runtime、前端读取、单元测试。
  - 验证：`tests-node/conversation-native-tools.test.ts` 补累计用例；旧数据（无累计字段）能正常解析和显示。
  - 审查方式：外审
  - 审查判定依据：改动公共 schema（`strictObject`）与 runtime，涉及前后端。
  - 审查：需求一致性、旧数据兼容、占用口径未被改变。
  - 外审执行：按 `agentmesh` skill，通过 `agentmesh call` 找 GPT 6.2 Astra。
  - 外审失败策略：外审不可用时重试一次并换 Sol；仍失败则 `needs_decision`，不降级自审。
  - 证据：测试输出、审查记录。
  - 进度记录：
  - 收尾：同 P1.1，另需构建并同步本机测试版（见 §6）。
  - 提交：`功能(会话)：记录成员调用的累计 token 并按请求汇总`

- [ ] P1.3 基线脚本与 R5 验证
  - Slice：`P1.3`
  - 依赖：无，可与 P1.1 并行，但按单主控默认顺序执行
  - 文件：新增 `scripts/conversation-token-baseline.mjs`、`tests-node/conversation-token-baseline.test.ts`
  - 目标：把本次的模拟固化为可重复脚本；增加触发 `contextRead` 与文件工具结果的场景，回答 R5。
  - 动作：脚本输出每次调用的提示词字节数、历史条目构成；测试只断言「不报错 + 输出结构」，**不在改前断言具体数值**。
  - 产出：脚本、测试、基线结果文件（写入本文件 §10）。
  - 验证：`npm run build` 后运行脚本两次，结果一致。
  - 审查方式：自审
  - 审查判定依据：只新增脚本与测试，不改运行行为。
  - 审查：脚本不依赖本机真实数据；临时目录会清理。
  - 外审执行：不适用
  - 外审失败策略：不适用
  - 证据：基线输出
  - 进度记录：
  - 收尾：同上。
  - 提交：`测试(会话)：新增团队会话 token 基线脚本`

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

### P2. 子任务历史收敛（R1、R2、R4，取决于 D1）

- [ ] P2 阶段完成门禁（仅在 `P2.Z` 完成审查、日志和 commit 后勾选）
- 阶段目标：子任务只带与本次分派相关的内容。
- 阶段门禁：D1 已由用户确认；P2.1、P2.2 完成；P2.Z 审查通过。

- [ ] P2.1 子任务历史范围筛选
  - Slice：`P2.1`
  - 依赖：P1.Z、D1 已确认
  - 文件：`packages/runtime/src/conversations/context.ts`、`executor.ts`、`prompt.ts`
  - 目标：`turn.delegationId` 存在时，通用历史改为「根请求 + 分派请求 + 依赖结果 + 显式输入」，其余降级为索引。
  - 动作：在 `conversationContext` 增加「范围」参数，默认行为不变；`executor.ts:108` 对子任务传入范围；`inputMessageIds` 只记录实际发送的内容。不动 `visibleConversationMessages`。
  - 产出：代码、回归与新增测试。
  - 验证：基线脚本改后对比；`tests-node/conversation-context-read.test.ts`、`conversation-delegation-dispatch.test.ts`、`conversation-coordination-*.test.ts`、`conversation-message-executions.test.ts` 通过；新增「子任务读不到无关成员回复，但可通过 `contextRead` 读取」测试；新增「依赖结果仍然送达」测试。
  - 审查方式：外审
  - 审查判定依据：改上下文选择，涉及授权证据与状态机。
  - 审查：授权证据一致性、重试与复核路径、`CONTEXT_LIMIT_REQUIRES_NEW_EPOCH` 行为。
  - 外审执行：按 `agentmesh` skill 找 Astra，并附基线对比。
  - 外审失败策略：同 P1.2。
  - 证据：基线对比表、测试输出。
  - 进度记录：
  - 提交：`优化(会话)：被分派的成员只带本次分派相关的历史`

- [ ] P2.2 去掉重复的内部消息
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
  - 提交：`优化(会话)：去掉提示词中重复的请求状态`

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

- [ ] P3.1 R5 处理：`contextRead` 与文件工具结果不进入无关成员历史
  - Slice：`P3.1`
  - 依赖：P1.3 的结论
  - 文件：视 P1.3 结论而定
  - 目标：P1.3 证实有泄漏到其他成员历史时修复；证实没有则标「不需要」。
  - 动作：不预设，等证据。
  - 验证：P1.3 的对应测试由失败转为通过。
  - 审查方式：外审
  - 审查判定依据：触及授权相关路径。
  - 审查：同 P2.1。
  - 外审执行：按 `agentmesh` skill。
  - 外审失败策略：同 P2.1。
  - 证据：测试、基线
  - 进度记录：
  - 提交：`修复(会话)：历史读取与文件工具结果不再进入无关成员的上下文`

- [ ] P3.2 汇总回复去重（R3，需 D2 确认）
  - Slice：`P3.2`
  - 依赖：D2 已确认，P1.2 的占比数据
  - 文件：`output.ts`、`prompt.ts`（`CLOSING` 段）
  - 目标：按 D2 的决定调整汇总格式，或不做。
  - 动作：D2 为「不改」时本 slice 标记「不做」并写明。
  - 验证：`tests-node/conversation-output.test.ts` 与汇总相关用例。
  - 审查方式：外审
  - 审查判定依据：改变用户可见输出。
  - 审查：用户明确同意的范围内改动。
  - 外审执行：按 `agentmesh` skill。
  - 外审失败策略：同上。
  - 证据：测试、对比样例
  - 进度记录：
  - 提交：`优化(会话)：协调者最终回复不再重复成员观点`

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
  - 最终验收：`npm test`（195 个测试文件）。
  - 基线对比：`node scripts/conversation-token-baseline.mjs` 改前改后各一次，输出写入 §10。
- 手工验证：本机测试版（`/Applications/AgentMesh.app`）开一个 3 人团队会话，连发 3 轮，看累计用量显示与子任务回复质量；重点看成员是否因为缺历史而答非所问。
- 文档验证：`README.md` 的会话与上下文说明、`docs/contracts/` 中与历史、用量相关的合同文档是否需同步；`index.html` 不适用。
- 发布门禁：待 P3.Z 后给出 `ready` / `not_ready` / `needs_decision`。
- 验收标准：§2 四条成功标准全部满足，或对未满足项有用户确认的「不做」记录。
- 本机测试版同步：按用户约定，每次构建后 rsync `dist-node/packages/runtime/` 与 `dist-node/apps/studio-web/frontend/` 到 `/Applications/AgentMesh.app/Contents/Resources/dist-node/`，重新签名，说明「需重开生效」；重开前先检查是否有 running/starting 回合。

## 7. 风险与回滚

- 风险：子任务缺历史导致答非所问；规避：D1 先定、保留索引与 `contextRead`、手工验证重点覆盖；回滚：每个 slice 独立 commit，可单独 revert。
- 风险：`inputMessageIds` 与实际发送内容不一致，破坏授权证据；规避：P2.1 专项测试断言两者一致；回滚：同上。
- 风险：改措辞导致存量会话固定说明重复发送一次；规避：本方案不改固定说明文本；若 P3.2 要改 `CLOSING`，在日志中说明一次性成本。
- 风险：新增 `usage` 字段后，旧版本客户端读取新数据报错（`strictObject`）；规避：字段全部可选，P1.2 测试覆盖「新数据被旧 schema 解析」的方向要先核对升级顺序；回滚：revert。

## 8. 大任务收尾

- 阶段收尾：P1、P2、P3 各有 `P<n>.Z` 校准 slice。
- 项目收尾：更新 `README.md` 相关说明，核对 `docs/contracts/`；`index.html` 不适用。
- 确认 `changelog/2026-12-10.md`（或当日文件）完整。
- 最终审查 / 发布门禁，记录未解决问题和残余风险。
- 提交按逻辑边界拆分，提交信息用中文。

## 9. 当前下一步

- 当前下一步：与 GPT 6.2 Astra 讨论本方案（§10），根据结论修订后，等用户确认 D1、D2、D3，再开始 `P1.1`。

## 10. 讨论与决策记录

### 10.1 评审进度（2026-12-10）

- 第一次发给 GPT 6.2 Astra（`a-43b80078`）：CLI 报 `fetch failed`，没有留下调用记录（`client-v1/call-run-index.json` 里无对应条目）。当时 `doctor` 为 ok，成员进程在跑约 7 分钟后退出。失败的确切原因当时未定，见下文 20:19 的核对。
- 17:06 `agentmesh doctor` 对 Astra（`a-43b80078`）与 Sol（`a-2c34c556`）均为 `auth_failed`；`codex login status` 返回 `Not logged in`。
- 20:10 用户称已登录后重新核对，**结论修正：阻塞原因不是登录**。`~/.codex/config.toml` 的 `model_provider = "custom"`，指向 CC Switch 本地代理 `http://127.0.0.1:15721/v1`，该路径不依赖官方登录，所以 `codex login status` 显示未登录是预期，不是故障。
- 真实失败点（事实，来自 `codex exec` 直接探测与 `~/.cc-switch/logs/cc-switch.log`）：代理返回 `502 Bad Gateway`，日志 `FWD-003 Provider zz-tokenhub 请求失败: 上游连接失败 … connection closed via error`。当天 Codex 线路的首条失败在 13:56:48，20:19 仍在失败；同一时刻 Claude 线路（`/anthropic/v1/messages`）转发正常，说明 tokenhub 主机可达，问题限于 Codex 线路的上游连接。
- 已排除：CC Switch 进程自己直连内网 `10.40.100.32:443`，不经系统代理，所以系统代理 `127.0.0.1:7897` 无进程监听不是此次 502 的原因。
- 未查明：上游为什么在 Codex 线路上断开连接。再往下查需要用 provider 密钥直接请求上游，我没有读取或使用该密钥。
- 本会话的 agentmesh skill 已用 `--force` 覆盖安装并通过 `skill verify`（此前内容不一致：旧版缺少「退出暂停会话、不停服」的新措辞）。
- 状态：**阻塞，Astra 与 Sol 都不可用**（共用同一条 CC Switch → zz-tokenhub Codex 线路）。线路恢复后用 `.agentmesh/token-plan-review-prompt.md` 重发 Astra。不降级为自审，也不擅自换非 GPT 评审者。

（待填：Astra 的意见、我的核对结论、采纳与拒绝的依据、用户的决策。）
