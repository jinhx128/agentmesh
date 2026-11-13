# P9.ERROR / P9.MEMBER.DIALOG：中文错误反馈与紧凑成员设置

日期：2026-11-13。基线：`087ee7d`。本记录覆盖用户追加的错误提示优化，以及成员管理弹窗过大、整行操作按钮层级混乱的问题。

## 实现与边界

- 新建、发送、邀请、成员管理共用中文错误翻译与紧凑图标提示。已知错误说明原因与下一步，未知错误不直接显示服务内部输出、路径或英文异常。
- 读取断网显示重新连接；写操作断网/无法识别回执明确“操作未收到确认”，连接恢复后仍保留核对提醒，不自动重放请求。邀请刷新失败保留配置和勾选；提交结果未知时不宣称“未提交”。
- 配置不支持提示同时涵盖模型和思考强度，适用于创建与邀请。错误后输入/配置保留，提示不撑高会话主区。
- 成员管理原本使用 `studio-dialog-detail` 的960px宽和固定高度，1280×720预览实测960×672，造成大量留白。改为680px表单宽度、高度随内容变化；内容内部滚动，页脚保留在视口内。标题改“成员设置”，成员头像/名称与次级“设为主 Agent”同行；去掉表单外框；新工具会话确认改短标签和说明；移除改为红色次级操作，取消/保存并排放页脚。
- 只调整前端。配置保存的下一回合语义、主成员切换、移除命令及队列/历史/至少保留一人限制不变，不改执行并发或业务API。实际用户会话仅查看，没有保存配置、发送、邀请或移除。

## 定向验证与证据复用

| 检查 | 结果 | 日志 |
| --- | --- | --- |
| 旧版错误反馈红灯 | 0通过/4失败，覆盖漏翻译、原始异常、邀请断网和文案误写邀请 | `/tmp/am-error-copy-red.log` |
| 初轮四文件回归 | 44通过/1失败；失败为新增附件权限文案断言词序过严 | `/tmp/am-error-copy-tests.log` |
| 修正断言后新增错误反馈 | 6/6；最后文案校准后6/6，不重复累加 | `/tmp/am-error-copy-retest.log`、`/tmp/am-error-copy-final-tests.log` |
| 弹窗调整后错误反馈+工作空间UI | **30/30，退出0**；其余未变的邀请/连接用例复用初轮有效证据 | `/tmp/am-error-dialog-tests.log` |
| Node编译+包导入重写 | 退出0 | `/tmp/am-error-dialog-node.log` |
| Studio TypeScript无输出检查 | 退出0 | `/tmp/am-error-dialog-types.log` |
| 前端构建 | 退出0 | `/tmp/am-error-dialog-build.log` |
| 包边界检查 | 退出0 | `/tmp/am-error-dialog-boundaries.log` |
| `git diff --check` | 退出0 | 本次工具输出 |

最终代码执行命令：

```sh
npx tsc -p tsconfig.json
node scripts/rewrite-package-imports.mjs
node --test dist-node/tests-node/conversation-errors-ui.test.js dist-node/tests-node/workspace-conversation-ui.test.js
npx tsc -p apps/studio-web/tsconfig.json --noEmit
npm run build:studio-frontend
npm run check:boundaries
git diff --check
```

没有机械全量或追加外审。纯布局通过真实React页面和原生截图验证，未新增镜像样式测试。

## 页面验证

临时内存API拒绝创建/提交请求，不连接用户authority或模型。新建、发送、成员管理、邀请均显示中文和图标；新建及发送草稿保留，默认及520px宽主区没有额外溢出。错误反馈证据：`/tmp/am-error-copy-ui.json`、`/tmp/am-error-copy-preview.png`。

紧凑成员设置实测：默认1280×720下680×482.57；520×780下472×482.57；380×620下332×572，内容518px在401px区域滚动、页脚底部595px可见，无横向溢出。模型首选立即打勾、外点后回显；活动请求禁止移除，待处理消息未选择处理方式时禁止移除、选择后可操作。模拟保存返回 `SESSION_REPLACEMENT_REQUIRED` 时中文提示有图标，弹窗和模型选择保留。证据：`/tmp/am-member-settings-ui.json`、`/tmp/am-member-settings-preview.png`、`/tmp/am-member-settings-error-preview.png`。

夹具首次只实现成员A的impact，查看B返回空对象导致预览报错；补齐临时API路由后验证通过，没有据此修改产品代码。只读安装后对比脚本首次未处理可选附件数组而退出1，修正脚本为空数组兼容后通过；不是产品故障，首次结果不计通过。

## 试用安装

仅替换 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app` 的 `dist-node/apps/studio-web/frontend`，其余Resources摘要不变。已备份，源/安装摘要一致，ad-hoc签名及deep/strict校验退出0。此前一次安装因App仍运行在替换前拒绝；用户追加弹窗优化后重新暂存最终前端，正常“后台继续并退出”后成功安装。

最终安装前后同一runtime实例、epoch244，认证status/impact身份匹配，clients1、active0、unknown0。prepare更早的epoch241仅为旧准备记录，不声称整个会话期间runtime从未变化。无权限弹窗。

原生已打开用户原会话并检查第五位成员的新弹窗；五成员、三消息、零附件及每位成员的名称/profile/sessionEpoch保持。另一既有会话的三成员/两消息亦只读对比保持；revision允许正常连接/恢复事件更新，不作为内容变化。用户已自行创建会话，不将其恢复成旧草稿，不自动重发已取消消息。原生截图：`/tmp/am-error-dialog-native.png`，脱敏AX：`/tmp/am-error-dialog-native.ax.txt`。保留成员设置窗口供用户查看，未保存改动。

安装证据：`/tmp/am-error-copy-install.json`、`/tmp/am-error-dialog-install.log`、`/tmp/am-error-dialog-verify.log`；备份和摘要见同名脱敏JSON。本轮暂存和内存服务已清理，备份保留。正式App、全局CLI未改，未发布/推送。

## 审查与下一步

主控自审核对已知错误映射、未知输出隐藏、读取/写入重连差异、表单命令参数及禁用条件、窄窗滚动与页脚。当前小切片完成，不声称整体阶段验收通过。

唯一下一步仍为真实触控板轻触复核；通过后回P7.Z有效独立外审与既有deleted残留核对。P9.SYSTEM有效外审缺口及整体 `not_ready` 保持，不重复1703项全量。
