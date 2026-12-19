# 2.0.0 Token 优化基线

基线提交 `2c5d7ad`，版本 `2.0.0`。本文件保存实施前可用于对照的契约事实，不把旧实验结果当作新版本的收益证明。

## 已验证契约

- CLI Call JSON 的 `schema_version` 为 2；回包包含 `call_id`、`status`、`result_status`、`exit_code`、`output` 与 stderr 摘要。
- Call 记录 schema 为 2，`tokens_in`、`tokens_out` 和 `cost_estimate_usd` 初始为空。完成直接调用时 2.0 不写用量。
- Runtime 协议版本为 1，数据版本为 2；SDK 与 Runtime 对常规执行要求两值分别相等。
- SDK 的 `ExecutionCommand` 在基线上仍包含已移除的 `flow.*`、`packet.*` 和裸 `run`；Runtime worker 使用 `run.create`、`run.dispatch`、`run.retry`、`run.resume`、`run.attach`、`run.prompt`、`run.status`、`run.events`、`run.validate`、`run.artifacts`。
- 已移除的 `flow`、`packet`、`preset` 命令返回退出码 2。Run 产物位于私有 authority，`run read` 通过 SDK artifact 读取。
- Run 创建只冻结任务和节点。普通节点、失败、重试、替补和多人汇总分别产生实际尝试；review 与 verify 的本地归集不产生模型调用。

## 适配器用量来源

| 适配器 | 已验证来源 | 2.0 缺口 |
|---|---|---|
| Codex CLI | JSONL `item.completed` 最终文本、`turn.completed.usage` | 普通直接调用不请求 JSON；未写回记录 |
| Claude Code | stream-json `assistant.message.usage`、最终 `result.result` | 普通直接调用不请求结构化输出；多步轮次未接入普通 Call |
| OpenCode CLI | 会话夹具可解析 `step_start`、`text`、`step_finish` | 普通直接调用的用量字段未实测，保持未知 |
| Antigravity CLI | 会话夹具可解析 init/result | 普通直接调用没有已验证用量，保持未知 |
| command / 插件 | 由所配置程序决定 | 不解析任意文本，不按 stdout 长度估算 |

`prompt_bytes` 和 `context_bytes` 是 UTF-8 字节，不是 Token。累计输入、单次上下文峰值与缓存读取是不同口径，缓存分量不得再次加进累计输入。

## 复现命令

```sh
npm run build:node
node scripts/run-node-tests.mjs dist-node/tests-node/call-history.test.js
node scripts/run-node-tests.mjs dist-node/tests-node/client-cli-protocol.test.js
node scripts/run-node-tests.mjs dist-node/tests-node/workflow-simplification.test.js
node scripts/run-node-tests.mjs dist-node/tests-node/conversation-token-baseline.test.js
```

基线只用于差异核对；最终收益仍须按主计划第 6 节独立测量。
