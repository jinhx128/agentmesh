# P9.CREATE 多成员创建校验与失败提示

2026-11-12，基线 `15e148f`，用户新建五人会话出现 `PROFILE_UNAVAILABLE`，并询问为何只有两个并发。

## 根因与边界

成员执行器没有全局两个槽限制：`conversation-member-queues` 已覆盖五成员同时执行、同成员后续消息等待，以及不同会话不竞争固定双槽。本次限制来自 `runtime-entry.ts` 的工具目录扫描池（`maxWorkers: 2`）。创建 API 使用 `Promise.all` 并行校验多种工具，第三个不同扫描直接遇到 `io_busy`，对外转为 `PROFILE_UNAVAILABLE`。新增三人、五人创建用例在旧实现均以 HTTP 503 失败，日志 `/tmp/am-profile-create-red.log`。

创建前现在按成员顺序逐一校验，避免单次创建耗尽扫描池；所有校验通过才保存，保持成员顺序、主成员与 requestId 幂等。执行器与成员队列未修改，扫描 worker 数也未扩大。这不承诺外部 CLI/服务商永不限流，其他并行扫描仍可返回繁忙。

前端父组件原先吞掉创建异常并设置全局 Alert，使新会话内的中文错误翻译失效，且全局提示与满高页面叠加造成溢出。异常现交回新会话处理，输入区显示带图标的紧凑中文提示，保留成员、输入、附件及重试请求身份。

## 定向验证

按用户要求只做受影响范围，未全量或重复外审。各次结果独立报告，重叠不累加：

| 检查 | 命令 / 范围 | 结果与证据 |
| --- | --- | --- |
| 红灯 | 新增 `conversation-create-validation`，真实双 worker + HTTP/SDK，临时目录模型目录夹具 | 2/2 按预期失败 `PROFILE_UNAVAILABLE (503)`；`/tmp/am-profile-create-red.log` |
| 首轮回归 | `node --test dist-node/tests-node/{conversation-create-validation,conversation-provider-validation,conversation-member-lifecycle,workspace-conversation-ui,studio-discovery}.test.js` | 45 通过 / 1 失败；`/tmp/am-profile-tests.log`。失败为 HEAD 已过时的 agy 不支持 / Cursor 目录断言，不能计通过 |
| 修正后回归 | `node --test dist-node/tests-node/{conversation-create-validation,conversation-provider-validation,conversation-member-queues}.test.js` | 26/26；`/tmp/am-profile-retest.log`。仅校准过时测试断言，未改 provider 支持实现；覆盖五成员并发及同成员 FIFO |
| Node 编译 | `npx tsc -p tsconfig.json`、`node scripts/rewrite-package-imports.mjs` | 退出 0；`/tmp/am-profile-node.log` |
| Studio 类型 | `npx tsc -p apps/studio-web/tsconfig.json --noEmit` | 退出 0；`/tmp/am-profile-web-types.log`，后续只改测试，证据复用 |
| 前端 / 包边界 | `npm run build:studio-frontend`、`npm run check:boundaries` | 退出 0；`/tmp/am-profile-build.log`、`/tmp/am-profile-boundaries.log` |
| 真实 React 错误复验 | 本地内存 HTTP 夹具强制创建 503，不写正式会话 | 旧版英文全局错误、主区674/754px溢出；新版仅“工具配置暂时无法读取，请稍后重试。”及图标，674/674px无溢出，草稿保留；`/tmp/am-profile-ui-{before,after}.json` |

最终自审与 `git diff --check` 通过。首轮其余三份未改代码对应的通过证据复用，不为提交再跑一次。

## 试用安装与原生核对

仅更新 `/Users/zz/Applications/AgentMesh Workspace Client Verified.app` 的 runtime 和 frontend。runtime 构建与原包仅创建 API 文件内容不同；其他 Resources 摘要保持。正常后台继续退出后，认证确认 clients/active/unknown 为0，按精确 instance/epoch 停止208实例，再换资源；重开后 epoch209、clients1、active/unknown0、认证身份匹配。源/暂存/安装摘要一致、ad-hoc签名及 deep/strict 验证退出0。备份 `profile-create-1794495942764` 保留；本轮暂存精确删除、夹具主动停止（退出130）。安装命令 `node /tmp/am-profile-create-install.mjs install`、`verify` 均退出0；脱敏摘要见同名 JSON。

更新前用户已增加到五位，原生逐项恢复：Codex/gpt-6.1-sol/默认；OpenCode/zz-tokenhub/deepseek-flash/xhigh，自定义名 deepseek-flash；Antigravity/gemini-3.8-flash-medium/medium，自定义名 gemini-3.8-flash；Claude/claude-3-5-haiku/默认；Claude/claude-3-5-haiku-20241022/默认。其余三位保留模型自动名，主第一位、当前第五位，空标题、原输入完整、无附件、配置展开，最多5位按钮禁用。截图 `/tmp/am-profile-create-native.png`，AX `/tmp/am-profile-create-native.ax.txt`。未自动发送、邀请或调用模型，无系统权限弹窗。

安装包额外验证 `node /tmp/am-profile-installed-create.mjs` 退出0：独立临时 authority/workspace/runtime，使用安装包 API/SDK、真实双 worker 与真实五位工具配置，创建、顺序、主成员、配置与幂等均通过，无消息、未启动执行器、无模型调用，临时目录已清理；`/tmp/am-profile-installed-create.{log,json}`。首次 stdin `--input-type=module` 验证启动方式使 worker 继承不适用参数，直接诊断为 `ERR_INPUT_TYPE_NOT_ALLOWED`，退出1；改为 `.mjs` 后通过，未为此修改产品代码。失败另存 `/tmp/am-profile-installed-harness-failure.json`，不计产品通过证据。

正式 App、全局 CLI 未改；不发布、不推送。本切片完成不关闭物理触控板轻触、P9.SYSTEM有效外审及P7.Z既有 deleted 残留门禁。唯一下一步仍真实触控板轻触复核，通过后回 P7.Z，整体 `not_ready`。
