# P5.3 通用协作 Studio 实测

日期：2026-11-02。真实 provider 为 `zz-claude-opus-5-5[1m]`，注册项 `a-4fe00e0b`。本记录与自动化 fixture 证据分开；以下两份研究资料都是合成案例，不代表真实厂商。

## 环境与操作范围

- Studio：`127.0.0.1:43120`，浏览器实际操作；无 Git 工作区 `/private/tmp/agentmesh-room-ui-gQw2YR/managed/1c00dfb133cd966f299c5829add1c9ced9cb2eae0a88336b2ad379f95acc1fcc`。
- 群：`room-b8c1027ed09bbc45404678f1c3c0a737f08359732c07526319dfe1bac97d0c69`，标题“通用方案研究 · 真实三成员”。三个成员独立 ID、回合、attempt 和进程执行目录，共用同一已验证 provider 注册项。
- 用户动作全部通过 Studio；终端仅用于测试服务启动/故障注入、准备合成文件和只读核验调用记录，没有通过 CLI 代替用户建群、分工、发消息、采纳或恢复。
- 每个成功调用均验证 exitCode=0、closeConfirmed、processGroupGone、toolsEmpty、mcpEmpty、cwdMatched；真实能力探针沿用同日验证，未伪造能力证据。

## 一次目标输入后的自主交付

目标 `489867d2-2590-4d39-b46b-fce5f32d7138`，标题“知识库选型 · 自主交付验证”。要求基于群资料比较两案，5 人、150 元月预算、2 小时维护、2 天上线，交付 800 字以内 Markdown。

实际发生的 10 次调用：

| 次序 | 角色/回合 | 结果 |
| --- | --- | --- |
| 1–2 | 主持 / coordinate | 新建一项研究任务，指派研究员与独立复核员 |
| 3 | 研究员 / execute | 向复核员发送风险问题并等待 |
| 4–5 | 主持、复核员 / consult | 主持解释引用规则；复核员指出未知成本、导入、备份责任与上线条件 |
| 6 | 研究员 / execute | 提交初稿 |
| 7 | 复核员 / review | `revise`，指出表格缺列、搜索能力漏项与条件表达问题 |
| 8 | 研究员 / execute | 基于初稿提交第二版 |
| 9 | 复核员 / review | `pass`，逐项核对约束、资料与字数 |
| 10 | 主持 / coordinate | 提议完成，目标进入 `ready_for_user` |

十次调用全部成功，协议 category 均为 null；中途用户消息数为 0，没有逐步催促。保存两个成果版本，最终版本 `54b10f00-52a7-44de-a06c-8b379716d3fc`，hash `fa56921b641dec2b02f3ca586f9d85b9ce984c01a41ef182f05d7772344acd49`。引用保留资料版本、互问记录和先前成果；未完整捕获的自报复核说明在界面明确标记。

随后在 Studio 选择交付项并采纳指定最终版本，目标完成；群、成员和历史保留，可以创建第二目标。原始事实索引：`.agentmesh/p5.3-autonomous-real.json`（采纳前冻结，`ready_for_user`）；采纳后的完成状态另收入最终证据。

![自主完成后等待用户采纳](screenshots/p5.3-autonomous-ready.png)
![真实修订成果](screenshots/p5.3-revised-artifact.png)

## 用户插话、资料修订与暂停恢复

第二目标 `ecf8619d-6edb-4388-af16-ca8adb2d6535`，标题“上线核对单 · 插话与恢复验证”。创建后自主分工，研究员真实调用期间通过 Studio 暂停。进程结果 `cancelled=true`、`closeConfirmed=true`、`processGroupGone=true`。

暂停期间实际完成：

1. @研究员发送补充意见，关联当前任务；消息保持 queued，没有绕过暂停启动调用。
2. 增加目标硬约束，再将维护上限从 2 小时修订为 1 小时；v1 保留为 superseded，v2 为当前版本。保留“愿意接受 4 小时维护”的候选意见，并明确它不构成放宽授权。
3. 提供精确本地资料路径；工作区外路径被明确拒绝。将同一合成文件放入本工作区 `reference/cloud.md` 后登记成功，暂停期间请求保持 pending。
4. 重启服务，Studio 仍显示暂停、调用数保持 3；只有点击“继续目标”后才恢复。
5. 资料读取完成，实际读取时间 `2026-11-02T09:04:31.750Z`，374 bytes，hash `c1e6c4f9aef75e168982dd23261acfceb1052e129e2138c9aba9636922a5ce45`；Studio 可直接查看正文、时间与 hash。

暂停前冻结快照在资料修订、重启后逐字段一致。证据 `.agentmesh/p5.3-paused-real.json`、`p5.3-resumed-checks.json`。冲突意见的 UI 实测验证并列保留与硬约束优先；机器 `conflictsWith` 关系由自动化第三场景另行验证。

![重启后保持暂停](screenshots/p5.3-paused-after-restart.png)
![实际资料读取证据](screenshots/p5.3-material-trace.png)

## 异常退出与显式核对

恢复调用期间对测试服务进程执行 SIGKILL，随后启动新服务。运行时停止旧进程组，将研究员 execute 和复核员 consult 标为 interrupted，不自动重放。另一主持回合在退出前已正常完成，保留成功状态。

两条中断记录均无 protocol 结果、无 action.* 已提交回执、无新成果。Studio 显示“中断待核对 2”；分别填入已核实依据并选择继续，保留旧记录、产生新回合并重新计入预算。证据 `.agentmesh/p5.3-before-crash.json`、`p5.3-after-crash.json`、`p5.3-interrupted-real.json`、`p5.3-resumed-checks.json`。

![中断不会静默重放](screenshots/p5.3-interrupted.png)

恢复后，成员继续完成初稿、独立 `revise`、作者修订、独立 `pass` 和主持汇总。共 19 次真实调用：15 succeeded、1 用户暂停 cancelled、2 故障注入 interrupted（均已显式核对 continue）、1 rejected。失败回合是研究员在 consult 中尝试 `artifact.submit`，运行时按执行回合权限拒绝，未保存该成果；后来正常 execute 提交第二版，没有放宽权限或重放失败动作。

最终版本 `2c7ba0be-bb61-4d20-93f5-1a64f3ec0eeb`，hash `8d1b5eb48b198885ab6de2d5b2beb7e458b154182b1f204386245a9f659ae436`；复核确认 299 字，保留 150 元预算、2 天上线、维护含备份 1 小时的约束，未知费用/责任仍标未知，4 小时意见明确未采纳。通过 Studio 选择交付项并采纳该版本后，目标变为 completed，团队回到空闲，历史目标和两个成果版本仍可查看。

最终只读事实导出 `.agentmesh/p5.3-final-real.json` 同时包含两个完成目标、各自真实回合/动作/复核。`node .agentmesh/p5-final-evidence.mjs` 验证两个目标 completed、无运行中回合、所有 succeeded 调用的退出/进程组/禁用工具/禁用 MCP/cwd 证据，以及两条 interrupted 的显式恢复记录。

![恢复后完成交付，团队与历史保留](screenshots/p5.3-recovered-complete.png)
