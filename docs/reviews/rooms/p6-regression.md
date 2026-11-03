# P6.1 故障、规模与跨端回归

日期：2026-11-02～2026-11-03。P6.1结论 `ready`：已修复扫描阻塞，全量1048/1048、新native构建、真实浏览器/Desktop验证和独立最终复核通过。产品仍 `not_ready`，尚有P6.2/P6.Z/P7。

## 环境与范围

- macOS 27.0（26A428）、Apple Silicon arm64、Node 24.15.0。
- 基线提交 `c5e25bd`，分支 `codex/collaboration-rooms`。新增固定规模回归，不调用模型。
- P5.3 的真实 Opus 双目标交付与恢复证据见 `p5-general-studio.md`；本次固定样例不替代真实提供方证据。
- Windows、Linux 原生 Desktop 未实测；其他 provider 未由本轮获得开放资格。群内工具和工作目录执行仍未开放。

## 规模样例与结构断言

`tests-node/fixtures/rooms/scale.ts` 使用真实 RoomStore/RoomService 创建 10 个群，每群 8 成员、10,000 事件、1,000 消息、80 历史回合/快照、20 成果版本和 20 复核。历史回合与复核均为合成数据，分批写入，每批不超过 500 事件。

`tests-node/room-regression.test.ts` 验证：

- 起点、事务边界、中段、尾部在 limit=1/100/500 下连续且无重复、无跨群内容；本页消息与事件对应。
- 消息 blob 读取次数不超过二分定位加本页消息数量；overview 不读取历史消息正文。
- 重新打开 store 和 HTTP server 后 revision、cursor、实体及历史保持一致；工作区发现时间不属于持久群状态，不参与同值断言。
- 64 KiB 最终输入上限、UTF-8 字节数与 SHA-256 一致；硬约束和触发消息保留，预算省略项不进入实际注入来源。
- HTTP 返回 10 群，首屏最近 200 个事件；overview 含历史元数据和 8 条最新成员活动，无消息正文。

专项命令：`./node_modules/.bin/tsc -p tsconfig.json && node scripts/rewrite-package-imports.mjs && node --test dist-node/tests-node/room-regression.test.js`。最终退出 0，1/1 通过，约 133 秒；日志 `.agentmesh/p6-scale-final.log`。首轮仅重启比较失败，原因是测试包含工作区发现时间；修正为比较稳定工作区身份后通过，未修改生产逻辑。

## 实测数据与局限

以下为本机单轮专项样例，非性能服务承诺。计时不作为脆弱的 CI 毫秒阈值。

| 项目 | 结果 | 限定 |
| --- | --- | --- |
| 10 群初始化 | 122 秒 | 真实落盘和多批事务，不属于读取延迟 |
| runtime overview | 6.6–20.5 ms；92 blobs / 30,573 bytes | 统计 blob，不含索引/事件文件 I/O |
| prepare | 446–524 ms；1,240 blobs / 约 2.045 MB | 仍会读取完整 Room 状态，不是常量 I/O |
| 最终 prompt | 65,094–65,110 bytes | 小于 65,536 bytes |
| HTTP overview＋最近历史 | 22.4 ms | 本机两次顺序请求 |
| HTTP 返回正文 | overview 52,554；history 109,685 bytes | 当前固定历史元数据规模 |

已知增长路径：上下文准备先读取完整状态，再筛选和计入预算；overview 仍返回全部历史 task/turn/artifact/review 元数据。最终 prompt 和历史页数量有界，不代表任意历史规模下的内存或磁盘读取有界。heap delta 受垃圾回收影响，不当作峰值内存或线性增长证明。当前没有基于单次数字引入存储重构。

## Desktop 实测进展

已从本分支构建实际 native `.app`：`npm run studio-desktop:package:dev` 和 `cargo tauri build --config apps/studio-desktop/src-tauri/tauri.conf.json --bundles app --debug --no-sign --ci`，均退出 0。日志 `.agentmesh/p6-desktop-package.log`、`.agentmesh/p6-desktop-tauri.log`。

通过桌面工具启动构建目录中的 AgentMesh.app，确认有协作群导航和创建表单。未替换 `/Applications/AgentMesh.app`，未把已安装旧版作为本分支验证。新 sidecar 端口 56627；页面停留在活动加载，HTTP health 连接后无响应。

