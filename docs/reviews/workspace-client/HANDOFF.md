# 新会话接续断点

更新于 2026-11-09。用户授权持续按 plan.md 实施到计划完成，不要每完成小点就结束回复；逐点验证、记录和中文提交，不自动发布或推送。

用户最新硬约束：全量只在最终P6.1跑；局部修复只跑关联用例，阶段Z也不自动跑全量。执行以plan.md第9.2条为准，时间与token成本必须控制。

- 工作树：`/Users/zz/.codex/worktrees/collaboration-rooms/agentmesh`
- 分支：`codex/collaboration-rooms`
- 唯一计划：[plan.md](../../../plan.md)。Codex/OpenCode会话成员扩展与成员配置精简均已完成定向验证；源码结论仍为 `ready`，唯一后续动作是用户在已更新的隔离 App 中试用成员配置与 Codex/OpenCode并反馈。Cursor Agent与Antigravity CLI按用户要求暂缓。全量未因本次局部扩展重跑，只有用户明确要求最终全量时执行。P5.Z 原生拖拽、OS 中文组合态和连续录像保留为未验收门禁，不得把 fixture 或截图当通过。
- P2.1 提交：`35f35fd`。P2.2 为本交接文件所在提交，可用 `git log -1 --oneline -- docs/reviews/workspace-client/P2.2.md` 查找。
- P2.3 完成证据：[P2.3.md](P2.3.md)。完整1494通过/1平台跳过，自审收口后151项组合通过；新API、持久回执/SSE、重启冻结、外置packet、结构化取消、SDK tarball边界已落地。产品仍 `not_ready`，P2后续收尾见下一条。
- P2.Z完成：[P2.Z.md](P2.Z.md)。原生/CLI重演、Rust10项与阶段188项通过；最后边界修复只跑3个关联场景。Opus5最后复核workflow-20261106231838成功LGTM，接受项全闭合；阶段门禁已关闭，产品仍not_ready，下一步P3.1。

## 本地安装复验

2026-11-08 用户试用隔离 App 时发现普通新会话首条中文消息失败。根因是执行器把部分历史邀请所需的隔离证据误作所有普通回合的前置条件；这破坏了计划中“探针失败只禁用部分历史邀请”的边界，并让已通过工具/模型/provider准备校验的 Claude Code 会话无法执行。修复后历史邀请门禁不变，普通回合仍执行 provider准备校验。关联回归 15/15、Node/前端构建与 App 签名校验通过；隔离 App 中原生 UI 收到“修复验证成功。”，旧失败记录保留。详见[P6.Z.md](P6.Z.md)。

## 最新会话删除与视觉收口

2026-11-08 用户要求在临时试用中继续修正会话删除与导航视觉。`delete`已改为永久删除：停止/核对活动或未知执行后，清理会话JSON、Call/Run索引与产物、附件副本、native绑定、invocation证据、activity journal和会话专用Git worktree；用户项目源文件保留。公开UI/CLI/SDK的`restore`入口已移除，确认弹窗使用永久删除语义。会话及工作空间定向回归59/59，Node/前端构建、隔离App签名与重启通过。导航使用大号SVG箭头、独立文件夹/文件图标，右上角文件面板改为图标，命名空间字号高于会话一级并加深整体对比度。用户主动从左侧或运行记录进入因服务重启冻结的会话时，现在会自动安全恢复队列；用户暂停、控制未完成或存在unknown结果时仍保持冻结。定向UI/SDK回归17/17，隔离App原生点击验证通过。新建会话现用成员标签表达单人/多人，右侧＋添加；会话名称位于配置底部。CLI目录显示全部检测工具，但仅Claude Code具备当前已验证的会话执行协议，其余工具明确标灰。工作空间类弹窗已居中，右上文件面板按钮已扩大。定向UI/工具目录回归49/49，隔离App原生交互通过。当前仍无内部门禁下一步，唯一后续是用户继续试用隔离App；全量仍延后到用户要求时运行。

## Codex/OpenCode 会话成员

