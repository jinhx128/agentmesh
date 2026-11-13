# 会话协调协议（P10，实施中）

会话 GET 的 `capabilities.routingVersions` 声明支持的消息路由版本。新消息可提供 `routingVersion: 1` 和 `expectedPrimaryRevision`。单成员直达；多成员必须显式提供这两个字段，由接收事务冻结当时主 Agent。CLI/SDK 不自动读取一个新的主修订来替代调用者已经看到的主 Agent。

多选提交缺版本返回 409 `COORDINATION_CLIENT_UPGRADE_REQUIRED`，缺预期主修订返回 400 `PRIMARY_REVISION_REQUIRED`，主修订变化返回 409 `PRIMARY_REVISION_CONFLICT`。相同 requestId 和相同命令先重放原回执；不产生第二条请求。

持久消息 `routing.version=1`，`mode=direct|coordinated`；协调模式还存冻结的 `coordinatorParticipantId`。`addressedParticipantIds` 是用户选择，`effectiveParticipantIds` 是首轮实际接收人。多选首轮只交主 Agent。没有 routing 的旧消息保持原寻址、队列和读取语义，不重新解释。

附件与显式 `inputMessageIds` 在接受前校验协调者和所有选中成员的权限，包含附件父来源和递归消息来源；不能借多选扩大授权。编辑未执行消息保留冻结路由及显式来源。

CLI 示例（成员参数可重复）：

```sh
agentmesh conversations show CONVERSATION --workspace-id WORKSPACE --json
agentmesh conversations send CONVERSATION --workspace-id WORKSPACE --text '协作分析' --participant-id B --participant-id C --expected-primary-revision 3
```

SDK 保留现有参数顺序，新增末尾 options：

```ts
client.send(workspaceId, conversationId, text, requestId, [b, c], {
  routingVersion: 1, expectedPrimaryRevision: 3,
});
client.submitIntent(workspaceId, conversationId, text, requestId, [b, c], conversationRevision, {
  routingVersion: 1, expectedPrimaryRevision: 3,
});
```

当前仅 P10.1 路由合同已实现；协调执行、上下文读取、空闲切主及客户端展示依根 plan.md 继续实施。SDK 仅本地独立打包安装验证，不表示公开发布。
