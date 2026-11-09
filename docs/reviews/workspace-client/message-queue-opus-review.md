# 排队消息集中审查

2026-11-09，AgentMesh call-20261109123214，请求配置为claude-opus-5/high，150135ms，success/exit0。已安装CLI，通过临时无工具/无持久session配置调用，源码内联。原始init/request标识为claude-opus-5，assistant响应标识出现zz-claude-opus-5-5，无法确认实际满足用户指定的Opus 5；已停止该通路，不计Opus 5外审门禁通过。此前workflow-20261109122718在180秒超时，没有可用报告。

以下保存原始最终报告，不保存推理正文；报告属于只读输入。主控已将各项与源码和失败用例核对，接受并修复的事实及63项定向验证见[P6.Z.md](P6.Z.md)。报告已用于修复的accepted处置不代表模型身份合规或外审门禁通过。原始事件模型提取记录为/tmp/am-message-queue-review-1LBMEz/progress.ndjson（实际目录/private/tmp/am-message-queue-review-1LBMEz）；原始result.json含推理内容，仅保留定位，不复制正文。

**审查结论：发现 6 项实质缺陷，不是 LGTM。**

**[Must Fix] apps/studio-web/src/features/workspaces/QueuedMessageActions.tsx:44 — CAS 冲突后的恢复路径会丢掉修改草稿。**
- 打开编辑器时，`editRevision` 固定为当时的 `revision`。之后任何会话变更都会让保存返回 `REVISION_CONFLICT`，例如本条消息的分类提交、其他消息入队或成员回复。排在运行中消息之后的排队消息几乎必然遇到这种情况。
- 冲突提示（第 17 行）让用户"放弃修改后重新打开"，但"修改消息"按钮会执行 `setText(message.text)`，把草稿覆盖成服务端原文。因此"修改内容已保留"实际做不到。
- 建议：重新打开时保留未保存的草稿；或者冲突后允许用最新 `revision` 直接重存。服务端 `changeQueuedMessage` 已在事务内做状态判定，可以承担这层校验。

**[Must Fix] packages/runtime/src/conversations/intent-dispatch.ts:23 — `unresolved` 只会被置为 true，永远不会复位，导致分类全局停摆。**
- 第 23 行根据持久化状态中的任意 unknown 分类尝试把它置 true，包括已取消消息上的 unknown（测试 "unknown classifier after cancel" 就是这个场景）。之后第 44 行在整个进程生命周期内都不再发起分类，重启后的新实例也会重新推导出同样结果。
- 已取消消息的 unknown 在 UI 上没有可操作入口：两个 Actions 组件对 cancelled 都返回 null，横幅也隐藏了继续按钮。在所给源码中，我也没看到清除分类 unknown 的路径。
- 同时，第 32 行会让其他所有会话的 eligible head 每 20 秒以 `INTENT_CLASSIFIER_QUEUE_TIMEOUT` 失败一次，重试后继续超时。
- 建议：
  - 每次 tick 根据持久化状态和在途标志重新计算 `unresolved`。
  - 因 `unresolved` 阻塞时不计等待时间。
  - 为分类 unknown 提供核对路径，对已取消消息尤其需要。

**[Should Fix] packages/runtime/src/conversations/intent-dispatch.ts:32 — 超时判定发生在空闲槽位分配之前，而且超时会消耗重试次数。**
- 槽位刚释放的那次 tick，会先把已等待超过 20 秒的 head 判为失败，再把槽位交给较新的 head。持续负载下，最老的消息恰好在轮到它时被淘汰。超时只应在槽位实际被占用（`this.running`）时计算。
- 另外，`fail(null, …)` 每次超时都会追加一条 classificationAttempt。这些记录会计入 api.ts:340 的重试上限（`>= 3`）和 message-queue.ts:17 的编辑上限（`>= 8`）。结果是从未调用过分类器的消息也会失去"重试"，与提示文案"可以重试"矛盾。
- 建议：`QUEUE_TIMEOUT` 和 `SUPERSEDED` 不计入上限。

**[Should Fix] packages/runtime/src/conversations/message-queue.ts:36 — 取消或修改补充消息后，工作会停在 active 状态。**
- `commitConversationIntent` 处理 work.update 时，会把 `waiting_user`/`ready_for_user` 改为 `active`。
- 取消补充（第 36 行）只把 supplement 标为 undelivered；修改补充（第 44 行）只删除 supplement。两处都没有恢复工作原状态。
- 结果：工作显示"执行中"，却没有可派发的消息。原本 `ready_for_user` 的成果也无法采纳，因为 `acceptWorkResult` 要求 `ready_for_user`。
- 建议：在没有其他待处理补充或排队消息时，恢复提交前记录的工作状态。

**[Should Fix] packages/runtime/src/conversations/message-queue.ts:25 — 修改由分类器判定为 work.create 的原始消息时，不会重新分类。**
- 对于 `intent.submit` 后被自动判为 work.create 的消息，修改原文后仍保持 classified/work.create。即使改成普通问题，也会作为工作执行，不符合"普通消息自动判断"。
- 第 30 行还把所有 task 的 title 覆盖为目标标题，并把 nextStep 覆盖为整段原文，丢失了 proposedSteps 的步骤结构。
- 建议：只有结构化 work.create 才原地更新。分类器产生的原始消息应撤销这个未触碰的工作，并重置为 pending 重新分类。

**[Should Fix] packages/runtime/src/conversations/message-queue.ts:19 — 目标工作已终结或带有 pendingControl 时，非原始消息无法取消或修改。**
- intent-routing 在 `choose()` 之前就为 work.cancel/work.accept 提案设置了 `workItemId = 目标工作`。如果目标工作之后完成，这条 needs_user_choice 消息的修改和取消都会返回 `MESSAGE_ALREADY_STARTED`。
- 但 UI（`canChangeQueuedMessage`）仍会显示这两个按钮，失败提示还写着"已开始处理"。
- 建议：终结状态和 pendingControl 的拦截只对 `originMessageId === message.id` 的消息生效。

说明：本次审查只读，按要求未运行测试。我无法选择或确认实际使用的模型版本。
