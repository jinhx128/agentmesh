# P9.CATALOG 启动工具目录缓存

用户要求：应用启动时全量读取工具、模型、推理等级；打开成员配置时不重复读取。2026-11-12实施，根plan.md为唯一状态源。

根因：WorkspaceClient新会话入口、InviteMember和MemberActions各自读取工具列表，MemberEditor每次挂载/切工具清空目录并重新GET；切成员标签通过key重新挂载，重复扫描且短暂只显示工具默认强度。

## 实现

- 每个StudioApiClient共享一份内存目录；WorkspaceClient启动预读所有受支持工具（包括未安装项的诊断）、模型和逐模型强度映射。弱引用隔离客户端，StrictMode重放/并发load合并，失败不会因打开编辑器自动重试。
- 模型顺序读取，避免占满后台有界发现worker。各工具独立发布结果，单项失败不中断其余目录。
- useSyncExternalStore同步订阅已读快照，新建/邀请/管理成员及切工具均无发现请求，不清空模型、不覆盖已有草稿。邀请历史和成员impact仍实时读取；能力校验语义未改。
- 设置中环境刷新完成后同步刷新目录；失败提示旁可显式刷新。刷新期间保留旧选项，单项失败保留最后成功值；并发刷新合并且串行化，不允许旧启动响应覆盖新刷新。成功工具清单变化会移除失效目录。
- 无新依赖、无后端或协议改动，不调用模型、不改用户数据。

## 验证与证据

先写6项缓存行为测试，旧实现6/6红灯（缺共享目录，`/tmp/am-tool-catalog-red.log`）。补初始失败恢复与未安装/不支持项后共8项；最终与既有UI/邀请关联共39/39，`/tmp/am-tool-catalog-tests.log`。

命令：

```sh
npx tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs
node --test dist-node/tests-node/conversation-tool-catalog.test.js dist-node/tests-node/workspace-conversation-ui.test.js dist-node/tests-node/conversation-invite-ui.test.js
npx tsc -p apps/studio-web/tsconfig.json --noEmit
npm run build:studio-frontend
npm run check:boundaries
git diff --check
```

均退出0；开发中首次编译因移除共享WorkspaceView仍使用的ToolOption类型import退出2，恢复import后通过。Node构建顺序执行，没有删除dist-node或并行Node构建。前端日志`/tmp/am-tool-catalog-frontend.log`，边界日志`/tmp/am-tool-catalog-boundaries.log`。

真实React/Mantine合成fixture：首次启动1份工具列表+4份模型目录共5次；新增两成员、四工具切换、成员标签切换、邀请和管理成员打开后仍5次。显式刷新再增加5次，新增模型出现，已选alpha/high保留；未发邀请或消息。请求证据随安装JSON保存；fixture已停止，临时tab关闭。

只更新`/Users/zz/Applications/AgentMesh Workspace Client Verified.app`前端，备份`/Users/zz/.local/share/agentmesh/app-backups/tool-catalog-1794459604050`，安装摘要和严格签名通过，其余Resources摘要不变。首次安装前OWNER缺失，退出1且未替换资源；重开并再次核对空闲后台、退出窗口后安装成功，不声称初始runtime实例保持。最终epoch195身份头/status/impact匹配、active/unknown均0；未主动停止runtime。原生新会话第一/第二成员均立即显示缓存模型选项，已恢复第一位Claude/claude-sonnet-5-5/工具默认、第二位Claude未选模型、空名称/输入、当前第二标签；未提交用户配置，无系统权限弹窗。安装暂存已精确清理，备份保留。

自审核对刷新合并、快照不可变、失败保留、客户端隔离和草稿更新；本小切片无独立外审，未重跑1703项全量，未发布/推送/覆盖正式App或全局CLI。设置按钮的目录刷新接线经源码核对，实际GUI刷新演练使用目录诊断旁“刷新工具”，不冒称完整设置面板外部环境扫描通过。

证据：[安装与请求摘要](P9-tool-catalog-install-20261112.json)，原生截图`/tmp/am-tool-catalog-native.png`。本切片完成后唯一下一步回P7.Z；既有deleted清理残留及整体有效独立外审缺口继续保留，P7仍not_ready。
