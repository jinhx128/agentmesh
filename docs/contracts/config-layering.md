# 配置分层（当前）

配置层只支持用户配置 `~/.config/agentmesh/config.toml` 和显式 `--config` / `AGENTMESH_CONFIG`
overlay；不再自动读取项目目录下的 `.agentmesh/config.toml` 或 `agentmesh.toml`。`review_policy`、
`release_policy` 和 `capability_profiles` 只能写在显式 overlay 中，不能写进用户配置。
`agentmesh init` 只初始化 `.agentmesh/` 目录并维护 `.gitignore`。旧 packet 中的 `project`
来源字段保留为兼容读取值。

工作流分工与替补属于 Workflow，不再接受 `workflow_defaults`、`default_stage_agents` 或全局
`fallback` 作为运行入口。`review_policy` 和 `release_policy` 按当前工作流 ID 及受控来源工作；
运行时不得静默扩大或缩小其作用域。旧配置不迁移，升级前直接删除旧本机运行数据，新版运行时拒绝旧字段。

配置来源、权限和相对路径仍遵循原有分层边界。升级后的配置只保留新契约，用户变更必须在切换前
由安装器备份并完成等价性检查。

Runtime schema_version is 1 and packet schema_version is 2.
