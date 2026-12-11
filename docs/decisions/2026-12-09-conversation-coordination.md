# 会话协调模型决策

Date: 2026-12-09

Decision: accepted（“仅本轮领衔”一项 deferred）

## Context

团队会话此前提供「主 Agent 全程协调」开关，用户可以关掉它，让其他成员直接处理消息；关闭后路由语义分散在 UI、composer 和 runtime 三处，容易出现“看起来关了、实际仍在协调”的偏差。同时自主组队没有人数上限，复杂委托可能一次拉起全部成员，调用预算被迅速耗尽，也未在审计里说明谁为何没参与。

## Decision

1. **新建团队会话固定由主 Agent 全程协调，不提供关闭开关。** 想长期换协调人，就更换主 Agent（`conversation.primary.set`），而不是关闭协调。
2. **只 @ 一位非主成员时，由该成员直接回答**，不经过主 Agent；这是“给某位成员单独交代一件事”的语义，不构成协调人变更。
3. **选中多位成员（含主 Agent）、@所有人、或选中多位其他成员时，仍由主 Agent 协调并分派。**
4. **协调者自主组队（`coordinatorAutoParticipation`）保留开关，作为主 Agent 的软约束 + 硬上限：**
   - 软约束：简单问题可由主 Agent 直接回答或最多邀请 1 位成员；只有确实需要分工时才增加成员（提示词层指导，不做“简单问题必须 1 人”的强制校验，避免阻断独立复核等场景）。
   - 硬约束：单轮最多 4 位成员（不含主 Agent），跨委托层按去重后的成员计数；超出上限的委托在 `applyActions` 阶段被丢弃，相关成员写入 `participationOmitted`，结算时在 `nonParticipation` 里给出“超出单轮自主组队上限”的原因。
   - UI 在消息执行状态里显示本轮参与人数与被跳过人数。
5. **旧会话的 `primaryCoordination=false` 保持 legacy 行为**，不做数据迁移；本机 v1 会话计划整体删除，不要求兼容。`coordination.set` 命令暂时保留但 UI 不再提供入口，后续再决定是否下线。

## Deferred: 仅本轮领衔

需求原型是“只让某位成员在本轮牵头，下轮恢复主 Agent 协调”。评估结论：

- 真正需要“换个人牵头”的场景不多，而且往往可以拆成多条消息（分别 @ 对应成员）来表达；
- 引入单轮领衔需要同时改动路由、执行归属、审计与 UI 状态，收益不足以支撑复杂度；
- 如果之后确认高频出现，再按“消息级 coordinator 覆盖”设计，而不是会话级开关。

## Consequences

- UI 只剩「主 Agent 自主组队」一个开关，新建面板文案与使用手册同步更新。
- 路由判断统一为 `selected.some(id => id !== primary) && (selected.includes(primary) || alwaysCoordinate && selected.length > 1)`；UI 预览与 runtime 保持一致。
- 自主组队的人数上限和超限原因可审计，调用预算不会被无上限委托吞掉。
