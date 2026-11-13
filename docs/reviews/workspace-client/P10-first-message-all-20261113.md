# 新会话首条消息默认全员

2026-11-13；根 `plan.md` 为唯一任务状态来源。本记录仅覆盖 P10.NEW 用户反馈修复，不覆盖既有独立验收门禁。

## 原因与改动

桌面创建完成后直接发送 `intent.submit`，未传 `participantIds`，因此 runtime 将首条消息寻址到主 Agent。首条附件上传也仅授主成员只读权限。

现在 `WorkspaceClient` 通过 `initialConversationCommand` 显式选择全部启用成员，保留路由版本、显示的主修订与稳定请求 ID；首条附件默认给这些成员只读。多人消息的 addressed 是全员，effective 仍是唯一协调主 Agent，由主安排后续分工；单人走 direct。已有会话不指定接收人仍交主成员，CLI/SDK缺省合同和后端权限守卫不变。README与协调协议已同步。

## 验证

先将首条原有命令原样提取成可测试函数，并接入创建路径，不改变旧行为；新增定向用例复现。测试使用独立临时 authority/工作空间和认证 HTTP，不启动 provider 执行器，不调用模型或发送用户消息；服务结束后清理本次目录。

| 检查 | 命令 | 退出码与日志 |
| --- | --- | --- |
| 红灯构建 | `npm run build:node` | 首次新增测试未收窄路由联合类型，退出2；修正测试类型后退出0，`/tmp/am-first-all-red-build.log`保留最终构建输出 |
| 旧行为复现 | `node --test --test-name-pattern 'first text message\|first-message file uploads\|initial message selects' dist-node/tests-node/conversation-attachment-composer.test.js dist-node/tests-node/conversation-coordination-ui.test.js` | 退出1，1通过/3失败；三人仅主、其他成员附件403、首条缺全员字段，`/tmp/am-first-all-red.log` |
| 修复首次关联回归 | `node --test dist-node/tests-node/conversation-attachment-composer.test.js dist-node/tests-node/conversation-coordination-ui.test.js dist-node/tests-node/conversation-coordination-routing.test.js` | 退出1，19通过/1失败；服务端权限还含epoch/revision，新增断言遗漏这两项；`/tmp/am-first-all-tests.log` |
| 最终Node构建 | `npm run build:node` | 退出0，`/tmp/am-first-all-final-build.log` |
| 最终关联回归 | 同上三个测试文件 | 退出0，20/20；补全权限精确断言，覆盖单人/三人首条、主在末位、首条附件/幂等、禁用成员过滤、已有缺省/单@、多@/主修订冲突、权限拒绝与旧消息合同；`/tmp/am-first-all-final-tests.log` |
| Studio类型 | `npx tsc -p apps/studio-web/tsconfig.json --noEmit` | 退出0，`/tmp/am-first-all-types.log` |
| 最终前端构建 | `npm run build:studio-frontend` | 退出0，`/tmp/am-first-all-final-frontend.log` |
| 包边界 | `npm run check:boundaries` | 退出0，`/tmp/am-first-all-boundaries.log` |
| 差异格式 | `git diff --check` | 退出0 |

Node构建始终串行；最后仅测试断言变化，Studio类型与包边界证据复用，不重复全量。测试有重叠，不累加此前结果。没有布局改动，未做原生交互或真实模型演练，也未更新试用App。

## 自审与状态

核对创建路径实际使用被测命令函数；上传方法只服务新会话首条，权限与同一created快照的启用成员一致。未扩大已有附件或历史授权，未修改运行时默认接收人、成员并发或主协调协议，未重发旧消息。原请求ID与主修订校验仍保留，已接受命令重放不增加消息。

本次修复完成，按中文提交保存。没有额外付费外审；P7.Z集中外审、P9.SYSTEM/取消续聊、真实触控板轻触及既有deleted残留门禁保留，整体仍not_ready。不安装、不发布、不推送，不清理用户旧数据。
