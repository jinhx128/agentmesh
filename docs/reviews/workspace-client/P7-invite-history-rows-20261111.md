# P7 邀请历史列表行布局

状态：源码、定向预览、Verified.app前端隔离安装与原生复验完成。

2026-11-11按用户反馈更新邀请历史表格：行高固定44px；序号移到第一列；全选列仅留36px宽复选框；发送者和消息都单行省略。悬停可见原文title，点击消息打开可滚动浮层查看完整内容和换行。发送时间按本地时区显示月日、时分，完整秒级日期时间通过title查看；旧记录缺少时间戳时显示“未记录”。授权逻辑没有变化，最近30条、全部快照分页选择、1000条上限、CAS、历史隔离及刷新代际保护均复用原实现。

验证命令：

- `npx tsc -p apps/studio-web/tsconfig.json --noEmit`：退出0。
- `npm run build:studio-frontend`：退出0。
- `node --test dist-node/tests-node/conversation-invite-ui.test.js`：8/8通过。
- `node scripts/check-boundaries.mjs`和`git diff --check`：退出0。
- 临时合成HTTP/浏览器fixture有65条历史，加入超长发送者、带换行的长消息及一个缺失createdAt的记录。只展示最近30条；DOM测量所有30行严格44px，列宽48/36/136/494/134px；超长发送者和消息发生溢出省略，消息全文浮层可读完整390字符与换行。点第37条查看全文前后行高不变，单条勾选仍为1；刷新请求前、中、后显示30条且第37条仍勾选。截图预览确认浮层覆盖在邀请弹窗上方；最终行内时间格式为MM-DD HH:mm，完整时间在悬浮标题可读。短列表补充fixture的2行也均44px，表格126px、容器256.414px，证实容器留白未撑行。

fixture邀请数和隔离探针均为0；没有发送/编辑真实消息。预览tab关闭后其本地fixture服务已退出。未运行全量、没有重复外审。

隔离安装：仅更新Verified.app前端，备份invite-table-1794378718995，源/暂存/安装摘要相同，其余Resources摘要保持；ad-hoc签名和严格校验退出0。原生菜单“后台继续并退出”后重开，runtime原实例/epoch157保持，active/unknown均0；原生原会话已连接、文件22项，表格前置序号/紧凑勾选/省略/时间可见。未见系统权限弹窗。安装摘要见[P7-invite-history-rows-install-20261111.json](P7-invite-history-rows-install-20261111.json)。唯一下一步回P7.Z集中外审结论缺口，阶段not_ready保留。未发布、推送或覆盖正式App/全局CLI。
