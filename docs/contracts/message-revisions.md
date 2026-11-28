# 最后一条用户消息修订（P11）

会话 GET 的 `capabilities.messageRevisions` 为 true 时支持 `message.revise`。
`lastUserMessageId` 从完整存储计算，表示最后一条公开用户消息；成员回复和内部步骤不改变它。
`editableMessageId` 表示此刻可修改的最后一条公开用户消息，锁定时为 `null`。桌面据此展示“修改消息”。
编辑区使用底部输入位置，普通草稿单独保留。正文、接收成员和附件均可更改。
任一成员在持久化事务中领取回合时锁定整条消息。CLI 收到正文时就可能写入会话历史或开始执行。
已回复、已有分工、已被其他回合作为上下文、以及启动后暂停、取消、失败或状态不明时，均不能修改。
派发前的排队或暂停仍可编辑。已领取但所有相关尝试均确认未启动且未留下结果或副作用时，也可编辑。
编辑和领取共用会话事务。若编辑先提交，派发器重新检查接收人与正文。若领取先提交，编辑会被拒绝，草稿可复制后另发。
修改模式中的 `/` 是正文，`@` 仍可选择接收成员。

命令 JSON：

```json
{
  "kind": "message.revise",
  "messageId": "MESSAGE",
  "expectedMessageRevision": 0,
  "text": "修正后的请求",
  "participantIds": ["MEMBER"],
  "attachmentIds": [],
  "routingVersion": 2,
  "expectedPrimaryRevision": 3
}
```

外层 envelope 必须包含当前会话 `expectedRevision` 和稳定 `requestId`。
消息尚无 `messageRevision` 时按0处理；打开编辑时捕获该版本，提交前刷新会话CAS不应覆盖它。
主修订使用调用者确认过的值。附件沿现有成员/来源授权校验，多选包括协调主。
修改不自动授予新成员历史或文件访问权。
修正版只携带本次正文、接收成员和附件；旧请求的显式 `inputMessageIds` 不继承，原位和新ID路径一致。

CLI 使用既有通用命令，不安装额外全局工具：

```sh
agentmesh conversations show CONVERSATION --workspace-id WORKSPACE --json
agentmesh conversations command CONVERSATION --workspace-id WORKSPACE --file /absolute/revise.json --expected-revision 12 --request-id revise-1 --json
```

SDK 同样使用 `client.command(workspaceId, conversationId, command, requestId, expectedRevision)`。
本地SDK独立安装验证不代表已公开发布。

未被回合消费且所选成员有原序列读取权时，原位修改，保留消息ID、序列与FIFO位置。
`messageRevision` 增加，`previousVersions` 保存完整旧正文、接收成员、附件和修改时间，最多32份。
超限拒绝，不裁剪旧版本。旧 `message.edit` 仍只编辑未消费消息的正文，也推进版本。

派发前已取消、确认未启动的失败、或新接收人无法读取原序列等仍可修改的情形建立新消息ID。
回执的 `messageId` 指向修正版，原消息存 `supersededBy`，新消息存 `revisionOf`。修改不重置原生会话。
其他请求、会话级暂停及重启冻结不因修改恢复。

已有修订关系的记录继续按历史协议处理。`messageRevisionStatus.waitingMessageIds` 表示退出屏障尚未满足，
`supersededMessageIds` 供分页客户端折叠旧消息及回复。展示投影不替代runtime调度校验。
审计关系和完整旧版本不作为模型上下文或新的历史授权；旧原生会话中已经消费过的内容无法撤回。

同requestId和完全相同envelope返回原回执。响应丢失时保留完整命令/CAS/ID，再次核对使用原envelope，
避免重复提交；明确拒绝后才允许重新准备命令。不要先换requestId重试未知结果。
桌面编辑草稿在当前客户端内存中按会话分离，未承诺跨App重启保存。

常见拒绝：`MESSAGE_NOT_LAST_USER`（已有更新的用户消息）、`MESSAGE_REVISION_CONFLICT`
（消息版本变化）、`MESSAGE_REVISION_LOCKED`（已开始处理）、`PRIMARY_REVISION_CONFLICT`、`REVISION_CONFLICT`、`WAITING_RECONCILE`
（原执行结果未知）、`MESSAGE_REVISION_WAITING`（领取尚未满足退出屏障）、
`MESSAGE_REVISION_LIMIT`（原位版本上限）。拒绝时保留草稿供对照，不静默覆盖或重发。
