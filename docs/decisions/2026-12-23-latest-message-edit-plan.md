# AgentMesh 最近消息修订规则实施计划

- 日期：2026-12-23
- 代码基线：`v2.1.1` / `5a537e4`
- 状态：ready。6.3 与 5.5 已复核，上一轮 Must 已关闭。6.3 最终确认把“尚未实现”记为 not_ready，5.5 以代码锚点确认计划可执行，主控采纳后者并保留实现期注意项。
- 执行顺序：先完成当前未提交改动审查并作为 `2.1.2` 小版本提交推送；随后再执行本计划的消息修订收口。
- 范围：已消费根消息的修订资格、队列编辑边界、事务校验、API、SDK、Studio、合同和定向验证。
- 不在范围：npm 发布、正式 GitHub Release、安装或重写用户旧数据、独立 fork 能力。npm 始终由用户发布。协作 Skill 只更新仓库源文件，不擅自安装到宿主机。

本文件是唯一执行清单。每完成一个 slice，将任务改为删除线并记录验证、审查、提交和下一步证据。开发期间只跑相关定向测试，最终全量回归保留到用户发布时执行。

## 1. 核心规则

### 1.1 已消费历史修订

会话只能历史修订当前有效历史里的最近一条公共根用户消息。候选先按持久化 `sequence` 确定，再判断资格。候选不合格时 `messageRevisionStatus.editable` 为空，不能回退到更早消息。

有效公共根输入满足以下条件：

- 用户发送的公共消息，排除成员回复、内部消息和系统消息。
- 没有 `supersededBy`，且是 revision root。
- 排除已取消且任何成员、执行或投递均从未启动的墓碑消息。
- 最新公共根输入包含尚未消费的新消息，因此 queued、`needs_user_choice` 和仅准备失败的输入会使更早的已消费消息失去历史修订资格。
- 后续非根补充、work supplement 和执行中补充不参与候选竞争，但属于根的修订影响范围。

多成员 fan-out 以一个根消息为修订单位。发给 `a/b/c` 的协调根请求只显示一个入口、提交一次命令，并按新路由和新附件权限整体重建影响范围。影响预览按 turn、delivery、委派和 reviewer 汇总成员，区分实际会恢复的绑定和已发生的工具、文件、外部动作。

### 1.2 队列编辑

队列编辑与历史修订是两项不同能力，不因最近历史入口收紧而整体删除：

- `message.edit` 保留现有排队文本编辑能力，可修改尚未消费的 queued、分类中、等待用户选择的消息以及工作补充。编辑仍在串行事务中重新校验分类与派发竞态。`message.cancel` 保持现有取消资格。
- 更新的 queued 消息会阻止更早的已消费根消息，但旧 queued 项仍可通过队列入口编辑或取消。它们没有进入历史，不产生历史回退。
- `message.revise` 支持唯一最近候选的富文本修订，可修改成员和附件。候选未消费时走原地路径，保留原 ID、sequence 和 FIFO；新成员没有该序列历史权时创建新 ID，通过审计关系关联，不扩大旧历史授权。
- 准备失败但所有尝试都未启动时，清除活动派发栅栏后在原 ID 上重新排队。暂停状态只授予目标消息派发许可，其他暂停项保持暂停。
- 暂停状态下队列编辑只原地保存并按现有规则授予该目标有限派发权限，不恢复其他根。

### 1.3 状态与恢复

- 已消费候选完成，或 provider 已启动后 failed/cancelled 且全部证据结算，可历史修订。消费状态由 attempt、delivery、turn、execution 证据决定，不只看顶层 status。
- 最新候选仍在分类、运行、启动、等待选择，或存在活跃 turn/execution/work 时不可历史修订。队列编辑仍按 1.2 的独立规则处理。
- `pendingControl`、unknown 未核对、blocked history recovery、未决 session decision 阻止历史修订。
- pending/applying history recovery 继续按既有逻辑合并。blocked 先核对。`request-close` 明确关闭 unknown 后，修订路径必须同时清除/收口其造成的错误 `pendingControl`，让修正版可以派发并完成，同时保留原始 unknown 证据。其他未关闭 unknown 继续阻塞。
- 暂停成功后，若目标仍是最新公共根输入且没有活跃或 unknown 工作，可修订。暂停后新增消息会让旧目标失格。
- 真实文件和外部副作用不会撤销或自动重放。影响说明只描述记录失效和可能已经发生的动作。

