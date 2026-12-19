# 2.1.0 P6.Z 最终门禁与回滚演练

## 候选版本

- 版本：`2.1.0`
- 分支：`codex/token-optimization-2.1`
- 候选代码提交：`2852216`（包含 `48b20e2` 的五批真实对照与 P6.1 收尾、`2852216` 的退出提示文案收尾）；最终验收文档随“验证：完成全局 Token 优化验收”提交
- 本轮不执行 npm 发布、远程 push 或本机应用覆盖安装；只完成计划要求的最终验收和发布判断。

## 最终检查结果

| 检查 | 命令 | 结果 |
|---|---|---|
| 完整回归 | `npm test` | 退出码 0；2094 项，2092 通过，2 跳过，0 失败；耗时 809,099.72 ms。日志 `/tmp/agentmesh-p6z-npm-test-r2.log` |
| SDK 构建 | `npm run build:sdk` | 退出码 0；构建本地 `dist-release/sdk` |
| 边界检查 | `npm run check:boundaries` | 退出码 0 |
| CLI 安装烟测 | `npm run cli:install-smoke` | 退出码 0；干净项目安装并运行通过，1 项通过 |
| 桌面发行烟测 | `npm run studio-desktop:package:dev` | 退出码 0；sidecar 校验与 dev 分发烟测通过 |
| 隔离回滚演练 | `/tmp/agentmesh-rollback-drill.py` | 退出码 0；见 [p6z-rollback-drill.json](p6z-rollback-drill.json) |

### 完整回归的失败与修复

第一次完整回归执行 `npm test` 时 2094 项中 1 项失败。失败来自 `studio-ui.test.js` 仍在断言旧文案 `CLI 的 call / run / flow 继续执行`，实际 ManualView 已按 2.1 删除 `flow`。主控同步修正了 `ConversationQuitDialog.tsx` 残留的旧文案与测试断言，提交 `2852216`；先跑 `studio-ui.test.js` 25 项定向通过，再对当前最终代码重新执行一次完整 `npm test`，得到上表的 2092 通过、2 跳过、0 失败结果。跳过项为 `undecodable raw directory names fail closed`（平台目录名行为）与 `a request answered after 310 s still returns its body`（长时间等待用例）。最终回归之后仅再改了 `ConversationQuitDialog.tsx` 的内部注释与验收文档，没有可执行逻辑变化；内部注释清理后重新构建 node 输出并复跑 `studio-ui.test.js` 25 项通过。

## 隔离回滚演练

演练在 `/private/tmp` 下创建独立前缀，并以隔离环境变量 `HOME`、`AGENTMESH_RUNTIME_WORKER=1` 与 `AGENTMESH_RUNTIME_DIRECTORY` 执行。回滚 JSON 只记录命令、工作目录与退出码，不记录环境变量和清理步骤；清理由主控在演练后单独执行。

1. 在仓库执行 `npm pack` 生成 `jinhx128-agentmesh-2.1.0.tgz`，安装到隔离 prefix，`agentmesh --version` 返回 `2.1.0`。
2. 用伪造 OpenCode 夹具执行 `call --json --no-record`，输出 `OK`；用量为 `input_total=14`（含缓存读 3、写 1）、`output_total=7`、`output_reasoning=2`、`context_peak=context_last=14`、`model_requests=1`；费用为 `null` 且 coverage 为 `unknown`。
3. 在同一隔离 prefix 安装已发布的 `@jinhx128/agentmesh@2.0.0` 执行整套降级，`agentmesh --version` 返回 `2.0.0`，再次执行同一夹具调用，退出码 0，输出 `OK`。
4. 临时 prefix 在演练后清理。整个演练未触碰用户本机 AgentMesh 数据或已安装应用。

回滚边界：这是整套包降级演练，不是混合版本并行运行。2.0.0 不读取 2.1.0 的 OpenCode 新增计量字段；用户此前已明确旧数据不用保留。若真实回滚，必须先停服务、确认在途调用结算，再整套替换，禁止 2.0 与 2.1 服务同时写同一数据目录。P4 原生续接、自动推荐、minimal 均未启用，不存在需要单独撤销的绑定数据。

## 范围、跳过项与残余风险

- 五批真实 A/B 仅覆盖 Call 模板对照：两个用户配置 Agent 各 30 次，共 60 次，60/60 成功。Codex A/B 质量均 15/15；OpenCode GLM A/B 均 13/15。没有稳定 Token 或延迟净收益，因此不切换默认模板、不启用自动推荐。
- Run 与团队成员会话没有独立预登记真实 Provider A/B 预算，已按计划默认隔离夹具核对用量聚合、失败重试、跨入口去重和未知值语义，不据此声明真实净收益。
- C/D 直接 Call 续接因 P4 准入未通过关闭；E minimal 未验证；自动推荐缺少独立留出验证。
- Codex 未报告费用；OpenCode `step_finish.cost` 混用 Provider 报价与本地价格表估算且缺少来源和费率版本，保持 unknown；无真实账单和美元节省结论。
- 真实 OpenCode 样本 reasoning 为 0；非零 reasoning 的 `output_total` 由 OpenCode v2.5.1 二进制语义和单测覆盖，尚无真实推理模型样本。
- 完整回归有两项环境/长时用例跳过，已列明，不计为通过。

## 发布判断建议

在 2.1.0 已承诺范围内，代码、文档、真实对照结论、完整回归、安装/打包烟测和整套回滚演练均有可复核证据；未启用能力均明确关闭且不冒充通过。建议判定为 `ready`，发布或推送仍需用户另行授权。

## 最终独立审查

Run `token-v21-release-review`，Opus 5.5 与 DeepSeek Flash 均独立只读复核当前分支与上述证据，结论均为 `ready`，均为 0 Must、0 Should、2 Nit。Nit 为退出对话框内部注释残留 `flows`、演练 JSON 未记录环境变量/清理步骤，以及历史诊断文档保留旧 flow 文案。前两项已在本记录和代码中处理；诊断文档为历史资料，不影响 2.1.0 发布。
