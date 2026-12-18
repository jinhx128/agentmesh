# 验证节点（当前）

`--require verify` 仅在支持的 Workflow 上生效。执行顺序为 plan → execute → verify → review → decide；重复要求只插入一次，节点由统一的阶段派生规则编号。复现和交接要求不增加节点。

验证人必须提交非空 `verification.md`（重复节点使用规范后缀）。报告列命令或证据、结果、失败、
跳过项和残余风险。缺失或空报告不能完成验证节点，审查启动前再次检查规范报告。报告存在不表示
检查通过；失败项须显式处理。是否需要验证人与执行人隔离由保存要求或强制策略决定，无法证明
隔离时拒绝执行。恢复旧任务保持原节点，不补插新版验证步骤。

Runtime schema_version is 1 and packet schema_version is 2.
 发布检查仍单独执行，不因验证节点存在而降级。
