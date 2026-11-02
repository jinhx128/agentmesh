# P4 阶段校准

日期：2026-11-02。本阶段判断仅用于进入 P5，不作为产品发布结论。

## 实现与需求

P4.1 由已有 RoomService/RoomSupervisor 承载 HTTP，不新增调度器；同一索引的 overview/history、鉴权 SSE 补读、对象版本冲突、幂等命令和建群、无 Git 工作区、显式输出目录修复、查看游标均已接入。具体实现和红绿回归见 `p4.1.md`。

- U3/U4/U8：持久群与命令已经可通过 HTTP 操作；用户所需的 Studio 交互尚未完成，不能将 API 当作完整交付。
- U5/U6：P1 录制样例的成员/任务归属、当前目标和关注计数从 HTTP overview 回放；history 与 SSE 均以已提交事件为依据。
- U7：上下文、预览和成果版本读取接口调用已有 runtime 服务；实际注入与共享资料的 UI 区分属于 P5.2。
- A10/A11/A20：不同对象修改/聊天不导致409，同对象陈旧版本明确409；SSE补读与单owner、多Studio，以及持久查看游标均有自动化覆盖。

## 独立审查与边界

- Opus 5.5 `workflow-20261102111537` 超时，不算审查通过。native `/root/room_contract_review` 独立只读替代外审，P4.1及阶段整合均为范围限定 LGTM。
- 唯一确定 Must 为已有局部 pending control 时全局停用漏停其他任务。task.pause/task.assign 两种场景均先红后绿；系统暂停与局部控制共存，晚到动作拒绝，未知结果等待核对，重新启用不会自动恢复目标。没有未解决代码发现或拒绝项。
- 新索引字段可读旧数据；旧严格 reader 不能保证读取本分支写入的新索引，回退必须备份并保留数据，禁止直接让旧程序改写。
- P5.1 负责把既有真实探针提取为 runtime API 并提供 Studio 管理操作，同时读取真实调用 model/开始时间；这些未实现项不能当作已完成。原生工具与软件执行仍属 P7。
- P5.1 同时补单回合“打断并调整”命令：当前 task.pause 是整任务暂停，turn.reconcile 只能处理已中断回合，均不能冒充 A9 的直接打断。新命令需原子持久化调整消息、校验 turnId/expectedEpoch 与目标范围，复用停止确认/未知结果核对。
- reviewer 未运行构建、完整测试、真实 provider 或 UI；主控负责最终验证。阶段检查不覆盖 P5 UI，provider 真实演示仍为 P5.3 门禁。

## 文档与验证

同步 `docs/contracts/rooms.md`、`plan.md` 进度和唯一下一步；README、根 `index.html`、Studio 手册的产品入口说明待 P5/P6。`apps/studio-web/src/index.html` 只是应用挂载模板，无阶段日志修改需要。不发产品更新日志冒称 UI 已交付。

- P4.1 已提交 `6204696`。最终完整构建及 Node 全量990/990退出0，日志 `.agentmesh/p4.1-verified-build.log`、`.agentmesh/p4.1-verified-full.log`；Studio workspace类型检查/构建、边界、whitespace通过。
- 提交后按阶段合同回放 room-api、room-events、room-contracts：49/49退出0；日志 `.agentmesh/p4-gate-tests.log`，包含P1 HTTP全局视图回放。未更改生产代码，无理由重复全量构建。
- 阶段独立复核通过 AgentMesh `workflow-20261102114842` 的review/decide归档，current仅转录独立结论与裁决。

阶段结论 `ready`，产品保持 `not_ready`。唯一下一步 P5.1 Studio主界面及相应管理接线。
