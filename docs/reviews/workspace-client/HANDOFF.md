# 新会话接续断点

更新于 2026-11-06。用户明确要求：完成 P2.2、标记并提交后停止，由用户另开会话继续。不要自动开始 P2.3。

- 工作树：`/Users/zz/.codex/worktrees/collaboration-rooms/agentmesh`
- 分支：`codex/collaboration-rooms`
- 唯一计划：[plan.md](../../../plan.md)，唯一下一步 **P2.3**。
- P2.1 提交：`35f35fd`。P2.2 为本交接文件所在提交，可用 `git log -1 --oneline -- docs/reviews/workspace-client/P2.2.md` 查找。
- 完成证据和局限：[P2.2.md](P2.2.md)。65 项组合、7 项分发、10 项 Rust 测试通过，隔离原生窗口/活动进程生命周期实测通过；产品仍 `not_ready`，P2 阶段门禁未关闭。

## 继续前先知道

Desktop 现已是认证 UI proxy，只连接共享 runtime，不再启动旧 Room 调度器。业务 API 尚未接入，旧首页报 503 是已记录的阶段中间态。不要为消除错误恢复旧执行路径。

P2.3 需要实现新版 conversation API/SDK/CLI、统一请求幂等和 SSE 恢复、独立 Call/Run 和外置 packet、旧 rooms 命令退出、SDK 公共构建边界。接入持久新会话队列时，补齐“服务重启冻结、显式恢复、单纯 CLI 启动不得解冻”的行为；不能用本次连接重试当作已恢复业务队列。代理 404→503 过渡逻辑也必须收敛，真实资源不存在要保留 404。安全停止后的 CLI 取消回执尚无结构化协议，本次实测等待端为 `fetch failed`。

P2.2 已处理 Opus 5 的退出死锁、停止失败丢心跳、draining 误报、可见性初值等发现；定向复审超时不算通过。P2.Z 用 Opus 5 审最终源码，不能把阶段门禁提前勾选。只读 review 通过固定已安装 AgentMesh 0.3.5 编排，不覆盖全局审查工具。原 review packet 为 `workflow-20261106164431`，源码审查/决策细节在 P2.2 日志。

## 已确认的产品约束

- 桌面可独立安装使用；终端用途另装 CLI，其他编码客户端可另装 Skill。SDK 尚未公开发布，计划包名 `@jinhx128/agentmesh-sdk`。
- 会话创建可单人或多人，之后可增员；没有 Team 模板实体。每个会话有可切换的主 Agent。
- 成员选择 CLI 工具 → 模型 → 思考强度，无全局预注册前置；工具固定，模型/强度在下一安全回合按 revision 生效。
- 会话可发送文件并按成员授只读/编辑权限；邀请不隐式扩大历史和附件权限。
- Git 只发现工作空间根和直接子项目根；没有 Git 时暂不实现非 Git 差异。
- 不兼容或迁移旧业务数据，但也不自动删除用户旧数据。
- 不覆盖 `/Applications/AgentMesh.app`、全局 CLI，不发布、不推送；安装演练用独立临时 prefix/App/数据目录。
- Node 构建删除 dist-node；原生打包前依次完成 Node、前端和 sidecar 资源准备，避免并行构建互相删除产物。

本文件仅作交接索引，任务状态与验收要求以 plan.md 为准。
