# AgentMesh 配置 TOML（当前）

`schema_version = 1`。配置层只保存 Agents、MCP、context policy、run defaults、execution policy、
模型别名、能力配置及 review/release policy。用户、项目和显式层的优先级保持不变。

工作流阶段、人员、要求和替补属于 Workflow TOML。运行时拒绝 `workflow_defaults`、
`default_stage_agents` 和全局 `fallback`，旧配置不再迁移；升级前删除旧 AgentMesh 本机数据，升级后重新配置。
`review_policy.<id>` 与 `release_policy.<id>` 的 ID 可以是 Workflow ID，也可以是以 `@verify`、
`@reproduce` 或 `@handoff` 限定要求组合的键；运行时按实际要求取并集并冻结来源。

Agent 凭据、Provider 登录态、Cookie 和原生会话 ID 不属于配置。未知节和未知键拒绝，不静默忽略。

Runtime schema_version is 1 and packet schema_version is 2.

```toml
schema_version = 1
[run_defaults]
retry_attempts = 1
```
