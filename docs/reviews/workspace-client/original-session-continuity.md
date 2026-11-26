# 原工具会话反复停止续聊：排查及复验

在 `39dd595` 上只读统计本机工作空间客户端保留的调用回执：8 次 `NATIVE_BINDING_CONFIG_CHANGED` 全部发生于 `binding.claim`（Codex 5、OpenCode 2、Claude Code 1）。这些是工具启动前的拒绝，不是工具报告线程删除。另有 1 次 OpenCode 已启动后的超时，未纳入统计。旧回执没有逐项配置证据，无法反推每次变化的字段；没有重放这 8 条用户消息。

最近一条 Codex 消息：安装态只读核对经过原生线程、工作目录身份和 provider 验证；旧绑定没有分项证明，当前环境能提供固定服务与静态凭据证明。第一次使用新基线仍要求本人核对。没有声称已送达或已恢复成功。

Opus 5.5：第一次源码讨论 `call-20261126232847` 超时，没有可用结果。第二次 `call-20261126233513` 以本地已核验事实做方案复核，成功并采纳：区分暂时无法核实；原样写回不改变会话身份；在新证明写入前核对执行前后快照，保留真实投递结果。这次讨论不是最终门禁外审。

| 隔离复验 | 结果 |
| --- | --- |
| 原实现复现 | 旧 Codex 成功续聊后仍没有复用证明；普通 Claude/OpenCode 的 JSON 字节不变、只替换 inode 即停止。另验 Codex 执行期间切换服务时旧实现未核对结束快照。四项均先红。 |
| 修复后的 Codex | 原生线程、配置核验后成功续聊补证；再保存设置仍回忆原上下文。元数据不可用时连续三次检查均未发起模型调用，恢复后只投递一次。执行时路由改变，不把新服务记为可信、不重放原结果；切回原路由仍在同一线程。端点、凭据、管理策略及目录变化的拒发断言保留。 |
| 普通 Claude/OpenCode | 原样重新保存后同 ID 续聊，修改配置内容则未启动。另在临时目录使用更新前安装包生成原格式摘要，两种工具都按旧摘要通过一次并自动升级；上下文送达回执沿用原摘要。没有迁移或编辑用户绑定。 |
| 关联回归 | 首次 4 文件 57 项里 1 项仍期待旧的错误分类。该夹具使原生元数据查询失败，更新对应断言，并保留原队列不变、没有模型投递和恢复后的同线程断言。最终 `node --test` 针对 `conversation-codex-isolation`、`conversation-cancel-resume`、`room-member-session`、`conversation-coordination-ui`、`workspace-conversation-ui` 五个文件 95/95。Node/Studio 类型、构建、包边界通过。 |

证据目录：`/private/tmp/am-session-continuity.Ql5wR3`。`red.log`、`red-race.log`、`regression.log`、`final-targeted.log`、`old-upgrade.log`、`stage.log`、`install.log` 和 `installed-readonly.log` 分别保留各步结果。没有跑全量、发布、推送或覆盖正式 App/全局 CLI。
