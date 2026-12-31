# AgentMesh 配置 TOML（当前）

`schema_version = 1`。配置层只保存 Agents、MCP、context policy、run defaults、execution policy、
模型别名、能力配置及 review/release policy。配置层顺序为：用户配置 `~/.config/agentmesh/config.toml`
→ 显式 overlay（`--config` 或 `AGENTMESH_CONFIG`）；不再自动读取仓库内的 `.agentmesh/config.toml`
或 `agentmesh.toml`。`review_policy`、`release_policy` 和 `capability_profiles` 只能通过显式 overlay 设置。

`[run_defaults]` 仅支持 `adapter_timeout_secs`（1–3600 秒），作为新建 Run 单次调用 Agent 的后备默认值。
`[execution_policy]` 的 `max_fanout_concurrency` 范围为 1–10，默认 3；已移除 `max_adapter_timeout_secs`、`max_dispatch_timeout_secs`；`[run_defaults]` 已移除
`dispatch_timeout_secs`、`event_page_size`。旧键会直接报错并提示替代写法。

工作流阶段、人员、要求和替补属于 Workflow TOML。运行时拒绝 `workflow_defaults`、
`default_stage_agents` 和全局 `fallback`，旧配置不再迁移；升级前删除旧 AgentMesh 本机数据，升级后重新配置。
`[rooms]` 配置节已移除（Team/Room 命令已停用）；`capability_profiles.<id>.required_capabilities`
已移除，旧键会按未知键报错。
`review_policy.<id>` 与 `release_policy.<id>` 的 ID 可以是 Workflow ID，也可以是以 `@verify`、
`@reproduce` 或 `@handoff` 限定要求组合的键；运行时按实际要求取并集并冻结来源。

Agent 凭据、Provider 登录态、Cookie 和原生会话 ID 不属于配置。未知节和未知键拒绝，不静默忽略。

Runtime schema_version is 1 and packet schema_version is 2.

```toml
schema_version = 1
[run_defaults]
adapter_timeout_secs = 300
```
