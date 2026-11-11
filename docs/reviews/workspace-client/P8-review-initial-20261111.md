[Must Fix] packages/runtime/src/conversations/provider.ts:141 — agy 分类器使用持久会话 worker，将原生记录写入 `agentmesh-intent-classifier-*` 临时目录；但 `intent-classifier.ts:66` 仅释放队列，未清理目录，`purge.ts:51` 也仅遍历成员绑定。启用 agy 消息分类后，删除会话仍会遗留包含用户消息的原生记录。应在确认进程退出后清理，并为未确认退出的情况保留可追踪的回收记录。

[Should Fix] packages/runtime/src/conversations/antigravity-worker.ts:27 — `close` 回调忽略退出码和信号，且调用 `close()` 后直接跳过失败检查。内存假 ACP 已复现：返回文本及 `end_turn`，随后自行以退出码 7 结束，`assertHealthy()` 仍通过，worker 将输出 `SUCCESS`。应区分主动关闭产生的信号与原生进程自身异常退出，避免将后者提交为成功并复用绑定。

[Should Fix] apps/studio-web/src/features/agents/AgentLifecyclePanel.tsx:634 — 编辑已有 agy Agent 时，模型目录尚在加载或加载失败，`agentReasoningOptions()` 返回 `["none"]`，使已有 `low/high` 被折算为 `none`；但 `canSubmit` 不检查目录状态，保存时第 693 行会提交该值。用户仅修改名称也可能意外覆盖推理强度。应保留已有值，或在取得有效目录前阻止提交强度变更。

Summary: 1 Must, 2 Should, 0 Nit
