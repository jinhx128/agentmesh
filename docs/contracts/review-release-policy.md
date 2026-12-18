# 审查与发布策略（当前）

正式 Review Gate 和 Release Check 通过 `review_session_mode = "independent"` 冻结审查模式。策略位于 `review_policy` 和 `release_policy`。`--require` 与保存要求取并集，
受保护来源可以加严要求，不能通过复制、导入或编辑降级。必需审查员和人工门禁独立校验，不能
被节点分工覆盖。

Release Check 标识由冻结的 `workflow_release_gate` 属性传播，不依赖名称或单个内置 ID。
发布任务汇总证据并校验 `decide` 中唯一、非代码块的 `Verdict: ready|not_ready|needs_decision`。
缺少、重复或非法结论使任务失败；合法 `not_ready` 表示检查完成但禁止发布。

Runtime schema_version is 1 and packet schema_version is 2.
