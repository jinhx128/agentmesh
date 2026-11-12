# P9.SYSTEM 系统操作记录

2026-11-12，用户确认实施。实现、定向验证和隔离试用安装完成；独立外审两次超时，未取得有效结论，仍待补。P7整体保持`not_ready`。

## 实现范围

- 创建会话记录初始成员和主 Agent；添加成员记录工具、模型、强度及选择提供的旧记录数量，明确选择不等于实际送达。
- 移除成员记录待处理消息取消或改投及主 Agent接任；切主保留前后名字快照。
- 成员配置只在下一安全回合实际应用时记录前后模型和强度，保存pendingConfig不会提前显示“已生效”。
- 补充旧记录、附件权限、工作空间文件权限记录实际提交的范围变化。普通附件上传进度不生成系统提示。
- 会话暂停区分“正在停止”和真正“已暂停”；恢复、后台重启/异常冻结、消息执行显式控制和后续停止结算记录实际状态。
- 排队消息修改、取消、显式重试/投递，以及移除成员时的改投均可回溯；普通发送、回复、心跳不生成系统提示。
- 沿用ConversationEvent与原CAS/receipt事务，新增可选时间、消息锚点和notice字段，不另建消息/执行队列，不向模型上下文注入系统记录，不增加模型调用。操作来源表示客户端通道，不表示独立认证的人类身份。
- `/timeline`与SDK `timeline()`按稳定position统一分页（默认20、最多50）；原`/messages`和事件/SSE cursor语义保留。已加载页面按position去重、revision校准，突发超过一页时补齐缺口；事件关联的旧排队消息通过有限updates刷新，不每次读取全部旧消息。
- 界面采用图标、简短标题、时间和可展开详情。旧版事件只投影能确认的操作类型，折叠为“早期操作记录（未记录时间）”，不回写旧数据、不用当前名字或时间伪造历史。

## 验证证据

开发中按影响做定向验证，没有运行1703项全量；以下分组存在重叠，不相加计总数。

| 检查 | 命令/日志 | 结果 |
| --- | --- | --- |
| 后端行为红灯 | `node --test dist-node/tests-node/conversation-system-events.test.js`；`/tmp/am-system-events-red.log` | 新增5项在旧实现下因缺时间/notice或timeline路由失败，随后转绿；此前误导入导致的编译错误不算行为红灯 |
| 前端行为红灯 | `node --test dist-node/tests-node/conversation-system-events-ui.test.js`；`/tmp/am-system-events-ui-red.log` | 旧实现缺少系统行，断言失败；新增UI后先修正SSR输出`dateTime`属性大小写断言，再通过 |
| 关联11文件 | Node test：system-events、system-events-ui、connection-ui、member-lifecycle、message-queue、context-delivery、contracts、storage、client、workspace-conversation-ui、sdk-package；`/tmp/am-system-events-related.log` | 退出0，103/103；包含SDK本地tarball独立安装、JS/类型与真实HTTP/SSE |
| 最后影响范围复验 | `npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs && node --test dist-node/tests-node/conversation-system-events.test.js dist-node/tests-node/conversation-system-events-ui.test.js`；`/tmp/am-system-events-focused-final.log` | 退出0，12/12；补实际暂停结算、重启只记一次、权限/历史、改投快照、旧消息更新与晚到快照保护 |
| 最终SDK合同 | `node --test dist-node/tests-node/sdk-package.test.js`；`/tmp/am-system-events-sdk-final.log` | 退出0，1/1；独立包消费者调用timeline及导出类型，未公开发布 |
| Studio类型/构建 | `npx tsc -p apps/studio-web/tsconfig.json --noEmit`，`npm run build:studio-frontend`；`/tmp/am-system-events-studio-types.log`、`/tmp/am-system-events-frontend.log` | 退出0 |
| 包边界/差异格式 | `node scripts/check-boundaries.mjs`、`git diff --check` | 退出0；不替代行为验证 |

合成本地HTTP runtime没有provider执行器，0模型调用。真实React界面验证20条合成消息、10条系统记录的分页，加载旧页后无重复；第一条已修改正文正确。通过成员弹窗切主后追加第11条系统记录，展开显示`B → A`及“操作来源：桌面客户端”。刷新后最新页无重复，截图`/tmp/am-system-events-ui.png`。fixture临时目录和服务收尾清理，浏览器测试页为临时页。

自审核对同事务保存、失败/重复请求不记录成功、配置和控制状态真值、成员上下文隔离、旧数据不补造、消息/事件cursor独立、纯系统分页及高频心跳不重复。该自审不替代缺失的独立外审。

## 外审未完成

- 优先通过已安装AgentMesh请求Opus 5：`workflow-20261112163247`，independent，180秒超时，没有可用审查结论，不计通过。
- 缩小局部范围后以既有Sol reviewer复核：`workflow-20261112164117`，independent，180秒仍超时，没有可用审查结论，不计通过。
- 不使用Opus 5.5替代旧身份门禁；本轮不再重复付费尝试。失败packet和日志保留：`/tmp/am-system-events-review-dispatch.log`、`/tmp/am-system-events-review-fallback-dispatch.log`。原P7.Z及本切片独立外审缺口继续待验收，不附造LGTM或decide通过。

## 隔离安装

仅更新`/Users/zz/Applications/AgentMesh Workspace Client Verified.app`的前端、core、runtime、sdk和cli编译资源，未覆盖正式App或全局CLI，未发布、推送或删除旧用户数据。

- 备份：`/Users/zz/.local/share/agentmesh/app-backups/system-events-1794472914115`。源/暂存/安装摘要一致，其余Resources摘要不变，codesign deep/strict退出0。
- 准备时epoch198、clients1、active/unknown均0，原会话3成员、4条消息、空输入。正常退出后OWNER缺失，首次安装在替换前退出1；用原安装包ensureAppRuntime恢复epoch199，重新认证clients/active/unknown全0后按同实例受控停止，再替换资源。
- 重开epoch200，status/impact/timeline/messages/files均HTTP200并通过身份header核对；原会话3成员/4条消息、文件22项、active/unknown0。只读检查脚本首次误用不存在的workspace/files路由得到404，按实际conversation/files路由修正后通过，未改产品API掩盖错误。
- 原生已打开原会话，保留空输入，确认“会话已连接”、文件树正常、带真实时间的“会话已恢复”和可展开来源/详情。原有6条缺时间操作折叠到早期记录，不伪造旧快照；统一timeline 11项，其中系统7项、普通消息4项。
- 没有向用户会话发送消息、邀请成员或调用模型。打开原会话按既有用户授权安全恢复队列，形成1条真实恢复系统记录；没有新增调用。未见系统目录权限弹窗。
- 证据：[安装摘要](P9-system-events-install-20261112.json)，原生截图`/tmp/am-system-events-native.png`，缩图`/tmp/am-system-events-native-small.png`。安装暂存精确清理，备份保留。

唯一下一步回P7.Z：补有效独立外审（含本切片）并核对既有deleted数据残留；本轮局部实现与试用更新不关闭整体门禁。
