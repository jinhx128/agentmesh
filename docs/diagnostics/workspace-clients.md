# 工作空间客户端协议

唯一计划、当前阶段和最终门禁见根 `plan.md`。桌面端以工作空间和会话为核心；CLI、SDK 与外部客户端通过认证 loopback runtime 接入同一协议。公共 SDK 尚未发布。

## 本机运行服务

```sh
agentmesh service status --json
agentmesh service start --json
agentmesh workspaces open /absolute/business/project --json
agentmesh conversations create --file /absolute/create.json --request-id create-1 --json
agentmesh conversations send <conversation-id> --workspace-id <workspace-uuid> --text '你好' --request-id send-1 --json
agentmesh conversations events <conversation-id> --workspace-id <workspace-uuid> --after 0 --follow
```

创建 JSON 包含 workspaceId、title、mode（single/team）、primaryParticipantIndex，
以及 participants（profileId/name/responsibility）；团队初始至少两人，单人恰好一人。
发送回执表示已持久接收，不保证成员已完成执行。主 Agent 切换、成员授权和文件权限分别校验。
控制命令 pause/resume/delete 必须带 --expected-revision，先 show/status 获取当前值。
重启会冻结已有队列，单纯 CLI 启动和新发送不解冻；已删除会话永久移除，已取消消息不重跑。

尚未被任何成员回合消费的用户消息支持 `message.edit`（messageId/text）和
`message.cancel`（messageId）。桌面消息下方提供修改和取消入口；CLI 使用
`conversations command --file <command.json> --expected-revision <revision>`，SDK 使用
`client.command(workspaceId, conversationId, command, requestId, revision)`。
修改保留原消息身份、队列位置、接收成员和附件；取消保留记录并不再阻挡后续消息。
以上旧命令在已派发或结果未知时拒绝修改/取消。当前唯一最近公共根通过 `messageRevisionStatus.editable` 给出修订资格；更新的未消费输入会让旧已消费消息失格。`message.revise` 在单个串行事务中校验根、最近性、暂停、unknown、恢复和运行状态，旧目标返回 `MESSAGE_NOT_LATEST`。支持正文/接收人/附件，未消费最近根可原地更新，已消费根停止旧请求并按恢复结果重发；普通草稿独立保留，旧版本和回复可折叠回看，文件、外部动作和原生上下文不自动回退。完整字段、CLI示例、CAS和回执丢失核对见 [消息修订协议](../contracts/message-revisions.md)。

旧版尚未投递的消息可用`message.deliver`明确投递给原成员；旧分类进程运行中或unknown时拒绝，不自动重试。新消息不再做独立模型分类。

## 消息执行与成员协作

`send`与兼容别名`intent.submit`都直接进入接收成员队列。同成员逐条FIFO，工具续跑仍属于原消息；不同成员可并发至启用成员数，跨会话无固定双执行槽。runtime仍执行同根文件写许可、provider session串行和unknown冻结。

`show`的`executions`是消息执行回执，关联`rootMessageId`与接收成员。它保存累计预算（默认8次调用/300000ms）、工具证据和有界委派关系；不自动创建Goal、Task或Deliverable。成员在本轮授权上下文内请求受控工具/委派/复核，子成员必须有自己的文件和历史权限。`state`为active/waiting/paused/completed/failed/cancelled，等待原因是user或budget。

新版多选传 routingVersion:2 和 expectedPrimaryRevision；首轮只交本轮冻结的协调者。关闭全程协调时，单 @ 直接送达，多选非主成员时由首选或指定成员协调；开启时由会话主成员协调。附件与显式引用在提交前验证协调主和所选成员的权限并集；不扩大授权。旧无routing消息保持原义。完整合同与CLI/SDK示例见 [会话协调协议](../contracts/conversation-coordination.md)。

主 Agent 切换需当前会话无未结束请求；primaryChange提供禁用原因。结果未知但可信证据确认全部进程已退出时，request.close 可结束整条请求（结果未核实），保留unknown原证据且不再汇总，不恢复绑定或自动重发；控制必带会话/请求双修订及稳定requestId。CLI为 conversations close，参数 --execution-id 或 --work-item-id、--request-revision、--expected-revision。

单条请求的控制走`execution.control`，包含executionId、action（pause/resume/cancel）、expectedExecutionRevision，并携带会话expectedRevision及稳定requestId。resume不自动增加预算；额度用尽后必须显式传`allowance:{calls:8,durationMs:300000}`，调用和耗时累计值不重置。取消会停止关联子调用并保留已发生的文件变更和证据；unknown必须先核对。CLI示例：

```sh
agentmesh conversations execution <conversation-id> --workspace-id <id> --execution-id <execution-id> --action pause --execution-revision 0 --expected-revision 4 --request-id pause-message-1 --json
# 读取最新修订后，明确增加额度并继续：
agentmesh conversations execution <conversation-id> --workspace-id <id> --execution-id <execution-id> --action resume --execution-revision 1 --expected-revision 5 --add-calls 8 --add-duration-ms 300000 --request-id resume-message-1 --json
```

SDK提供`controlExecution`与`deliverMessage`，或使用相同的`client.command`合同。旧WorkItem仅由已有结构化接口维护，作为历史兼容保留，不为新消息建立第二份状态。