## 2. API、事务与错误合同

一步删除 `editableMessageIds`、重复的顶层 `editableMessageId` 和按 ID 映射的 `messageRevisionImpacts`，收口为：

```ts
messageRevisionStatus?: {
  editable: null | {
    messageId: string;
    impact: {
      consumed: boolean;
      memberIds: string[];
      laterUserInputIds: string[];
      startedToolCount: number;
      confirmedEditCount: number;
      externalToolCount: number;
      unconfirmedStarts: number;
    };
  };
  supersededMessageIds: string[];
  waitingMessageIds: string[];
  continueMessageId: string | null;
};
```

`lastUserMessageId` 仅表示最近公共用户输入，不代表可修订。参与者过滤视图移除 turns、executions、work 后不能复用全量最新资格，修订入口必须为空。默认最近 20 条分页不能把仍可修订的最新根挤出视图：服务端要么固定包含该根，要么返回带完整影响的独立目标快照。

不保留复数字段兼容输出。Runtime、SDK、Studio 和合同在同批修改中切换，旧客户端发起的早期目标由服务端 `MESSAGE_NOT_LATEST` 拒绝。上层构建必须在删除字段的同一切片移除前端 `!serverEditable` 放宽分支，避免新旧组合把任意历史消息当成可编辑。

事务内固定错误优先级，并按该顺序重排代码和合同测试：

1. 相同 requestId 的回执重放；正文不同返回 `REQUEST_ID_CONFLICT`。
2. 必需会话版本缺失返回 `REVISION_REQUIRED`，版本不同返回 `REVISION_CONFLICT`。
3. `MESSAGE_NOT_FOUND` → `MESSAGE_NOT_EDITABLE` → `MESSAGE_NOT_ROOT` → `MESSAGE_NOT_LATEST`。
4. `CONTROL_PENDING` 与 `EXECUTION_CHANGE_PENDING`。
5. `WAITING_RECONCILE`。
6. `MESSAGE_REVISION_LOCKED`。
7. `MESSAGE_REVISION_CONFLICT`。
8. primary、routing、附件权限冲突。

被拒绝的修订不得写入消息、回执、事件、恢复记录或派发许可。成功重放服从原回执，不受后来资格变化影响。表外既有前置检查保留原顺序，包括会话删除、transport 未初始化、文件引用失效、消息已取代和命令消费状态不匹配。

编辑器打开时捕获目标、message revision、primary/routing 版本和影响快照。提交前刷新可用于自己上传附件后的有效会话 CAS，但必须同时证明当前唯一候选仍是原目标且语义版本未变化，不能整体吸收其他客户端的新用户消息。表达式中增加“候选已变化”判断，禁止循环提交同一过期目标。附件上传、权限变化、响应丢失和幂等重试纳入并发验证，不能扩大目标可见范围。

## 3. 实施切片

### P0 当前改动稳定与 `2.1.2` 小版本

- [x] ~~P0.1 6.3 与 5.5 确认本最终计划 ready，主控完成计划定稿。~~
  进度记录：2026-12-23，6.3 两轮、5.5 两轮只读审查完成。首轮 Must 已全部回写，5.5 二次确认 ready，6.3 未能区分计划可执行性与后续实现状态。主控补齐表外前置校验、参与者视图、cancelled 墓碑和分页独立快照约束。验证无代码运行；下一步 P0.2 当前改动审查。