2026-11-08 用户要求补齐Codex与OpenCode，Cursor Agent和Antigravity CLI暂缓。实现为Codex `exec --json`/`exec resume`和OpenCode `run --format json --session`的受控会话协议：首次回合从provider结构化输出取得原生会话ID并写回私有绑定，后续续聊校验同一ID；Codex配置警告不误判失败，OpenCode支持多step/多文本，而失败、重复、乱序、越界会话ID和无最终文本保持拒绝。工具目录现放行Claude/Codex/OpenCode，后两者可在新会话和邀请中选择；默认仍为Claude。关联定向回归91/91、Node/前端构建通过；真实Codex 0.167.0与OpenCode 1.19.5均完成隔离新会话和同ID续聊。隔离App已更新为独立bundle id、ad-hoc签名并严格校验，原生窗口确认两个新工具可选及Codex模型目录可用。Tauri updater归档未生成，原因是未配置私有签名密钥；未发布、未推送、未替换正式App或全局CLI，也未因本轮局部改动重跑全量。

## 成员配置精简

2026-11-08 用户要求移除收起按钮、点击外部关闭、成员默认名只保留模型名，并将工具/模型/思考强度放在一行。新建和邀请共用的 MemberEditor 已同步调整；职责仍是给模型的分工说明，并增加用途提示。portal 中的下拉选项带专属边界标记，点击选项不会误关配置；关闭重开保留草稿，未选模型时用“成员 1”等占位。Node/前端构建、定向 UI 5/5、`git diff --check`及隔离 App 严格签名校验通过；原生窗口验证三列排布、模型自动命名、外部关闭及配置保留。只更新隔离 App 前端资源并重新 ad-hoc 签名，旧资源备份于 `/Users/zz/.local/share/agentmesh/app-backups/member-config-20261108/frontend`；未跑全量、未改正式安装。完整证据见[P6.Z.md](P6.Z.md)。

2026-11-09 最新界面调整已完成：主 Agent 和可选会话名称合并一行，移至标题说明下方、成员标签上方。构建、新会话定向 2/2、差异检查、隔离 App 严格签名及原生排版核对通过；已更新隔离 App，未跑全量。下一步仍为用户试用，详见[P6.Z.md](P6.Z.md)。

2026-11-09 新会话草稿成员可从标签右侧×删除，至少保留一位，最后一位按钮禁用且状态处理也拒绝清空；删除主成员由第一位剩余成员接替，删除当前标签切到相邻项，其余成员配置与选择身份保留。构建、定向 4/4、差异检查、隔离 App 严格签名通过；原生实测 3→2→1，最后一位不可删除。隔离 App 已更新，用户原有草稿已复原，未发送消息。下一步仍为用户试用，未跑全量，详见[P6.Z.md](P6.Z.md)。

## P5.Z 最新断点

本节为历史断点，当前下一步以本文顶部及 plan.md 为准。

2026-11-08用户已选择继续排障Opus5并保留门禁。最小Opus5/xhigh请求8.2秒成功；24KB流式对照中xhigh于180秒超时、high于41.1秒返回。此前5 Must/4 Should及后续复审发现已核对修复，固定AgentMesh/Opus5实际调用已完成收口；最终相关测试23/23。详见下方最新断点及P5.Z复核记录。

P5.3 提交 `92ed36c`。本轮 P5.Z 修复 Git 变更面板跟随实际 execution root、源仓库身份复验、SDK执行类型、mutation子进程持久进程组许可；最后关联组合13/13，根保留专项及前端类型/构建/边界通过，未跑全量。隔离原生 Git 预览→显式apply→源字节/回执/index/root已核对，见[P5.Z.md](P5.Z.md)。

**唯一下一步 P5.Z 原生门禁缺口处置**：阶段Opus5审查和修复范围收口已完成，见[P5.Z-opus-review.md](P5.Z-opus-review.md)、[P5.Z-opus-followup.md](P5.Z-opus-followup.md)、[P5.Z-opus-close-review.md](P5.Z-opus-close-review.md)及[P5.Z-opus-resolution.md](P5.Z-opus-resolution.md)。最终定向23/23，P5.Z源码和过程验证已保存。真实跨窗文件拖拽、OS中文组合态与连续录像仍未验收；按用户选择保留门禁，不标通过。P4/P5仍not_ready，P6.1全量未运行。

