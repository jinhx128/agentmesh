# Workflow TOML（当前）

工作流是唯一可复用配置资源。内置定义由 `@agentmesh/core` 提供，用户文件位于
`~/.config/agentmesh/workflows/<id>.toml`。旧 Preset 不参与运行时解析。

| 字段 | 规则 |
|---|---|
| `schema_version`, `workflow_recipe_version` | 都为 `1` |
| `compatible_packet_schema_versions` | `[2]` |
| `stages` | 有序基础阶段，展开后 1–15 个节点；重复节点由 Core 派生 ID |
| `description`, `when_to_use`, `packet_artifacts`, `quality_gates` | 说明与交付约束；每个阶段必须有规范证据文件 |
| `requirements` | 当前保存的 `reproduce`、`verify`、`handoff` 集合 |
| `supported_requirements` | 允许组合的要求；`verify` 必须支持真实插入验证节点 |
| `enforced_requirements` | 受保护的强制要求，不得通过更新删除 |
| `release_gate` | 冻结的发布属性，启用后必须走发布证据与最终结论校验 |
| `review_session_mode` | `auto`、`interactive_continuous` 或 `independent`；正式审查不可被降到非独立 |
| `assignments` | `[assignments]` 表，键是实际节点 ID，值是有序 Agent ID；`current` 独占节点 |
| `failure_policy`, `fallback` | 保存的节点失败与替补策略；不继承运行时全局默认 |

`--assign` 的本次值整节点替换保存值。强制审查要求之后取并集。草稿可以缺人，创建任务时必须
解析所有节点。验证、复现和交接不是独立工作流；复现与交接增加证据要求，验证在执行之后、
审查之前插入一个节点。内置流程只读，修改时创建具名完整工作流，不保存相对内置定义的差异层。

Schema 校验由 Core 的统一校验器完成，Runtime 和 SDK 共用。未知字段、未知节点、重复 Agent、
不支持的组合、损坏 TOML 和错误版本明确失败。旧 `workflow_defaults` 不在这里叠加。

从旧版强制升级不保留旧 Workflow、Preset 或历史任务。用户删除旧 AgentMesh 本机数据后，以空状态创建新定义。

Runtime schema_version is 1 and packet schema_version is 2.

```toml
schema_version = 1
workflow_recipe_version = 1
compatible_packet_schema_versions = [2]
name = "Custom"
stages = ["plan", "decide"]
description = "Plan and decide."
when_to_use = ["Planning"]
packet_artifacts = ["request.md", "plan.md", "decision.md"]
quality_gates = ["Record a decision"]
```
