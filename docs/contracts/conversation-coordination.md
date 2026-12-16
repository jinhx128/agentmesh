# 会话协调协议（P10）

会话 GET 的 `capabilities.routingVersions` 声明支持的消息路由版本。新消息可提供 `routingVersion: 2` 和 `expectedPrimaryRevision`。多成员必须显式提供这两个字段，由接收事务冻结这一轮的协调者。CLI/SDK 不自动读取一个新的主修订来替代调用者已经看到的主 Agent。

新会话的 `primaryCoordination` 默认为 true，创建时可关闭。已有会话缺少该设置时按关闭处理。`coordination.set` 命令带上 `enabled` 与会话预期修订，设置只影响之后提交的消息。开启时只选 B 也会由主 Agent 协调 B。关闭时，单条 `@B @C` 由第一个收件人 B 协调；也可传 `coordinatorParticipantId: C` 显式指定 C。协调者参与工作，只能向同轮已选成员分工，最后汇总。两条单独的 `@B` 和 `@C` 仍各自直达，可并行。选中主 Agent 及其他成员或 @所有人 则由主 Agent 协调。留空或只选主 Agent，均由主 Agent 接收。发送及修改重发可带 `expectedPrimaryCoordination`，预览与实际设置不同时返回 409 `COORDINATION_SETTING_CHANGED`。

多选提交缺版本返回 409 `COORDINATION_CLIENT_UPGRADE_REQUIRED`，缺预期主修订返回 400 `PRIMARY_REVISION_REQUIRED`，主修订变化返回 409 `PRIMARY_REVISION_CONFLICT`。相同 requestId 和相同命令先重放原回执；不产生第二条请求。

桌面新建会话的首条消息显式选择全部启用成员，首条附件默认给这些成员只读权限；多人时仍由主 Agent 唯一协调。已有会话未指定接收人时仍默认主 Agent，CLI/SDK 省略 participantIds 的合同不变。

持久消息 `routing.version=2`，`mode=direct|coordinated`；协调模式还存冻结的 `coordinatorParticipantId` 和来源 `primary | first_selected | explicit`。`addressedParticipantIds` 是用户选择，`effectiveParticipantIds` 是首轮实际接收人。协调消息首轮只交冻结的协调者；直接发送时每位收件人各有一份投递和独立执行记录。v1 客户端仍遵循 v1 合同（关闭全程协调且多选非主成员时各自直发），不静默改变已有调用方行为。没有 routing 的旧消息保持原寻址、队列和读取语义，不重新解释。

附件与显式 `inputMessageIds` 在接受前校验协调者和所有选中成员的权限，包含附件父来源和递归消息来源；不能借多选扩大授权。编辑未执行消息保留冻结路由及显式来源。

v2 部分失败后重试沿用原轮协调者和实际可见的未完成分工，不因会话设置变化改派；协调者已退出则提示重新选择并另发新消息。v1 保留原“让主 Agent 重试”的合同。

成员的原生路由配置无法读取或解析时，本轮在发送前失败（`PROVIDER_ROUTE_CONFIG_UNREADABLE`，未启动、可重试），配置恢复后可沿用原消息和冻结的协调者重试。可读路由与绑定不一致时默认拒绝：同一服务地址和账号下只更换凭据或配置文件键顺序变化，会继续原会话；服务地址、账号或模型变化需恢复原配置，或会话打开 `rebindOnRouteChange`（命令 `rebind.set`，默认关闭）后继续（工具本身仍不可变）。显式换新成员会话仍走 replacement epoch。

CLI 示例（成员参数按顺序，可重复；关闭全程协调时可用 `--coordinator-id C` 指定已选协调者）：

```sh
agentmesh conversations show CONVERSATION --workspace-id WORKSPACE --json
agentmesh conversations send CONVERSATION --workspace-id WORKSPACE --text '协作分析' --participant-id B --participant-id C --expected-primary-revision 3
```

