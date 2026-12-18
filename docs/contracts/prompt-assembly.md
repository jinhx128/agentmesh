# 提示生成（当前）

`run prompt <run> --node <node>` 只生成指令，不完成节点、不启动模型。提示包含请求、冻结分工、
前置证据、阶段契约与 Run 保存的 `workflow_requirements`。`reproduce` 提示计划记录复现证据或
不可复现原因、执行记录根因和回归结果；`handoff` 提示保留当前状态、文件范围、已验与未验项、
风险和下一步；`verify` 提示列检查、失败、跳过与残余风险。

提示是工作指引，不替代程序门禁。验证报告缺失或为空、前置节点未完成、权限或执行策略禁止等
均由提交路径拒绝。

Runtime schema_version is 1 and packet schema_version is 2.