GUI、CLI、SDK 的同 requestId/同内容返回原回执，改变内容复用 ID 返回冲突。
SSE 与分页共享 sequence 游标；断线后从最后处理的 sequence 补读，连接恢复不重放写请求。
当前普通会话写入有32MiB上限，所有普通命令均预留恢复空间；恢复/删除另有1MiB固定余量，
已冻结队列不会因反复重启累积冻结事件。到限拒绝新增普通写入并返回
CONVERSATION_LIMIT_REACHED，保留已有历史，需另建会话。show默认返回最近20条消息，
list返回摘要，完整事件通过分页/SSE读取；不会静默裁剪回执或授权历史。
固定规模吞吐/内存由最终门禁记录；全文件事务实现不宣称无限历史或恒定写入开销。

Desktop 和 `agentmesh studio` 均为认证代理。关闭 Desktop 窗口或退出应用时，若有会话正在调用成员或排队待投递，先弹窗确认，确认后对这些会话执行暂停（`POST /api/v1/conversations/pause-busy`，列表为 `GET /api/v1/conversations?view=busy`），再断开该窗口的租约；CLI 的 call / run 继续执行。断开租约后向后端请求短时空闲停服（`POST /api/v1/service/idle-shutdown`）：只有无其他客户端、无进行中请求且无进行中/待核对工作时才生效，约 3 秒确认期内出现新的 CLI 请求或客户端租约会自动取消停服；有工作时共享服务继续运行，任务完成后无工作且空闲 5 分钟自动退出。页面 3 秒内未响应或服务无法回答时直接退出；停止共享服务需要在「运行记录 → 恢复中心 → 后台服务」显式确认（确认前展示跨工作空间影响），或运行 `agentmesh service stop`（直接停止，不预览影响）。关闭浏览器中的 Studio 页面只断开界面。未知进程或结果保留 owner。已确认停止的 CLI 等待端返回
`{"status":"cancelled","code":"SERVICE_STOPPED"}`，退出码130。

## 独立调用与工作流

原有 call/run/flow 配方、消费者 calls mark/select、current prompt/attach 继续保留。
新版受管正文、事件和控制 packet 在 `~/.local/share/agentmesh/client-v1/activity/<workspace UUID>`，
业务根只存显式项目配置，不生成新 `.agentmesh/runs` 或 `.agentmesh/calls`。

可在 call/run/flow 命令传 --request-id，重试先返回原结果；结果丢失保留 unknown，禁止重复执行。
--conversation-id 必须显式传入并与当前工作空间匹配；未传保持独立，不猜最近会话。
WorkItem只在历史兼容结构化接口中创建；新消息不会创建它。不存在的 --work-item-id 会拒绝，不猜最近工作项。

```sh
agentmesh flow prompt <run-id> --stage plan
agentmesh packet read <run-id> --workspace-id <workspace-uuid> --path context.md
agentmesh flow attach <run-id> --stage plan --file /absolute/result.md
agentmesh flow status <run-id> --json
```

输出 `agentmesh-artifact:` 是受控引用；通过 packet read/SDK artifact 获取有界正文，不能直接当磁盘路径。
旧 packet 路径拒绝为 UNSUPPORTED_DATA_VERSION；rooms 命令退出2/REMOVED_COMMAND，不读写旧记录。

## 消息未发送时，怎样继续原工具会话

- 提示「原会话暂时无法核实」：这条消息尚未投递。点「检查并继续原会话」会先只读查询；工具仍不能核实时不会增加尝试或重新排队。核对通过后只重试这条已确认未启动的消息。
- 提示「配置不匹配」：不等于线程丢失。普通 Codex 会话在旧摘要仍匹配时，成功续聊可自动补齐可验证的原线程、服务与凭据证明。旧摘要已经不匹配、也没有历史路由证明时，需在失败消息处核对当前服务和账号并确认。已证实换了服务、凭据或线程的情况不自动放行。
- Claude Code、OpenCode 普通会话可在同一路径的配置文件被原样重新保存后继续。旧版绑定仍需先按旧摘要核对一次，才能按新规则判断。改变有效配置、修改历史授权或实际删除原生线程是不同问题；不会为这几种情况自动换线程或重放结果未知的消息。

## SDK 与数据

公共入口与安装方式见 `packages/sdk/README.public.md`。本地 tarball 名为
`@jinhx128/agentmesh-sdk`，未公开发布；Node >=22 ESM，无内部私包依赖。
发现默认 read scope；写操作显式申请 service scope。仅同用户、owner-only 元数据和 literal loopback；
实例、epoch、协议与数据版本不合则拒绝，不另启 owner。当前数据版本为 2（1.0.3 起）；1.0.2 及更早为 1。版本不一致时先停掉旧后台服务（旧版 App 或用同版本 CLI `agentmesh service stop`），再升级并重开；旧服务空闲 5 分钟也会自行退出。`agentmesh service stop` 可以停止版本不一致的 owner（停止前仍校验进程身份）；桌面端遇到不一致的常驻服务时会打开提示页，而不是留一个空白窗口。

默认新 authority 为 client-v1，服务发现为 runtime-v1，审查会话为 review-v1。绝对路径 `AGENTMESH_HOME` 可统一隔离这些用户状态；显式 runtime/data 参数优先。
不兼容或迁移旧数据，也不自动删除。备份覆盖新会话/索引/完成活动数据；prepared/unknown
先核对，不能通过备份/恢复重放副作用。provider 私有历史与认证不纳入备份承诺。
正式安装替换、发布和推送均未执行。