SDK 保留现有参数顺序，新增末尾 options：

```ts
client.send(workspaceId, conversationId, text, requestId, [b, c], {
  routingVersion: 2, expectedPrimaryRevision: 3,
});
client.submitIntent(workspaceId, conversationId, text, requestId, [b, c], conversationRevision, {
  routingVersion: 2, expectedPrimaryRevision: 3,
});
```

协调消息只有本轮冻结的协调者 可以分工/返工/汇总，子成员及复核者限选中成员，禁止自委派、子再委派或跨根等待环。每个成员独立 FIFO 与原生 session 互斥；协调者等子成员/用户/预算或暂停时保留本根逻辑队首，不占活动进程槽。独立子失败不提前结束其他分支；全部确认退出后，若存在失败步骤且还有预算，协调者先得到一次有界处置回合：可用 `task.rework` 改派（带 `expectedTaskRevision`，`ownerParticipantId` 可指定自己接手，这是“禁止自委派”的唯一窄例外），或说明缺口；每个失败步骤每轮最多处置一次。处置后仍未解决或没有预算时再主总结，部分失败根记 failed。主失败/用户取消则停止关联子，unknown 保留、终态 fence 旧动作。默认总预算8次/累计5分钟含读取续跑与汇总，额度不足显式追加或取消。

等待用户补充时，可在原请求旁输入文字后继续，或通过 execution.control 的 action:resume 与可选 text 提交。文字作为公开消息加入原 execution，仍排在原根位置、保留因果及历史授权，不另建根或读取后发请求；requestId/双修订避免重复提交。CLI execution --action resume --text '补充内容' 与 SDK 同合同；非等待用户状态拒绝附带 text。runtime停止引起的取消保留暂停与续跑步骤，重启仍冻结，显式恢复后继续原请求，不记为成员失败。

主实际运行时按 native session/epoch 账本补未读获准消息和来源可证明的状态，成功才 ack；失败/取消/unknown 不 ack。消息及状态共用128KiB/100条，状态最多32根/16KiB。当前根限制因果上界，允许先前请求迟到回复，不穿越后发请求/控制；无法重建旧状态标记不可确定，不泄露隐藏数量/全局序号。contextRead 是现有 JSON 动作中的只读工具：messageIds 或 latest/cursor，由 runtime 绑定成员/turn/session/epoch/root，opaque 游标每页最多50条、保守48KiB（低于64KiB上限），仍计入回合总限和1000来源限制。

primary.set 与入队/冻结共享会话事务，expectedPrimaryRevision 校验后同主 no-op，不重复事件。primaryChange 投影给出 allowed 和受控 reasons/messageId；409 PRIMARY_CHANGE_BUSY 表示当前会话有未结束请求，包括队列、待选择、活/unknown回执、execution暂停/预算等待/pending及旧work。只冻结空队列、已确认终态失败或其他会话忙不阻塞。移除主接替、slash、SDK/CLI、旧分类控制共用守卫。

request.close 结束整条根请求，字段为 executionId 或 workItemId（二选一）、expectedRequestRevision，外层必须 expectedRevision 和稳定 requestId。只在可信证据确认全部关联进程退出时允许；缺失/活进程/身份不匹配/孤立unknown均409 REQUEST_EXIT_UNCONFIRMED。保留原 turn/delivery/attempt 未知事实、已有结果和副作用，取消未启动项及edge/task，fence迟到动作，不 ack、不解冻、不重发、不恢复native绑定，也不再汇总。requestClosures 给出客户端可操作投影。例：

```sh
agentmesh conversations close CONVERSATION --workspace-id WORKSPACE --execution-id EXECUTION --request-revision 3 --expected-revision 12 --request-id end-unverified-1 --json
```

SDK 同样通过 client.command 使用 request.close。实现与片内证据见 P10.1–P10.5；集中外审、最终全量及独立残余门禁以根 plan.md 为准。SDK 仅本地独立打包安装验证，不表示公开发布。
