# P9.MEMBER.LAYOUT 成员配置紧凑布局

2026-11-12，基线 `a652d11`。用户截图中的配置框由760px收窄为680px，受视口边距限制；成员标签前增加“成员：”。共享MemberEditor第一行工具/模型，第二行思考强度/成员名称，两列对齐；窄容器改为单列。新建、邀请、管理共用布局。

名称标签为“成员名称（可选）”，占位为“默认使用模型自动命名”。自动命名时输入保持空白占位，成员实际名称及标签仍使用模型名；手填后保留自定义名称，清空/空白恢复当前模型名与后续自动跟随。未带nameCustomized的已有配置仍显示原名称，固定成员编辑禁用保持。

验证：

- `npx tsc -p tsconfig.json`、`node scripts/rewrite-package-imports.mjs`、`npx tsc -p apps/studio-web/tsconfig.json --noEmit`、`npm run build:studio-frontend`：退出0，未删除dist-node。
- `node --test dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-invite-ui.test.js dist-node/tests-node/combobox-pointer.test.js`：41/41，退出0；含上一轮触控板适配回归。
- `npm run check:boundaries`、`git diff --check`：退出0。
- 实际构建前端GUI：1280宽时配置框680px，工具/模型同一行、强度/名称下一行且左右对齐；520宽时492px，无横向溢出；380宽时352px、四字段按顺序单列。临时视口已恢复。
- 真实GUI命名验证：选择alpha后自动命名；手填“自定义成员”→切beta保留；清空→标签beta、输入占位；再切gamma→标签gamma，可新增第二位成员。无真实会话创建或发送。

仅更新Verified.app前端，备份 `member-layout-1794492582729`，源/暂存/安装摘要一致、其他Resources不变、ad-hoc及deep/strict签名通过。两次安装因原生退出确认尚未完成，在替换前退出1；选择“后台继续并退出”后安装成功。最终runtime仍为原实例/epoch207，认证身份匹配、clients1、active/unknown0。

安装前逐项读取并恢复两位草稿：主成员Codex/gpt-6.1-sol、第二位Claude Code/claude-3-5-haiku-20241022，均工具默认强度与自动名称，主成员保持第一位、当前第二位，空标题/输入、配置展开。原生新排版和占位核对通过，截图 `/tmp/am-member-layout-native.png`。无消息/邀请/模型调用或权限弹窗。

日志 `/tmp/am-member-layout-{node,web-types,build,tests}.log`，脱敏安装摘要见同名JSON。小范围前端自审，未跑全量/新增外审。fixture已停止，暂存精确清理，备份与证据保留；正式App/全局CLI未改，不发布推送。唯一下一步保持真实触控板轻触复核，通过后回P7.Z；本轮布局不关闭既有not_ready门禁。

## 成员标签视觉补充（2026-11-12）

基线 `f46d8c7`，按用户最新截图将“成员：”改为轻量“成员”标签，与上方字段统一10px字号和灰色，细分隔线拉开与成员项的距离并垂直居中；成员选择/增删行为保持。仅两处前端修改。

`npx tsc -p apps/studio-web/tsconfig.json --noEmit`、`npm run build:studio-frontend`：退出0，日志 `/tmp/am-member-label-{types,build}.log`；局部纯样式复用既有关联行为证据，不重复41项/全量/外审。构建前端预览及原生两成员实际效果已核对。Verified.app仅更新前端，备份 `member-label-1794493527937`，源/暂存/安装摘要一致、其他Resources不变，deep/strict签名退出0。正常选择“后台继续并退出”后安装，最终认证身份匹配、同实例/epoch207、clients1、active/unknown0。

恢复原两位Codex/gpt-6.1-sol与Claude Code/claude-3-5-haiku-20241022草稿，均工具默认强度、自动名称，主第一位/当前第二位、空标题输入。截图 `/tmp/am-member-label-native.png`；无真实消息/邀请/模型调用，无权限弹窗。临时预览标签已关闭、夹具服务主动停止（退出130）、暂存精确清理，备份保留；正式App/全局CLI不变，不发布推送。中文提交后唯一下一步仍为物理触控板轻触复核，通过后回P7.Z，整体not_ready保持。

## 顶部字段横排（2026-11-12）

基线 `06e24a2`。按用户截图将“主 Agent”与选择框、“会话名称（可选）”与输入框各自横排，默认680px配置框时两组同一行、垂直居中，顶栏61px。窄窗口按字段组换行，标签仍在输入框前。仅修改顶部CSS，无状态或业务行为变化。

`npm run build:studio-frontend`退出0（`/tmp/am-inline-details-build.log`），类型与成员行为沿用上一轮证据，不重复无变化检查、全量或外审。构建前端GUI测量1280/520/380宽度：配置框680/492/352px，均无横向溢出，所有标签/输入中心对齐；默认宽度两组同高，窄窗口两组分行。原生实际两位成员横排截图 `/tmp/am-inline-details-native.png`。

Verified.app仅换前端，备份 `inline-details-1794494606646`；源/暂存/安装摘要一致、其他Resources不变、deep/strict签名退出0。正常后台继续退出后OWNER消失，首次安装在替换前退出1；原安装包CLI `service start --json`退出0恢复服务，核对clients/active/unknown为0后安装成功。最终认证身份匹配、epoch208、clients1、active/unknown0；本轮不声称保持原epoch207实例。

已恢复原两位Codex/gpt-6.1-sol与Claude Code/claude-3-5-haiku-20241022草稿，均默认强度/自动名、主第一位/当前第二位、空标题输入。无真实消息/邀请/模型调用，无系统权限弹窗。临时视口已恢复，预览标签关闭、夹具主动停止（退出130）、本轮暂存精确清理，备份保留。正式App/全局CLI不变，不发布推送；中文提交后唯一下一步仍真实触控板轻触复核，通过后回P7.Z，整体not_ready保持。
