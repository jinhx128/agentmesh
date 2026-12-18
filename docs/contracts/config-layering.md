# 配置分层（当前）

用户、项目和显式 `--config` 层继续支持 Agents、MCP、context policy、review/release policy、
run defaults、execution policy、模型别名和能力配置。项目层仍不能保存用户级 review/release policy。

工作流分工与替补属于 Workflow，不再接受 `workflow_defaults`、`default_stage_agents` 或全局
`fallback` 作为运行入口。`review_policy` 和 `release_policy` 按当前工作流 ID 及受控来源工作；
运行时不得静默扩大或缩小其作用域。旧配置不迁移，升级前直接删除旧本机运行数据，新版运行时拒绝旧字段。

配置来源、权限和相对路径仍遵循原有分层边界。升级后的配置只保留新契约，用户变更必须在切换前
由安装器备份并完成等价性检查。

Runtime schema_version is 1 and packet schema_version is 2.
