# P2阶段门禁

- 日期：2026-10-31；P2.1 `eb9a89e`、P2.2 `351e37c`、P2.3 `c571fdf`、P2.4 `ac2de54`、P2.5 `3384677`。
- 完成范围：原子事务/outbox/回执、目标与通用任务、显式决定与授权、受控资料、四层不可变上下文与版本失效、成果CAS分叉及独立复核、明确协调验收、单revision概览。无新依赖。
- `npm test`：895/895，含Node和Studio构建；`.agentmesh/p2.5-full-final.log`。最后协调reply父问题补齐后 `npm run build:node && node --test dist-node/tests-node/room-*.test.js`：162/162，`.agentmesh/p2-gate-test.log`。`npm run check:boundaries`、`git diff --check`通过。
- 合同fixture回放在room-contracts中验证三成员、职责、当前目标、等待/关注计数、资料版本和成果分叉，仍通过。无Git临时workspace执行实际持久化测试。
- 独立审查：P2.1–P2.5证据见同目录。Opus P2.5 formal independent真实完成2 Must/3 Should/2 Nit，全部修复，workflow-20261031020746裁决ready。native room_contract_review复用前阶段证据后检查整合交界，追加验收复核失效、协调条件版本和依赖问答问题均已真实RED/GREEN，最终LGTM。真实结论经AgentMesh workflow-20261031022455归档；current不冒充外部reviewer。
- 文档：`docs/contracts/rooms.md`与`plan.md`同步。此时不修改用户README来宣称Room可用，也不发布changelog条目冒充产品已交付。

P3.1前仍须处理：

- `p1-gate.md`中6项能力证据和诊断待办；完成后重跑真实探针，不能用旧摘要直接启用provider。
- 调用/调度接入后，启动须调用RoomMaterialService.recoverInterrupted，按实际退出身份恢复，不能自动重读/退次数。
- 输出安全路径本轮仅macOS实测；Linux合同启用但未实机，Windows拒绝。历史缺少outputAnchor的群可读但写入需重新配置目录，P4管理入口需提供此恢复。
- 原生工具、工作目录软件执行仍属P7；当前成果文本均unexecuted。上下文上限可由用户扩容，但宿主附加输入仍unknown，来源完整性不等于事实核实。
- 产品not_ready：P3真实调用/调度/恢复、P4 HTTP、P5 Studio、P6端到端验收及P7完整执行均未完成。无发布、推送、合并。

唯一下一步：P3.1。

Verdict: ready
