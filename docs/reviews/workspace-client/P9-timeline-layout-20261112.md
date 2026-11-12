# 系统单行居中与左右头像

2026-11-12，按用户截图调整会话显示。仅前端展示与现有UI测试断言更新，不改变持久事件、发送、队列或模型上下文。

- 系统记录改成居中的图标、标题和时间，默认28px单行，长标题省略。点击浮层查看完整来源与详情，点外部或按Escape关闭，保留键盘Enter打开；详情不撑高消息流。早期操作仍明确没有时间，不补造历史。
- 自己的头像在左侧，其他成员头像在右侧；姓名跟随对应方向，正文保留共用居中阅读列。长成员名、收件人省略并用title保留全文，正文正常换行。

## 验证

按用户要求只执行关联检查，未运行全量或重复外审。重叠测试不累计。

| 检查 | 命令及证据 | 结果 |
| --- | --- | --- |
| Node编译与关联UI | `npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs`；`node --test dist-node/tests-node/conversation-system-events-ui.test.js dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-connection-ui.test.js`；`/tmp/am-timeline-layout-node.log`、`/tmp/am-timeline-layout-related.log` | 退出0，33/33 |
| 最终键盘关闭修正 | `npx tsc -p apps/studio-web/tsconfig.json --noEmit && npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs && node --test dist-node/tests-node/conversation-system-events-ui.test.js && npm run build:studio-frontend`；`/tmp/am-timeline-layout-*-final.log` | 各项退出0，UI 3/3；修正前Mantine浮层在焦点仍位于触发按钮时Escape未关闭，改为受控浮层并处理触发按钮Escape后复验通过 |
| 包边界/差异格式 | `node scripts/check-boundaries.mjs`、`git diff --check`；`/tmp/am-timeline-layout-boundaries.log` | 退出0，不替代行为验证 |
| React真实界面 | 临时真实HTTP runtime、无provider执行器；6条合成用户/成员消息及创建/暂停/恢复记录 | 默认1280、960、520宽度无页面横向溢出、无标题栏溢出；用户头像在正文左侧，成员头像在右侧；系统行居中偏差0、行高28px，详情打开仍28px。点击/外点/Enter/Escape验证通过，临时视口已恢复 |
| 原生隔离App | 原会话已连接，单行提示与点击详情，左右头像和空输入 | 通过；截图`/tmp/am-timeline-layout-native.png`、`/tmp/am-timeline-layout-native-small.png` |

合成fixture首次直接写入成员回复时缺少inputMessageIds，被原存储校验拒绝；补齐真实引用关系后启动成功，没有放宽产品校验。失败临时目录随本轮清理，不计产品验证通过。

## 隔离安装

仅替换`/Users/zz/Applications/AgentMesh Workspace Client Verified.app`中的`dist-node/apps/studio-web/frontend`；备份`/Users/zz/.local/share/agentmesh/app-backups/timeline-layout-1794476515394`保留，源/暂存/安装摘要一致、其他Resources摘要不变，签名deep/strict退出0。未覆盖正式App/全局CLI，未发布或推送。

准备时epoch200，原生已是3成员/5条消息且输入为空。首次应用尚未完全退出、随后OWNER缺失，两次安装均在替换前退出1。用原安装包ensureAppRuntime恢复epoch202，重新认证clients/active/unknown均0后仅换前端；重开后保持该runtime实例与epoch202，认证status/impact/conversation/messages/timeline/files均HTTP200且身份匹配，active/unknown0、clients1、3成员/5消息/22文件。退出/重连引起的冻结及恢复记录保持真实，不删除这些记录或声称epoch200保持。

原生已核对成员头像在右、用户头像在左、恢复提示居中单行、详情浮层可开关。留在原会话，空输入，没有发送消息、重试旧失败执行、邀请或调用模型，未见目录权限弹窗。安装暂存及本轮fixture服务、成功/失败临时目录和浏览器页清理，备份保留。[脱敏安装证据](P9-timeline-layout-install-20261112.json)。

本切片自审完成，没有重复外审；P9.SYSTEM两次外审超时与P7整体独立外审/既有deleted数据残留门禁继续保留，唯一下一步回P7.Z，整体仍`not_ready`。
