# Preset TOML（已移除）

独立 Preset 资源、命令、HTTP 路由、Studio 页面和运行时注册表已移除。

旧文件不再迁移或转换。升级前由用户删除旧 AgentMesh 本机数据，之后以空状态重新创建 Workflow。
运行时不加载旧路径，不提供别名、双写或双协议兼容。

Runtime schema_version is 1 and packet schema_version is 2.

```toml
# Preset TOML is retired. Use a complete Workflow TOML instead.
```