2026-11-08 续接复试仍无法关闭原生门禁：微信输入法虽已列入输入源，隔离App的真实按键只产生拉丁串和“Nihau”候选；Finder跨窗拖拽返回`noWindowsAvailable`；QuickTime调用约5秒后超时且没有录像。草稿已清空，门禁继续`not_ready`；P6.1不启动。细节见[P5.Z.md](P5.Z.md)。

## P5.3 接续记录

2026-11-07：P5.3 已完成。定向9/9通过；真实 Sonnet5 Git 闭环4次调用完成隔离 worktree、受控文件写入/检查、preview/apply，源目录和用户 dirty 保留证据见`/tmp/am-p53-native-git.log`。请求回执、旧 revision 重试、嵌套未跟踪目录和旧 binding epoch 阻断已补齐。详见[P5.3.md](P5.3.md)。唯一下一步 P5.Z。

## 继续前先知道

最新用户授权（2026-11-07）：先完成P5，再P4/P5合并外审。唯一下一步改为P5.Z（P5.UI沿用原logo并改为全员统一消息流，P5.3 Git执行根与显式交付已落地）；P4.Z门禁及未验证的拖拽/IME保留，之前“不得进入P5”由本次授权替代；P5.Z需补P4/P5合并外审。每slice定向验证/自审/中文提交，全量仍仅P6.1。

P4.Z最近断点（2026-11-07）：真实HTTP→分类→成员、NL工作/切主/否定引用及A→B→C→A、B/C并发汇合已验证（9次成员、6次分类，2次超时显式retry，峰值2、同成员串行）。原生已验证选择上传、read/edit、42字节下载、键盘菜单；实际拖拽手势/OS中文组合态没有可靠证据。续传补源hash、NL采纳精确结果确认、等待工作补充唤醒已实现定向验证。Opus5共尝试6次：3次timeout、2次sandbox拒绝context读取而未实际审查、1次直接调用timeout；无可用结论。最终定向21/21、Rust1/1、前端/边界/diff通过。P4.Z保持needs_decision；本条是此前断点，后续用户授权先完成P5并合并外审，现以顶部P5.Z断点为准。

P4.Z进行中：NL/结构化工作停止与恢复、终态总结、取消原目标确认和上传初始化崩溃缺口已修；隔离证据v2真实探针八项通过，旧v1不再授权。接续详情及未完成验收见[P4.Z.md](P4.Z.md)。全量仍只在P6.1；构建完成后才能启动依赖dist-node的实际演练。

Desktop 与 studio CLI 均为认证 UI proxy，只连接共享 runtime，不再启动旧 Room 调度器。新版 workspace/conversation/call/run API 已接入，P3.1已用WorkspaceClient替换旧首页。未知路由/真实资源不存在保留404；不要恢复旧执行路径。

P2.3 的持久队列/回执在同一Conversation事务内提交，服务重启冻结，显式resume校验revision，新发送/CLI启动不解冻；当前尚无实际成员派发。Call/Run记录与请求日志放外置authority，current通过packet read/SDK artifact读取受控正文。安全停止的CLI等待端已返回结构化cancelled/SERVICE_STOPPED/退出130；unknown不伪报成功。SDK已做本地tarball独立构建安装，未公开发布。workspaces旧配置注册命令与新UUID管理的统一在P3.1，真实成员投递、同binding续聊和授权边界在P3/P4联合验收。

P2.2 已处理 Opus 5 的退出死锁、停止失败丢心跳、draining 误报、可见性初值等发现；定向复审超时不算通过。P2.Z最终源码已由Opus 5独立审查及修复复审闭合。固定工具路径/hash见P2.2；本轮再次核对hash一致，a-a9d455aa doctor/auth/non-interactive probe通过。只读review不得换成Opus 5.5或覆盖全局安装。原review packet为workflow-20261106164431。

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
