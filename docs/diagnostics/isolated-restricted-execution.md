# 受限 Read/Edit 执行范围

运行时现在提供内部 `prepareRestrictedExecution` / `startRestrictedExecution`。
它们不会自动开放Room软件目标，也不把工具回复当软件验收。

调用者必须明确提供目标目录、配置工作区、settings路径和host授权回调。
目标必须与`.agentmesh`权威目录、所有加载的配置文件、settings、许可登记、
provider可执行文件及调用者附加权威路径分离。父子重叠、软硬链接、特殊文件、
Git管理项及根.agentmesh被拒绝。当前只覆盖普通非Git文件目录；不是任意Git
仓库或shell执行沙箱。

运行时使用真实profile v3证书（24小时有效且身份相同），按共享许可串行：
采集前检查点、消费host授权、冻结意图、运行provider、检查进程退出/最终协议/
工具路径/配置身份、采集后检查点、写结果，最后释放。检查点和结果在配置工作区
保存，不在模型可写目标中。后续调用或内容漂移使旧检查点失效；错误与未知
副作用保留interrupted，需要上层核对，不能自动当作未发生或重复执行。

已实测Claude Code 2.1.310、macOS的受限Read/Edit。Edit新建目录外文件和目录
软链接外文件触发明确拒绝；合法settings env编辑触发明确审批拒绝。仍不开放
Bash、任意检查命令或Write工具，也不把角色名/注册capability标签当权限证明。

边界扫描是合作运行时的保守校验，不对抗同用户进程同时替换配置或逃逸进程组。
前后变化拒绝提交后仍需核对真实副作用。caller必须列出额外外部权威路径。
