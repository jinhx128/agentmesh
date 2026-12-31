# 用户消息修订（AgentMesh）

会话 GET 的 `capabilities.messageRevisions` 为 true 时支持最近公共根消息的修订。候选先按持久化 `sequence` 从当前有效历史中选出最近一条公共根用户消息，再判断状态资格。候选不合格时 `messageRevisionStatus.editable` 为空，不能回退到更早消息。

有效公共根输入包括成功、已中断后已结算或仍在安全和可编辑状态中的最近根输入。成员回复、内部消息、系统事件、已被 `supersededBy`、恢复来源，以及任何成员执行或投递都从未启动的取消墓碑不参与候选竞争，也不阻断前一条有效根。后续非根补充仍属于当前根的影响范围。

## 队列编辑与历史修订

- `message.edit` 继续修改尚未消费的排队文本，包括 queued、分类中、等待用户选择和工作补充。多次操作在同一串行事务中重新校验分类与派发竞态。
- 更新的未消费公共输入会使更早的已消费根失去修订资格。旧排队项仍可由队列入口编辑或取消，它们没有进入历史。
- `message.revise` 只接受当前唯一最近公共根。候选尚未消费时可修改正文、成员和附件，并尽量原地保留 ID、sequence 和 FIFO；新成员没有旧序列历史权时创建新 ID，通过审计关系关联，不扩大旧历史授权。
- 仅准备失败且所有尝试均未启动时，清除活动派发栅栏后在原 ID 重新排队。已启动后的失败或取消按已消费修订处理。
- 只能修订根消息。执行中产生的中途补充、等待回复和非根工作消息返回 `MESSAGE_NOT_ROOT`，修改根时会进入连带失效范围。
- 暂停状态下修订获得该根有限派发许可，只运行修正版及其合法新建后代。其他暂停项保持冻结。

## 状态资格

`messageRevisionStatus.editable` 是该根唯一可编辑目标的投影：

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
  resumeTargets?: Array<{
    rootMessageId: string;
    sequence: number;
    preview: string;
    executionIds: string[];
    workItemIds: string[];
    isDefault: boolean;
  }>;
  resumeQueue?: { count: number; messageIds: string[] };
};
```

`continueMessageId` 只指向当前用户请求根中默认可恢复的暂停目标；内部重试 turn 不会把更早根消息提升为当前请求。`resumeTargets` 列出全部仍有可续接内容的暂停根（含历史项，`isDefault` 标明是否属于默认继续范围）；`resumeQueue` 只统计可单独恢复的排队消息。后续用户请求首次持久化领取后，旧暂停保留状态与证据但退出默认范围，只能按 `rootMessageId` 显式恢复；`resume` 缺省目标由服务端解析，不得回退到历史暂停或恢复全部 paused execution。

- 最新候选完成，或 provider 已启动后失败/取消且证据已结算，可修订。消费状态依据 attempt、delivery、turn、execution 和工作证据，不只看顶层 status。
- 正在分类、运行、启动、等待选择，存在活跃 turn/execution/work、`pendingControl`、unknown 未核对、blocked history recovery 或未决会话选择时不可修订。
- `request.close` 明确关闭 unknown 并保留 exit proof 后，已关闭 execution/work 不再参与阻塞。修订不能把该对象重新写成未决 `pendingControl`，修正版通过目标级许可派发；其他未关闭 unknown 继续阻塞。
- pending/applying recovery 允许后续修订合并来源集合，代次保持单调；blocked 必须先核对。同一绑定只保留一条恢复栅栏。
- 暂停成功且没有更新公共输入时，最近根仍可修订。暂停后再发新消息会让旧目标失格。
- 参与者过滤视图不返回全局修订资格。默认 20 条消息分页会包含仍可编辑的最新根，时间线不因回复很多而失去唯一入口。

## 用户操作和真实影响

用户只修改原始根一次。运行时沿消息输出和 turn 输入的正向依赖闭包处理多成员、协调计划、委派、审查、验证和旧审批；被引用的更早有效输入属于上游，不会误标为污染。后续用户原文保留为待重新提交内容，不自动重放。

已消费修订为每个受影响原生绑定保存 `historyRecoveries`，每个绑定一条记录，包含旧/新上下文代次、来源、turn 边界和 `revert` 或 `rebuild` 策略。来源超过 1000 条直接原子拒绝，不静默截断。恢复来源不进入上下文选择、历史读取、摘要索引或输入继承。

工具、文件修改、外部请求、费用和执行证据不恢复。影响预览显示实际受影响成员、已消费后续输入、已确认文件修改、命令或外部工具调用，以及未确认完成的操作。发布、消息和其他外部动作不会自动重放。

Codex 优先使用 `thread/revert`，恢复前核对 queue、后台终端、memory、goal 和保留前缀的完整 items，恢复后重新分页核对；无法证明安全时使用新内部会话。Claude、OpenCode、Antigravity 当前使用新代次内部重建。即使 provider 保留相同 thread ID，新上下文代次也不能复用旧回执、读取游标和附件判断。

## 命令与并发

```json
{
  "kind": "message.revise",
  "messageId": "MESSAGE",
  "expectedMessageRevision": 0,
  "text": "修正后的请求",
  "participantIds": ["MEMBER"],
  "attachmentIds": [],
  "routingVersion": 2,
  "expectedPrimaryRevision": 3
}
```

外层 envelope 包含会话 `expectedRevision` 和稳定 `requestId`。编辑器在打开时捕获目标、message revision、primary/routing 版本和影响快照。提交前刷新只能吸收本编辑器上传附件造成的会话 CAS 变化；当前唯一候选或语义版本变化时必须拒绝并保留草稿，不能整体采用其他客户端刚产生的新 revision。

最终收件成员使用新路由。新加入成员不会获得旧历史或旧附件权限，修正版不继承旧请求的隐式 `inputMessageIds`。同 `requestId` 和完全相同 envelope 返回原成功回执，正文不同返回 `REQUEST_ID_CONFLICT`。拒绝路径不得写入消息、回执、事件、恢复记录或派发许可。

事务校验顺序固定为：成功回执重放、会话 CAS、目标存在与可编辑性、根、最近目标、暂停控制、等待核对、运行锁定、message revision、primary/routing 与附件。目标资格以 `MESSAGE_NOT_LATEST` 拒绝旧页面或直接 API 绕过；常见错误还包括 `MESSAGE_NOT_EDITABLE`、`MESSAGE_NOT_ROOT`、`CONTROL_PENDING`、`WAITING_RECONCILE`、`MESSAGE_REVISION_LOCKED`、`MESSAGE_REVISION_CONFLICT`、`PRIMARY_REVISION_CONFLICT` 和附件权限错误。

旧记录可展开查看，但不能被 agent 读取。独立 fork 当前未提供，不能作为本次修订的替代路径。