进程采样 `.agentmesh/p6-native-sample.txt` 显示 JS 主线程阻塞于 `fs.ReadDir → scandir → open`。macOS tccd 记录新 native app 请求 `SystemPolicyDocumentsFolder` 并停在 `AUTHREQ_PROMPTING`；默认工作区来自全局注册表的最近项目。桌面工具拒绝操作 UserNotificationCenter，已请求用户手动拒绝该提示。未授予目录权限、未改动系统保护。此处仅证明构建/启动与部分界面可见，不证明 Desktop 功能验收通过。

## 11月2日检查点（已由下节续验）

- 最终全量 Node 回归已补齐：`node --test --test-concurrency=4 dist-node/tests-node/*.test.js`，1048/1048，0 失败/跳过，约 285 秒，日志 `.agentmesh/p6-full-fixed.log`。
- 浏览器规模、切群、历史加载、刷新/重连：样例及隔离服务器已准备，固定服务脚本 `.agentmesh/p6-scale-ui.mjs`；UI 工具无法连接，尚未实测。
- Desktop 在隔离测试目录的读取、交互和重启验证：待系统提示处理及阻塞调查。
- 独立增量代码复核：native reviewer `/root/room_contract_review` LGTM；最终 P6 跨端门禁仍未通过。AgentMesh `workflow-20261102184116` 收录复核与未完成项。

## 扫描阻塞的定位与修复

独立只读调查确认：Runs/Calls 的 HTTP 列表在主线程同步跨工作区枚举目录，与本次 `HTTP parser → Array.flatMap → fs.ReadDir` 采样匹配；仅凭原生栈不进一步断言是两者中的哪一个。协作群启动发现、列表和 locate 也有同类同步目录读取风险。health 本身不访问文件，只是被同一事件循环拖住。

新增 app-server 内部只读 discovery worker，复用原有 SDK 列表逻辑和 Room 目录安全校验。Runs/Calls 请求及 Rooms 发现/list/locate 在 worker 中完成扫描；运行时 session/supervisor/lease 与写入仍由原所有者管理。最多 4 个 worker，相同请求共享结果，10 秒超时返回明确不可用；超时后只有实际 exit 才释放槽，不无限创建替代。服务关闭拒绝待办、取消扫描并 unref，不等待潜在阻塞的内核读取。此修复针对后台目录发现，不宣称所有显式文件操作都已异步化。

Desktop host/server 支持显式 workspaceRegistryPath，供嵌入宿主与隔离验证使用；默认仍是用户原注册表。共存测试改用独立 registry，避免其启动扫描触达用户其他项目；没有修改用户权限或全局配置。

回归 `studio-discovery.test.ts` 通过独立 server 子进程和继承到真实 worker 的 fs 预加载钩子，令指定目录的同步 readdir 阻塞 2 秒；父进程在确认进入阻塞后，要求 health 在 500 ms 内返回。Runs/Calls/Rooms 三项在修复前均因 health 超时失败，修复后均通过；另测重复扫描合并、并发饱和、超时后恢复、权限拒绝和关闭。日志 `.agentmesh/p6-discovery-red.log`、`p6-discovery-green.log`、`p6-discovery-targeted.log`（90/90）、`p6-discovery-isolated.log`（29/29）。

首次全量日志 `.agentmesh/p6-full.log` 为 **1038 通过、1 失败**：Desktop 共存文件因扫描实际用户注册表长时间阻塞，被主控中止，不能宣称全量通过。该轮规模专项独立子测试通过（275 秒）；并发落盘会明显放大耗时。本次修复后全量已重新通过 1048/1048，不抹去首轮失败记录。

已终止本次启动的 native 测试 app/sidecar 和旧固定服务器，未操作已安装旧版 app；结束测试进程不代表用户授予或拒绝了系统权限。新版固定服务器已用隔离注册表启动。随后桌面/浏览器控制工具连续连接超时（重置后仍失败），因此新版 UI、Desktop 读取与重启证据仍待补，不能从 API 测试推定通过。

修复后的 `npm run studio-desktop:package:dev`、`cargo tauri build --config apps/studio-desktop/src-tauri/tauri.conf.json --bundles app --debug --no-sign --ci` 均退出 0，日志 `.agentmesh/p6-desktop-package-fixed.log`、`p6-desktop-tauri-fixed.log`。这是未签名开发构建，没有安装、推送或发布。