- [x] ~~P0.2 6.3 对当前全部未提交改动做只读审查，覆盖文件预览、桌面权限、会话状态、消息组件、Skill 源文件和测试。主控核实并修复接受的 Must/Should，运行受影响定向验证与差异格式检查，确认 P0 不含最近消息修订实现。~~
  进度记录：2026-12-23，6.3 三轮只读审查最终 0 Must / 0 Should。修复 Windows 工作空间文件链接整段大小写与盘符根路径、文档 preview/attachment 75 秒代理头超时、Excel/CSV 2000 行截断提示、activity 目录缺失清理覆盖原始错误。剩余 CSV 空引号边界 Nit 已补修。当前改动不包含最近消息修订实现。
- [x] ~~P0.3 核对全部版本文件、锁文件、Tauri 配置、更新记录和发布说明，使当前稳定改动成为 `2.1.2`。保留被文件内容测试引用的 `sales-preview.xlsx`，单独核对并排除根目录临时样本，不删除来源不明的用户文件。确认未安装协作 Skill。~~
  进度记录：2026-12-23，10 个 package 清单、内部 workspace 依赖、package-lock、Cargo、Tauri、更新示例和发布说明统一为 2.1.2。Node 构建、Studio 前端构建、Rust 28 项、Desktop 代理 18 项和相关 Node 定向全部通过；未跑全量。根目录 `随机示例数据.xlsx` 保持未跟踪且不提交，测试 fixture 保留。宿主机 Skill 未安装，仅提交仓库源文件。
- [x] ~~P0.4 将当前稳定改动和本计划提交推送到远程 `main`，记录提交 SHA 作为后续基线。不执行 npm 发布，不创建正式 GitHub Release。~~
  进度记录：2026-12-23，提交 `28b6629` 已推送 `origin/main`（`5a537e4..28b6629`），共 61 个文件。未打发布标签、未发 npm、未创建 GitHub Release，根目录手工样本未提交。

### P1 运行时资格与事务闭环

- [x] ~~P1.1 在 `message-revisions.ts` 建立唯一资格模型。显式按 `sequence` 取最大候选，增加乱序数组回归；统一定义有效根、消费证据、取消墓碑、manualClose、recovery、session decision 与锁定状态，候选不合格时返回空。~~
- [x] ~~P1.2 重排并固定 `reviseMessage` 校验链和错误码，逐条映射第 1.3 节。事务内执行最近性校验，旧目标返回 `MESSAGE_NOT_LATEST`，拒绝路径断言零写入。~~
- [x] ~~P1.3 明确保留 `message.edit` 队列边界，并把 `message.revise` 的未消费富文本分支限定为唯一最近候选。验证原地修改、新成员无历史权创建新 ID、附件权限、准备失败原地恢复、暂停只派发目标和分类/派发并发。~~
- [x] ~~P1.4 修复 manualClose 链路：真实 `request.close` 后，已关闭 execution 不能被修订流程重新写成未决 `pendingControl`，修正版能够派发和完成；其他未关闭 unknown 继续阻塞，原始证据完整。~~
- [x] ~~P1.5 在 `api.ts` 同批切换单数投影，删除旧复数字段，清理重复计算，并在路由冻结前检查候选。参与者过滤视图隐藏资格；分页保证仍可修订的最新根和影响快照可见。~~
- [x] ~~P1.6 核对暂停继续锚点、多成员 fan-out、部分成员已消费、委派/reviewer、未消费补充、旧审批失效、每个 binding 一条 recovery、重复修订合并和超限原子拒绝。~~
- 定向验证：`conversation-message-revision`、`conversation-dispatch`、`conversation-message-queue`、`conversation-pause-resume-v2`、manualClose、附件与恢复相关测试。
  进度记录：2026-12-23，运行时统一按 sequence 选最近有效根，单数投影上线；旧目标拒绝零写入、全局锁、可恢复暂停、取消墓碑、分类并发、manualClose、重试清理、暂停/重启 grant、多收件人许可及跨根影响均已覆盖。定向测试通过，未跑全量。

### P2 SDK、Studio 跨层切换与队列入口

