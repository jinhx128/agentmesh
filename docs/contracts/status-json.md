# Run 状态 JSON（当前）

`run status --json` 返回 packet schema v2 的冻结快照。关键字段包括：

- `run_id`、`workflow`、`run_status`、`current_stage`
- 有序 `stage_nodes`（权威节点）与从节点派生的 `stages`
- `stage_assignments`、`stage_status`、`stage_timing`、`stage_attempts`、`stage_invocations`
- `workflow_requirements`、`workflow_release_gate`、`resolved_review_release_policy`
- `release_verdict`（发布流程）和 `workflow_source`（临时定义）

节点 ID 是精确操作键，例如 `review_2`。读取和恢复不重新执行节点，也不按当前工作流重算节点或
人员。旧 Run 不迁移并在升级前随本机运行数据删除；新版只读取新契约任务。

Runtime schema_version is 1 and packet schema_version is 2.