Git 的 status/diff/check 同样出现阻塞；采样 `.agentmesh/p6-git-sample.txt` 定位到 `read_gitfile_gently → is_git_directory → open`，系统 tccd 日志也记录了以 Codex app 为责任进程的访问请求。这里只确定仓库元数据读取阻塞，不把它笼统归为产品扫描 bug。已结束本次发起的阻塞只读 Git 进程，保留全部文件。尚未完成 git diff --check 和提交；精确文件读取与构建可正常进行。P6.1 不勾完成，下一步为恢复环境后补真实 UI/Git 检查及提交。

## 11月3日恢复环境后的真实跨端续验

Git与UI工具已恢复；未修改OS保护或代用户授予任何权限。恢复前后12个P6文件hash核对，产品源码与1048/1048基线一致，仅证据文档更新；今日重新跑 `node --test dist-node/tests-node/studio-discovery.test.js dist-node/tests-node/studio-distribution-coexistence.test.js dist-node/tests-node/room-api.test.js`，29/29，退出0（`.agentmesh/p6-resumed-targeted.log`）；`git diff --check`无输出。

### 浏览器

- 保留的10群规模样例，服务使用隔离registry、autoStart=false、0次模型调用。下拉可见10群，切换第7群到第1群，8名成员、职责、比较资料任务和当前目标正确。
- 最近页实际显示消息9810～10000，共20条（对应最近200事件）；“加载更早记录”显示9610～9800前一页，而非首次渲染全部1000正文。刷新后重开协作群恢复第1群和页签，最近页仍9810～10000。
- 任务页展示负责人和验收要求；成果页展示20版本与尚未采纳状态，不能完成目标；时间线可分页。上下文预览20588 bytes，来源完整性和宿主未知分别标明，1001项未注入/脱敏，未启动调用。该预览未选择触发消息，不与专项64KiB触发输入数字混淆。
- 固定样例目标运行时长已过一天，因此明确显示预算耗尽/服务离线；这不是活模型运行证据，也没有为了截图绕过预算。
- 浏览器服务退出时显示“连接中断”并保留已加载内容；重启相同fixture后自动重连，错误提示消失，仍显示第1群及消息9810～10000，没有重复/缺失。
- 截图：`screenshots/p6-scale-overview.png`、`p6-scale-restored.png`、`p6-scale-reconnected.png`。

### 实际 native Desktop

- 使用工作树内新构建的 `.app`，不是已安装旧版。测试前仅通过正常registerWorkspace添加保留的非Documents固定验收目录；不改动其他用户项目。已完成目标、两份用户固定成果，0次模型调用。
- 首启动受目录可访问性影响显示明确扫描超时，界面可继续操作；随后重新读取成功，活动列表与协作群均正常显示。未把该首轮超时隐藏为“始终成功”。
- 原生交互验证切群、选择“方案与实施文档联合交付 · 已完成”、两项已采纳、各1版本、用户验收清单v1；打开指定成果显示固定正文、hash、未执行标签和复核状态；成员页正确展示主持/研究员职责；历史上下文只读，完整时间线保留14条事件。
- Cmd+Q正常退出后，原native PID63235与sidecar63284均退出，58851端口不再监听。重新启动PID78203/78238、端口54840，重新选同群和历史目标，两项验收及版本仍一致。
- 限制：native重启后动态端口改变，浏览器origin不同，本地群/目标选择不跨该重启保留；需要重选，持久业务数据保留。本次不宣称跨端口UI偏好持久化。
- 截图：`screenshots/p6-desktop-deliveries.png`、`p6-desktop-artifact.png`、`p6-desktop-members.png`、`p6-desktop-restart.png`。

复核workflow：`workflow-20261103165050`。先前`workflow-20261102184116`的not_ready作为历史检查点保留，不倒改失败/未验证记录。

最终只读复核LGTM，未发现Must/Should/Nit；运行包hash、截图、日志和native落盘state/body hash相互吻合。实测规模第1/7群因时长预算到期追加2条budget.changed事件（sequence10002），原一万条固定历史未变。测试结束已正常退出native并停用本次临时fixture注册；原用户项目与安装态未修改。验证支持P6.1收尾，下一步P6.2。
