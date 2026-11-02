# P3 阶段门禁

日期：2026-11-02。阶段校准完成；此文的 ready 仅用于进入 P4，不能作为产品发布结论。

## 范围与证据

| Slice | 提交 | 已验证内容 | 详细证据 |
| --- | --- | --- | --- |
| P3.1 | `16362cc` | 受控 cwd/进程、能力与最终通道、严格信封、逐动作回执、一次修正 | `p3.1.md` |
| P3.2 | `fca7813` | 原子调度、业务唤醒、互问分工/返工复核、目标预算、单所有者 | `p3.2.md` |
| P3.3 | `229e9b2` | 持久停止与未知结果、显式继续、旧回合隔离、连续恢复回执 | `p3.3.md` |

- 修复后 `npm run build:node`、`npm run build:studio-frontend` 退出 0；Node 全量 971/971，退出 0，日志 `.agentmesh/p3-gate-full.log`。Node 命令通过 readdirSync 收集 dist-node/tests-node 下全部 `.test.js`，仅排除正在准备且尚未实现的 P4 room-api.test.js，再以 `node --test` 执行。不是将 P4 失败计作通过。
- 两项交界回归先红后绿：协议最终提交前/提交后故障、修正回合中断继续的单次上限；日志 `.agentmesh/p3-gate-commit-red.log`、`.agentmesh/p3-gate-repair-red.log`、`.agentmesh/p3-gate-fixes-green.log`（2/2）。恢复专项现 24 项，含真实本机进程停止和双重恢复。
- `npm run check:boundaries`、`git diff --check`：通过。最终 P3.Z 指定 invocation-process、room-protocol、adapter-invocation、room-scheduler、room-recovery 组合加 room-contracts fixture：130/130，退出 0；日志 `.agentmesh/p3-gate-final-tests.log`。
- P1 全局 fixture 的成员、职责、目标/任务、等待/关注计数、版本分叉仍由 room-contracts 与 service 回放测试覆盖，无 Git 临时工作区持续通过。

## 需求映射与限制

- U1–U3：运行时已支持无 Git 文档/研究目标，三独立成员自动分工、互问、返工、复核和用户采纳；同群可在目标终态后继续下一目标。真实 provider 单回合与 capability 探针见 P3.1，完整 Studio 三成员真实演示仍属 P5.3。
- U4–U8：运行时已提供可投影状态、上下文和控制语义；HTTP/SSE、Studio 全局视图和交互未完成，不能声称这些用户场景已交付。
- 已接受的 P1 能力待办由 P3.1 闭合；当前运行仍需有效探针，旧证据超过 24 小时即拒绝。P3.3 没有重跑真实模型，验证的是本机进程停止与恢复。
- 调用预算预留不退款；新 attempt 不重放旧动作。连续恢复保留同作用域的已提交回执与核对证据，必需输入超限显式失败。
- 本机单所有者、POSIX 进程组和独立 cwd 不等于安全沙箱；Windows 受管调用尚未验证并拒绝启用。未知或外部进程身份保留停止占用。
- 原生工具、软件执行、共享业务目录与 workflow 联动仍属 P7；P4/P5 不得开放不支持的“授权后即可执行”按钮。
- P2 遗留旧记录缺 outputAnchor 时可读但写入需要显式重新配置输出目录；P4 管理入口需提供修复方式。provider 探针更新也需通过后续管理交互提供，不能让 Studio 建群依赖手工 CLI。

## 文档与审查

- 同步 `docs/contracts/rooms.md` 的真实调用、预算、恢复、排队提升与能力边界。`plan.md` 仍是唯一实施清单。
- README 和 `apps/studio-web/src/index.html` 暂不添加 Room 入口或可用承诺：前者当前未声称可用，后者是前端挂载页；实际入口与使用说明由 P5/P6 交付时更新。审查记录承担阶段工作日志，不发产品 changelog 冒称发布。
- P3.1–P3.3 各 slice 的最终外审见对应记录。阶段 Opus 5.5 workflow-20261102103659 真实调用 180 秒超时，不计通过；改用 native /root/room_contract_review 的独立整合复核。
- 阶段发现 1 Must：协议最终回执持久化失败可能丢失已提交动作的核对门槛；runner 进入协议后的意外异常现标 commit 并冻结 interrupted，保留原因和动作回执。1 Should：显式继续自动修正回合丢失 repairOfAttemptId；现继承标记，不能重开自动修正额度。均有先红后绿回归，最终独立复核 LGTM。
- reviewer 只读源码/合同/日志并做内存复现，没有运行完整构建或真实 provider；主控执行上述最终验证。独立审查与裁决通过 workflow-20261102105125 的 review/decide 附件归档，current 仅转录 reviewer 结论并作裁决。

阶段结论：`ready`。代码、合同和阶段日志随本次 P3.Z 提交；产品结论：`not_ready`。唯一下一步：P4.1 HTTP/SSE。