- [x] ~~P2.1 同一可构建切片更新 SDK 类型、Runtime 投影和 `ConversationTimeline`。删除 `!serverEditable` 放宽分支和旧复数读取，只在服务端唯一 `editable.messageId` 下显示历史修改图标。~~
- [x] ~~P2.2 删除 `MessageRevisionComposer` 客户端影响范围估算，影响预览只读服务端对象。编辑器打开后候选变化时立即显示不可提交并保留可复制草稿。~~
- [x] ~~P2.3 保存编辑打开时的语义版本凭证。提交前刷新只处理自己上传附件后的会话 CAS，候选或语义版本变化时拒绝；待核对请求继续使用原 envelope。~~
- [x] ~~P2.4 接通独立队列编辑入口与服务端 `message.edit`，覆盖文本、成员补充和暂停态行为。历史旧消息只保留版本、证据和折叠查看。~~
- 定向验证：消息修订 UI、workspace 会话 UI、附件编辑器、队列控件和错误文案测试。
  进度记录：2026-12-23，SDK/Runtime/Studio 同批切换单数投影，删除前端放宽 fallback和本地影响估算；编辑器冻结目标、完整影响与语义版本，附件完成回执闭环 CAS；独立队列弹窗使用打开时 revision，服务端暂停编辑授予目标许可。

### P3 合同、SDK 文档与协作资料

- [x] ~~P3.1 更新公开 SDK 示例和类型说明，删除旧复数修订接口，补充单数影响对象、队列与历史修订区别。~~
- [x] ~~P3.2 重写 `docs/contracts/message-revisions.md`，覆盖最近根、队列边界、状态矩阵、manualClose、提交凭证、错误顺序、拒绝零写入和真实副作用边界。说明独立 fork 当前未实现，不作为本次兜底承诺。~~
- [x] ~~P3.3 更新仓库 README 和协作 Skill 源文件中的“任何公开消息可改”描述，不执行宿主机 Skill 安装。~~
  进度记录：2026-12-23，合同、公开 SDK 示例、README 和工作空间客户端诊断同步最近根、队列边界、manualClose、附件版本与真实副作用语义。未安装宿主机 Skill。

### P4 定向回归与实施收口

- [x] ~~P4.1 覆盖多条历史仅最后一条可改、最新 unknown 不回落、新 queued 使旧目标失格、直接 API 旧目标与 `message.edit` 绕过、双端并发修订冲突、manualClose 端到端恢复资格、状态矩阵和拒绝零写入。~~
- [x] ~~P4.2 覆盖多成员一次修订、一次命令、完整影响预览和实际恢复绑定；非根后续补充连带失效；分页外最新根仍可编辑。~~
- [x] ~~P4.3 送 6.3 做只读实现审查，处理接受的问题并做受影响定向复验。运行相关 Node/Studio 构建、SDK/类型检查、公开示例和 `git diff --check`，不跑全量。~~
  进度记录：2026-12-23，6.3 完成多轮只读审查，最终确认 0 Must。Node/Studio 完整构建通过；修订/UI 34 项、派发与队列 36 项、暂停/manualClose/上传等 41 项、workspace UI 2 项，共 113 项定向通过；`git diff --check` 通过。未运行项目全量。
- [x] ~~P4.4 更新计划进度、验证证据和提交信息。未获得发布指令前不执行 npm 发布，不把实现提交标记为正式发布。~~
  进度记录：2026-12-23，最近消息修订实现与合同、SDK、Studio、定向测试和计划记录一并提交；提交信息为“功能：收口最近消息修订规则”。未执行 npm 发布、GitHub Release、标签或远程推送。

## 4. 完成标准

- 运行时、API、SDK、UI 和合同使用同一“唯一最近候选”规则，且优先按 `sequence` 而不是数组偶然顺序。
- 旧复数入口全部删除，前端不存在放宽 fallback，服务端拒绝所有非最近历史目标。
- 队列编辑能力按 1.2 明确保留，历史修订与队列操作没有双重入口或状态冲突。
- 多成员仍只修改一次，暂停继续、manualClose、恢复合并、历史证据和附件权限不回归。
- 全量测试不在开发中反复运行。最终发布前由用户明确进入发布门禁时再统一执行。

当前唯一下一步：计划已完成；等待用户决定是否发布或推送本次实现。
