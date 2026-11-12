# P9.PASTE 图片首行预览

2026-11-12；用户截图要求直接粘贴图片，并固定在输入框第一行。

- 事实与复现：两处输入原本已有 clipboardData.files；已有会话图片位于正文下方（图片 top 565.95、正文 bottom 546.95），新会话只展示文件名。旧图像 content 响应虽为下载格式，真实浏览器能加载240px图像，未改动服务端 MIME 或权限边界。
- 实现：共享 AttachmentPreview；已有/新会话都将附件行置于正文和成员/工作空间上下文之前，112×100图片卡片、右上角移除、普通文件紧凑卡片。多图不换行，超宽横滚；新会话 Blob URL 在来源替换/移除/卸载时释放，预览失败显示文件占位。上传反馈独立限高滚动；已有成员权限入口改为图卡左上角盾牌浮层，原权限更新/绑定替换确认逻辑保留。
- 原上传协议、SHA256、分块/重试、大小/数量限制、发送结构、四种工具图像通道未改；移除仅取消本次待发引用，不删除用户文件。

## 定向验证

- Node编译：`npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs`，退出0；未执行会删除全dist的build:node。
- Studio类型：`npx tsc -p apps/studio-web/tsconfig.json --noEmit`，退出0。
- 相关测试：`node --test dist-node/tests-node/conversation-attachment-composer.test.js dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-attachments-access.test.js`，29/29、失败/跳过/取消均0，退出0；日志`/tmp/am-image-row-tests.log`。
- 前端构建：`npm run build:studio-frontend`，退出0，日志`/tmp/am-image-row-build.log`。包边界与diff检查见本次工具退出码。
- 合成HTTP fixture使用生产前端，独立127.0.0.1:54320。真实GUI已验证已有会话⌘V、多图/文件选择、预览加载、权限面板、逐张移除、纯附件发送并清空；只发送余下2个attachment ID。新会话⌘V、7图+1文件保持100px单行，scrollWidth1060/clientWidth910、页面无横向溢出；移除后保留图像正常，图文首条上传/发送3个ID并退出新建页。所有图像 naturalWidth240；发送内容仅合成测试材料。证据`/tmp/am-image-row-fixture-stats.json`，效果`/tmp/am-image-row-after.png`。
- 原生Verified.app真实⌘V读取系统已有截图，预览位于第一行且可移除；只在未创建会话的本地草稿操作，没有上传或发送系统剪贴板图片。测试后移除、恢复原真实会话，原4条记录及空输入保持；图`/tmp/am-image-row-native.png`。浏览器剪贴板为独立测试剪贴板，恢复为空，未用其冒充系统截图来源。
- 自审检查两处入口、URL清理、附件限额/上传busy、权限入口与移除引用语义；本次不增加付费外审，不重跑1703项全量。

## 隔离更新与边界

只替换`/Users/zz/Applications/AgentMesh Workspace Client Verified.app`的frontend目录；预先备份、stage摘要一致、其他资源摘要不变、ad-hoc签名及deep/strict验证通过。备份`/Users/zz/.local/share/agentmesh/app-backups/image-row-1794467734141`，证据`/tmp/am-image-row-ui-install.json`及`/tmp/am-image-row-ui-sign*.log`。

准备时runtime为epoch197，界面“后台继续并退出”后OWNER缺失，首次安装在替换前退出1；使用原安装包ensureAppRuntime恢复原runtime服务，再经认证核对空闲/clients0后安装。重开epoch198，响应身份头匹配、clients1、active/unknown均0；不声称旧epoch保持。没有主动停止共享runtime、覆盖正式App/全局CLI、发布/推送或删除旧数据。

P9.PASTE完成，唯一下一步回根plan.md的P7.Z。既有deleted记录残留与整体独立外审缺口继续not_ready，本切片不关闭整体门禁。
