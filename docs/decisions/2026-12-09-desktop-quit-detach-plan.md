# 退出 App 不再停止后台服务 技术计划

## 1. 背景

- 当前现状（已核实）：
  - 桌面 App 的关窗、⌘Q、Dock「退出」、macOS 系统退出，都走 `request_desktop_quit`（`apps/studio-desktop/src-tauri/src/lib.rs:94`），弹出 `DesktopQuitDialog`。
  - 退出框只有「取消」和「停止并退出」。点「停止并退出」后，先调 `stopInspectedDesktopRuntime` 停共享服务（`apps/studio-web/src/features/desktop/DesktopQuitDialog.tsx:44`），再调 `desktop_quit_confirm` 关闭 sidecar 并退出。文案写明「退出将停止本机 AgentMesh 服务，包括其他窗口和 CLI 正在执行的工作」。
  - CLI 的 call/run/flow 等命令由共享服务派生的 worker 执行（`packages/cli/src/commands/service.ts` 的 `routeCliExecution`）。服务一停，CLI 收到 `SERVICE_STOPPED`、退出码 130（`packages/runtime/src/service/cli-worker.ts:239`）。
  - 共享服务以 `detached: true` 启动并 `unref()`（`packages/runtime/src/service/client.ts:150`），不依赖 App 进程存活。空闲判断要求：没有客户端租约、没有进行中的请求、CLI worker 和会话执行器都空闲，且已空闲 5 分钟（`packages/runtime/src/service/server.ts:241`，`packages/app-server/src/runtime-entry.ts:113`）。客户端租约默认 60 秒过期（`server.ts:10`）。
  - sidecar 收到 stdin EOF 后，只调用 `runtime.detach()` 释放自己的租约，不停服务。已有测试覆盖：`tests-node/desktop-runtime-lifecycle.test.ts:132`。
  - 应用内更新重启（`RESTART_EXIT_CODE`）已经走「断开、保留工作」路径（`lib.rs:345-356`）。
- 问题来源：用户要求关闭 App 不影响 CLI 正在执行的工作。2026-12-09 与 GPT 6.2 Astra 讨论后选定「方案一：只改退出语义」（AgentMesh call `call-c15caa829c7291b491dd43a73b3047844821756d`，已采纳）。Codex 桌面版也是同样的模式：App 退出不影响终端里的 CLI 和后台 daemon。
- 计划维护：本文件是本任务唯一的事实源。执行中的进度记录、审查结论、决策都写回本文件。

## 2. 目的

- 要达成：普通退出 App 只断开 App 自己，不停共享服务；「停止后台服务」改为显式操作。
- 成功标准：
  1. CLI 发起一个长任务，期间按 ⌘Q 或点关窗按钮：App 直接退出、不弹确认框，CLI 任务正常完成，退出码 0。
  2. 重新打开 App，运行记录里能看到这条任务，且只有一条。
  3. 「设置 → 恢复」里的「停止后台服务并退出」仍弹出影响确认框。确认后服务停止、App 退出，正在执行的 CLI 任务返回 130 和 `SERVICE_STOPPED`。
  4. 服务无响应时普通退出也能完成，不会卡住。
- 入口门槛：
  - 工作区里有大量其他任务的未提交改动（`git status`），其中 `ManualView.tsx`、`RecoveryCenter.tsx` 与本任务有关。开工前向用户确认怎么处理，不得 stash、revert 或覆盖这些改动。
  - 本机需要有 Rust 工具链，能 `cargo build` 桌面外壳。
- 不解决：
  - 不改共享服务的归属、版本策略或空闲规则。
  - 不改 CLI 的执行方式。
  - 不做「App 导出 CLI 到 PATH」。
  - 不做退出时的后台工作通知（Dock 角标、系统通知）。
  - 不改浏览器版 `agentmesh studio`，它关页面本来就只断开。

## 3. 边界与约束

- 影响范围：桌面外壳的退出状态机（Rust）、退出确认框、设置的恢复页、使用手册、README、客户端协议文档、AgentMesh Skill 模板、相关测试。
- 技术约束：
  - 前端只能走 App Server HTTP 接口和 Tauri 命令（`npm run check:boundaries`）。
  - 新增的 Tauri 命令要加进 `apps/studio-desktop/src-tauri/permissions/desktop-preferences.toml` 的 `commands.allow`。
  - macOS 系统退出（`terminate:`）需要回复 `macos_quit::reply(true/false)`，否则系统会一直等待。
- 已定决策：
  - 关窗按钮、⌘Q、Dock「退出」、系统退出，都走同一条「断开退出」路径，不弹框。关窗即退出 App，与现在一致，不改成「隐藏到 Dock」。
  - 「停止后台服务并退出」放在「设置 → 恢复」页顶部的新卡片里，复用现有退出框和停止流程。原因：`stopRuntime` 成功后，这个 App 实例的连接就不能再用了（`desktop-runtime-lifecycle.test.ts:203`），停服后只能退出，所以把停服和退出做成一个动作。
  - CLI 保留 `agentmesh service stop`。
- 假设：断开时 sidecar 释放租约一般在 1 秒内完成。即使超时，租约最多 60 秒后自动过期，服务照样能空闲退出。
- 阻塞问题：无。

## 4. 怎么做

- 总体方案：
  1. Rust 退出状态机拆成两种模式：
     - 断开退出：关闭 sidecar 的 stdin，最多等 5 秒确认退出；超时也继续退出，并写一条 `sidecar.log`。然后放行退出。
     - 停服退出：保留现在的弹框、`presented` 门禁和确认流程。
  2. 新增 Tauri 命令 `desktop_stop_request`：开始停服退出流程，并向前端发 `agentmesh:stop-requested` 事件。
  3. 前端退出框只响应 `agentmesh:stop-requested`，标题和文案改为「停止后台服务并退出」。
  4. 恢复页新增「后台服务」卡片，显示进行中和待核对的数量（复用 `watchDesktopWork`），提供「停止后台服务并退出…」按钮。
- 替代方案：
  - CLI 改回本地执行：要另外补跨进程取消、请求去重、结果未知核对和历史登记，代价大。
  - App 使用完全独立的状态根：`config.toml` 固定在 `~/.config/agentmesh/`，不随 `AGENTMESH_HOME` 隔离；两个状态根同时写同一个工作空间会互相看不到写许可。
  - 退出时仍弹框，但默认选「保留后台」：多一次点击，而且和 Codex 等工具的习惯不一致。
- 文件 / 模块规划：
  - 修改 `apps/studio-desktop/src-tauri/src/lib.rs`（退出状态机、新命令、单元测试）
  - 修改 `apps/studio-desktop/src-tauri/permissions/desktop-preferences.toml`
  - 修改 `apps/studio-web/src/features/desktop/DesktopQuitDialog.tsx`
  - 新增 `apps/studio-web/src/features/desktop/BackgroundServicePanel.tsx`
  - ~~修改 `WorkspaceSettingsView.tsx:162`~~。偏差：提交 `823d9ca` 把恢复中心从设置页移进了「运行记录」（`WorkspaceClient.tsx`），所以卡片改为在 `WorkspaceClient.tsx` 的恢复中心页签里、`RecoveryCenter` 上方挂载；`RecoveryCenter.tsx` 不改。用户可见入口变为「运行记录 → 恢复中心 → 后台服务」。
  - 修改 `apps/studio-web/src/features/manual/ManualView.tsx:219-226`、`tests-node/studio-ui.test.ts:1332-1334`
  - 修改 `README.md:27`、`docs/diagnostics/workspace-clients.md:59`、`packages/skills/agentmesh-skill/SKILL.md:24`
  - 新增测试用例，放在 `tests-node/desktop-runtime-lifecycle.test.ts` 或 `tests-node/runtime-service-cli-worker.test.ts`
  - 新增 `changelog/2026-12-09.md`，沿用已有格式
- 数据 / 配置 / 接口变化：新增 Tauri 命令 `desktop_stop_request`，事件 `agentmesh:quit-requested` 改名为 `agentmesh:stop-requested`。HTTP 接口不变。

## 5. 完整计划

### P1. 退出与停服解耦

- [ ] P1 阶段完成门禁（仅在 `P1.Z` 完成审查、日志和 commit 后勾选）。未勾选：最后一轮阶段复审结论为 `not_ready`，其意见修复后按用户决定不再复审；全量 `npm test` 未跑；App 内显式停服未手工验收。
- 阶段目标：普通退出只断开；停服成为显式操作；文档和测试同步。
- 阶段门禁：P1.1 到 P1.4 完成，并且 P1.Z 收尾校准通过。

- [x] ~~P1.1 Rust 退出状态机拆成「断开退出」和「停服退出」~~
  - Slice：`P1.1`
  - 依赖：无
  - 文件：`apps/studio-desktop/src-tauri/src/lib.rs`、`apps/studio-desktop/src-tauri/permissions/desktop-preferences.toml`
  - 目标：关窗、⌘Q、Dock 退出、系统退出时直接断开并退出；新增显式停服入口。
  - 动作：
    1. `DesktopQuitState` 增加模式字段，区分 `Detach` 和 `Stop`。`begin()` 仍负责去重，进行中的退出不能被再次触发。
    2. `request_desktop_quit` 改为断开退出：在后台线程调用 `DesktopSidecar::stop`，超时改为 5 秒；超时也继续，并写 `SidecarLog`。然后设置 `authorized = true`，macOS 回复 `macos_quit::reply(true)`（失败则 `app.exit(0)`），非 macOS 直接 `app.exit(0)`。不再发 `agentmesh:quit-requested`，也不走 3 秒 `expire_unpresented`。
    3. 新增 `#[tauri::command] desktop_stop_request`：进入 `Stop` 模式，显示并聚焦窗口，发 `agentmesh:stop-requested`，保留 3 秒未呈现自动过期的逻辑。
    4. `desktop_quit_presented`、`desktop_quit_cancel`、`desktop_quit_confirm` 只对 `Stop` 模式生效；`desktop_quit_cancel` 只在系统退出触发时才需要 `macos_quit::reply(false)`。`Stop` 模式由用户在 App 内主动发起，没有待回复的系统退出，不要误调 `reply`。
    5. `ExitRequested`（`lib.rs:345`）未授权、且不是更新重启时，走断开退出，不再弹框。
    6. 把 `desktop_stop_request` 加进权限文件。
    7. 改写 `#[cfg(test)]` 里两个退出状态测试，并补充：断开退出不需要 `presented`；重复退出只执行一次；`Stop` 模式未呈现会过期且不授权；断开退出不能被当作 `Stop` 模式确认。
  - 产出：Rust 代码和单元测试。
  - 验证：`cargo test --manifest-path apps/studio-desktop/src-tauri/Cargo.toml`；`cargo build --manifest-path apps/studio-desktop/src-tauri/Cargo.toml`。如果 cargo 因 sidecar 资源缺失失败，在进度记录里写明原因和替代验证。
  - 审查方式：外审
  - 审查判定依据：改变用户退出行为和进程生命周期，涉及 macOS 系统退出回复，失败时可能导致 App 无法退出或卡住系统关机。
  - 审查：重点看退出能否卡死、重复退出、系统退出回复是否成对、更新重启路径不受影响。已接受的问题必须修复。
  - 外审执行：按 `agentmesh` skill，用 `agentmesh call --agent a-43b80078`（Codex GPT 6.2 Astra High）只读审查本 slice 的 diff。
  - 外审失败策略：重试一次，或换 `a-4fe00e0b`（Claude Code Opus 5.5）；仍失败就标 `needs_decision`，不降级自审。
  - 证据：cargo 输出、审查 call_id 和结论。
  - 进度记录：状态：完成，已提交 `07c84cc`；两轮外审及两轮阶段审查中涉及本 slice 的意见均已处理。验证：`cargo test` 19/19、`cargo build` 通过（需先 `npm run build` 和 `sidecar-bundle.js --verify` 生成 sidecar 资源）。第一轮外审 `call-a60623a90aa92a17b303d8d7dd9b32beec7bf92a`（Astra，已 accepted）提出 3 条 Must Fix，核实后全部接受并修复：① 已授权后再收到系统退出时同步 `reply(true)` 早于 `NSTerminateLater` 返回 → `request_desktop_quit` 改为返回 bool，ObjC 回调为 true 时返回 `NSTerminateNow`；② 5 秒超时从拿到锁后才开始计 → 新增 `detach_proxy`，用 `try_lock` 加统一截止时间；③ 停服框打开时 ⌘Q 与「停止并退出」存在竞态 → 新增 `desktop_stop_authorize` 和 `stopping` 标志，前端停服前先原子授权，`stopping` 期间普通退出不再断开，系统退出由 confirm/cancel 回复。与计划的差异：`desktop_quit_cancel` 保留 `macos_quit::reply(false)`，用于回复停服期间到达的系统退出（未在等待时为空操作）。第二轮外审 `call-1dc22945a59f99cc28cb08b2735d0cfd18c8b061`（Astra，已 accepted）提出 4 Must + 1 Should，核实后处理：① 停服 POST 失败后 `stopping` 不释放，⌘Q 与系统退出被卡住 → 新增 `desktop_stop_release`，前端停服失败时调用；页面重载时调 `desktop_quit_cancel` 释放残留状态；② 代理通道已断开时 `stop` 每次都失败、系统退出收不到回复 → `RecvTimeoutError::Disconnected` 视为代理已退出，只有超时才可重试；③ 停服框未授权时 Dock 退出已进入断开，取消却无条件 `reply(false)` → 取消和释放只在 `stopping` 为真时才回复 `false`；④ `RunEvent::Reopen` 仅在 macOS 定义 → 加 `#[cfg(target_os = "macos")]`（基线已有问题，顺带修）。Should Fix（Windows「File → Quit」绕过断开）不处理：桌面版只打包 macOS `app`/`dmg`。修复后验证：`cargo test` 21/21、`cargo build`、`npm run build`、`sidecar-bundle.js --verify`、`check:boundaries`、`git diff --check` 通过；按用户要求未跑 Node 用例。
  - 收尾：标 [x] 加删除线 → 写进度记录 → `git diff --check` → commit → 更新当前下一步。
  - 提交：`修复(desktop)：普通退出只断开桌面代理，停止服务改为显式操作`

- [x] ~~P1.2 前端：停服退出框与「后台服务」卡片~~
  - Slice：`P1.2`
  - 依赖：P1.1（事件名和命令名）
  - 文件：`apps/studio-web/src/features/desktop/DesktopQuitDialog.tsx`、新增 `apps/studio-web/src/features/desktop/BackgroundServicePanel.tsx`、`apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx`
  - 目标：停服只能从设置里显式发起，并保留影响确认。
  - 动作：
    1. `DesktopQuitDialog` 改为监听 `agentmesh:stop-requested`。标题改为「停止后台服务并退出」，正文改为「将停止本机 AgentMesh 后台服务并退出应用，其他窗口和 CLI 正在执行的工作会被取消。」，确认按钮保持「停止并退出」，停止逻辑不变。
    2. 新增 `BackgroundServicePanel`：在 Tauri 环境里显示，非 Tauri 环境返回 `null`。内容包括：说明「退出应用不会停止后台服务；服务在没有工作且空闲 5 分钟后自动退出」；进行中和待核对的数量，用 `watchDesktopWork` 读取，卸载时取消；「停止后台服务并退出…」按钮，点击后 `invoke("desktop_stop_request")`。
    3. `WorkspaceSettingsView.tsx:162` 的 `recovery` 改为在 `RecoveryCenter` 上方放 `BackgroundServicePanel`。
  - 产出：前端组件。
  - 验证：`npm run build:node && npm run build:studio-frontend`；`npm run check:boundaries`；`node scripts/run-node-tests.mjs dist-node/tests-node/desktop-quit.test.js`。
  - 审查方式：自审
  - 审查判定依据：停止逻辑和接口不变，只改触发入口和文案；P1.Z 会统一外审整体行为。
  - 审查：核对事件名、命令名与 P1.1 一致；卡片卸载时停止轮询；非桌面环境不显示。
  - 外审执行：不适用
  - 外审失败策略：不适用
  - 证据：构建和测试输出。
  - 进度记录：状态：完成，已提交 `4dd41fe`（含阶段审查要求的 `runtime-host.ts` 停服期间不重连）。`DesktopQuitDialog` 改为监听 `agentmesh:stop-requested`，停服前调用 `desktop_stop_authorize`；新增 `BackgroundServicePanel`，挂在「运行记录 → 恢复中心」（偏差见第 4 节）。验证：`build:node`、`build:studio-frontend`、`check:boundaries` 通过，`desktop-quit` 5/5 通过。审查：自审，事件名、命令名与 P1.1 一致，卡片卸载时取消轮询，非 Tauri 环境不渲染。
  - 收尾：同 P1.1。
  - 提交：`功能(studio-web)：恢复中心提供停止后台服务并退出`

- [x] ~~P1.3 回归测试：桌面断开后 CLI worker 继续执行~~
  - Slice：`P1.3`
  - 依赖：无，可与 P1.1、P1.2 独立推进
  - 文件：`tests-node/desktop-runtime-lifecycle.test.ts`（或 `tests-node/runtime-service-cli-worker.test.ts`）
  - 目标：用自动化测试锁定「App 退出不影响 CLI 工作」。
  - 动作：参考 `desktop-runtime-lifecycle.test.ts:132` 和 `tests-node/fixtures/runtime-cli-worker-child.ts`（支持 `--sleep`）。新增一个用例：启动 runtime，派发一个 sleep 的 CLI worker 请求；启动桌面 sidecar 再关闭它的 stdin；断言 sidecar 退出码为 0、`statusRuntimeService().state === "running"`、worker 进程仍存活，这个请求没有拿到 `SERVICE_STOPPED`。最后清理 worker 和 runtime。
  - 产出：测试用例。
  - 验证：`npm run build:node && node scripts/run-node-tests.mjs dist-node/tests-node/desktop-runtime-lifecycle.test.js dist-node/tests-node/runtime-service-cli-worker.test.js`
  - 审查方式：自审
  - 审查判定依据：只增加测试，不改运行行为。
  - 审查：断言确实覆盖「worker 存活」，而不只是「服务存活」；测试结束不残留进程。
  - 外审执行：不适用
  - 外审失败策略：不适用
  - 证据：测试输出。
  - 进度记录：状态：完成，已提交 `628c7e5`。`desktop-runtime-lifecycle.test.ts` 新增 "Desktop quit detaches its window while an in-flight CLI worker keeps running"，断言 sidecar 退出码 0、服务 running 且客户端数为 0、worker 仍在运行、CLI 调用方没有拿到结果。验证：`desktop-runtime-lifecycle` + `runtime-service-cli-worker` 22/22 通过。
  - 收尾：同 P1.1。
  - 提交：`测试(desktop)：覆盖桌面断开后 CLI 工作继续执行`

- [x] ~~P1.4 文档、手册与 Skill 同步~~
  - Slice：`P1.4`
  - 依赖：P1.1、P1.2（行为定稿）
  - 文件：`apps/studio-web/src/features/manual/ManualView.tsx:219-226`、`tests-node/studio-ui.test.ts:1332-1334`、`README.md:27`、`docs/diagnostics/workspace-clients.md:59`、`packages/skills/agentmesh-skill/SKILL.md:24`、新增 `changelog/2026-12-09.md`
  - 目标：所有用户可见说明与新行为一致。
  - 动作：
    1. 手册「关闭窗口、退出与停止」条目：body 改为「点击窗口关闭按钮、按 ⌘Q 或从 Dock 选择「退出」会直接退出应用，后台工作继续。」。details 写明：CLI 和其他窗口的工作不受影响；服务空闲 5 分钟自动退出；需要停止时到「设置 → 恢复 → 后台服务」选「停止后台服务并退出」，或在终端运行 `agentmesh service stop`；停止会取消 CLI 正在执行的工作。同步修改 `studio-ui.test.ts` 里 `/窗口关闭按钮[^\n]*退出确认/` 这条断言，标题保持不变。
    2. `README.md:27`、`docs/diagnostics/workspace-clients.md:59` 改成同样的语义。
    3. `SKILL.md:24` 把 "Visible Quit shows cross-workspace impact before cancel, background, or confirmed stop" 改为：普通退出只断开 UI、不停 runtime；停止 runtime 是显式操作（Desktop 设置或 `agentmesh service stop`），会取消 CLI 的工作。不要运行 `skill install --force` 去覆盖用户已安装的全局 Skill，除非用户同意。
    4. `changelog/2026-12-09.md` 按已有格式记录本次行为变化。
    5. `ManualView.tsx` 有其他任务的未提交改动（58-135 行附近）。提交时用 `git add -p` 只暂存本 slice 的 hunk。
  - 产出：文档和测试更新。
  - 验证：`npm run build:node && node scripts/run-node-tests.mjs dist-node/tests-node/studio-ui.test.js`；`rg -n "停止本机共享服务|退出将停止本机|Visible Quit" README.md docs/diagnostics packages/skills apps/studio-web/src` 只应剩下停服框里的描述。
  - 审查方式：自审
  - 审查判定依据：只改文案和文档，测试锁定手册内容。
  - 审查：中文表述一致，不出现两种说法。
  - 外审执行：不适用
  - 外审失败策略：不适用
  - 证据：测试输出和 rg 结果。
  - 进度记录：状态：完成，已提交 `4520f47`。已更新手册「关闭窗口、退出与停止」、`studio-ui.test.ts` 断言、`README.md:27`、`docs/diagnostics/workspace-clients.md:59`、`SKILL.md:24`，新增 `changelog/2026-12-09.md`。入口文字统一为「运行记录 → 恢复中心 → 后台服务」。验证：`studio-ui` 20/20 通过；定向合计 76/76 通过（desktop-quit、desktop-runtime-lifecycle、runtime-service-cli-worker、studio-ui、package-structure、studio-desktop-distribution）。未执行 `skill install --force`，全局 Skill 未覆盖。
  - 收尾：同 P1.1。
  - 提交：`文档：同步退出不停止后台服务的说明`

- [ ] P1.Z 阶段收尾校准
  - Slice：`P1.Z`
  - 目标：整体验证、本机安装验收、阶段外审。
  - 验证：
    1. `npm test`（全量，内含构建）；`npm run check:boundaries`；`cargo test --manifest-path apps/studio-desktop/src-tauri/Cargo.toml`；`git diff --check`。
    2. 按记忆规则更新本机 `/Applications/AgentMesh.app`：rsync `dist-node/packages/`、`dist-node/apps/studio-web/frontend/` 到 App 的 `Contents/Resources/dist-node/` 对应目录；用 cargo 构建产物替换 `Contents/MacOS/agentmesh-studio-desktop`（步骤见 `docs/distribution/studio-macos.md:84-106`）；`codesign --force --deep --sign - --identifier dev.agentmesh.studio /Applications/AgentMesh.app`，再 `codesign --verify --strict --deep`。替换和重启 App 前，先用 `agentmesh service status --json` 和 App 内状态确认没有正在运行的会话回合或任务；有的话先问用户。
    3. 手工验收（对应成功标准 1–4）：
       - 终端发起一个耗时 1–2 分钟的 `agentmesh call --agent <id> --prompt "..." --json`，期间按 ⌘Q：App 直接退出，call 正常返回 `status: success`。
       - 重开 App，运行记录里有且只有这条记录。
       - 再发起一个长 call，在「运行记录 → 恢复中心 → 后台服务」点「停止后台服务并退出」并确认：call 返回 `SERVICE_STOPPED`，退出码 130。
       - 不再有工作时，`agentmesh service status` 显示服务大约 5 分钟后退出。
  - 审查方式：外审
  - 审查判定依据：改变用户退出行为，跨 Rust、前端、文档和 Skill。
  - 审查：对整个 P1 的 diff 做阶段级审查，并给出发布门禁结论（ready / not_ready / needs_decision）。
  - 外审执行：按 `agentmesh` skill，用 `a-43b80078` 只读审查。
  - 外审失败策略：重试或换 `a-4fe00e0b`；仍失败标 `blocked`，不降级自审。
  - 证据：全量测试结果、cargo 结果、手工验收记录、审查 call_id 和结论。
  - 进度记录：状态：手工验收完成（标准 3 跳过）；未跑 `npm test`（用户要求暂不跑用例），阶段外审未做，未提交。
    - 安装：本机 App 已同步 `dist-node/packages/`、前端产物和 cargo 构建的外壳，ad-hoc 重签名，`codesign --verify --strict --deep` 通过；停掉旧服务（epoch 1103）后由新 App 拉起新服务（epoch 1104）。退出用 `osascript ... to quit`，走 AppKit 的 `applicationShouldTerminate:`，与 Dock 退出、系统退出同一入口；⌘Q（自定义菜单项 `desktop-quit`）和关窗（`CloseRequested`）入口不同，未单独手工验证，三者随后都进入 `request_desktop_quit`。
    - 标准 1 通过：Claude Sonnet 5.5 call 进行中退出 App，App 不弹框直接退出，服务 `clients` 由 1 变 0，worker 继续，call `call-f7e6940b0f821f8da0d1c95c85cd64fad96321e2` 返回 `success`、exit 0。另跑 3 轮带 call 的退出，均在 0.3 秒内退出、call 全部成功；无 call 时 2 轮均 0.2 秒。第一轮实测主进程 12 秒仍未退出（代理已在约 1 秒内正常断开），之后 5 轮未复现，原因未定位，列为待观察。首次尝试用的 OpenCode Deepseek（`a-5b94498c`）失败，单独复现确认是本机 opencode v2.4.6 不认 `--variant` 参数，与本任务无关。
    - 标准 2 通过：重开 App 后，该 call 在活动目录 `calls/` 下只有一个目录，`call-run-index.json` 中只出现 1 次。
    - 标准 4 通过：`kill -STOP` 冻结服务后退出 App，5.2 秒退出（5 秒上限），`sidecar.log` 记录 `quit continued before the proxy confirmed detach`；恢复服务后代理已退出、服务仍在运行。
    - 标准 3 跳过（用户 2026-12-09 决定）：需要在 App 界面点击，本机 osascript 没有辅助功能权限，无法代点。自动化覆盖仅有 `desktop-quit` 测试、`cargo test` 状态机单测和本次自审，App 内停服流程未经手工验证。验收期间用户自行退出了 App，后台那个长 call 仍返回 `success`、exit 0，可作为标准 1 的补充证据。
    - 空闲退出通过：最后一个 call 在 23:13:26 结束，App 已退出、服务 `clients` 为 0，服务于 23:18:27 自行退出（约 5 分钟），之后 `service status` 为 `absent`。
    - 阶段外审 `call-d7b569f855c4c45d47a3959a9e59a54619a85c13`（Astra，已 accepted）：Gate `not_ready`，2 Must、6 Should、1 Nit。第一次调用因全局 CLI 1.0.2 读不了新数据里的 `titleAuto` 字段、服务起不来而失败，改用仓库构建的 CLI 重跑。核实后处理：
      - Must：页面重载会调用 `desktop_quit_cancel`，打断已确认的停服 → 删掉这次调用；新增 `desktop_stop_state`，重载后重新打开停服框。若停服请求已发出，结果未知，就释放这次授权，并提示用户核对后重试。
      - Must：服务已停但代理超时，或停服请求一直没有结果，系统退出会一直等待 → 停服期间收到的退出请求先推迟（`quit_deferred`），不再被拒绝；停服完成时随之退出，失败、取消、页面重载或 60 秒内没有结果（`STOP_CLAIM_TIMEOUT`，按授权代次）时按普通退出执行，系统退出只回复一次。确认停服后代理最多再等 10 秒，超时照常退出并记日志。
      - Should：12 秒未退出 → 根因未定，在 `sidecar.log` 记录退出请求、代理断开、主线程授权和系统回复、`ExitRequested` 的时间，复现后再定位。
      - Should：通知通道 `Disconnected` 被当作代理已退出 → 新增 `launched` 标志，只有从未启动过代理时才视为已退出。
      - Should：后台服务卡片的数量首次读到后不再刷新 → 改为每 5 秒刷新。
      - Should：回归测试没验证 worker 自然完成 → fixture 新增 `--brief-sleep`（4 秒后自行结束），断言 CLI 拿到 exit 0 和 worker 的输出。
      - Should：Skill 和协议文档把「先展示影响」也算到了 `agentmesh service stop` 头上 → 改成只有桌面入口才预览影响并确认。
      - Should：验收记录写的入口不准确 → 已校正；⌘Q 和关窗没单独手工验证。
      - Nit：changelog 里的 Rust 测试数 → 改为 23/23。
    - 第一次修复后验证：`cargo test` 23/23、构建检查通过；定向 Node 76/76（用户同意后跑，37 秒）。
    - 阶段复审 `call-bfad2d86362b45f9046081410cd761b40d20ad50`（Astra，已 accepted）：Gate `not_ready`，3 Must、4 Should、1 Nit。核实后处理：
      - Must：重载或 60 秒超时释放授权后，迟到的停服成功无法完成退出 → `desktop_quit_confirm` 不再要求停服框和授权状态：服务已停就进入最终退出（`begin_final_exit`），只剩关闭代理；退出由 `commit_exit` 只执行一次，原 `authorized` 改为不可回退的 `exiting`。重载后的停服框新增「直接退出」，结果未知时也能退出。
      - Must：释放和取消没有核对授权代次 → `desktop_stop_authorize` 返回代次，`desktop_stop_release` 和 `desktop_stop_state` 都带代次，旧代次的释放不生效。
      - Must：停服期间卡片轮询或迟到的影响查询会重连，可能拉起新服务 → `runtime-host` 从第一次停服请求起不再重连，也不再取控制端点；卡片在停服框打开时不轮询。
      - Should：代理超时后进程可能残留 → 记录代理 pid；退出等待超时就对该 pid 发 `kill -KILL`。退出通知到达前 shell 插件不会回收这个进程，所以 pid 仍指向它。
      - Should：12 秒日志不够细 → 补充主线程任务入队、开始执行、原生回复前后的时间点；根因仍待复现。
      - Should：回归测试的 4 秒固定等待在慢机器上可能误报 → fixture 改为 `--wait-for <文件>`，测试确认代理已退出后才放行 worker。跨层回复次数的回归未补：需要驱动原生 AppKit 回复，现有测试架构做不到，用状态机单测（`commit_exit` 只成功一次、旧代次释放无效、停服确认后仍可退出）代替。
      - Should：手册措辞 → 影响预览只写在桌面入口下，并写明「无法确认服务已停止时」这条承诺的前提。
      - Nit：本条记录已更新。
    - 复审修复后验证：`cargo test` 24/24、`cargo build`、`npm run build`、`sidecar-bundle.js --verify`、`check:boundaries`、`git diff --check`、定向 Node 76/76（37 秒）都在最终代码上通过。本机 App 已同步并重签名。全量 `npm test` 未跑，App 内显式停服未手工验收。
    - 2026-12-10 复验（HEAD `30edc02` 的构建，服务 epoch 1116；未跑全量，用户要求用例不超过 100）：
      - 定向 Node 48/48 通过：`desktop-quit`、`conversation-desktop-quit`、`desktop-runtime-lifecycle`、`runtime-service-cli-worker`、`runtime-service-cli`、`runtime-service`。
      - 标准 1 通过：Claude Opus 5.5 call 进行中 `osascript ... to quit` 退出，0.5 秒退出，call `call-d3df382312afac700dcb81dc5e82b68908781e81` 返回 `success`、exit 0，服务进程仍在运行。
      - 标准 2 通过：重开 App 后 activity 下只有该 call 的 1 个目录，`call-run-index.json` 只有 1 条。
      - 标准 3 通过（CLI 入口）：长 call 期间 `agentmesh service stop` 返回 `{"stopped":true}`，call exit 130、stdout `{"status":"cancelled","code":"SERVICE_STOPPED"}`，之后 `service status` 为 `absent`。App 内停服按钮仍未手工点击（osascript 无辅助功能权限，用户此前同意跳过）。
      - 标准 4：`kill -STOP` 冻结服务后退出 App 用时 8.4 秒。`sidecar.log` 显示 3 秒页面确认超时（`the page did not answer the quit check in time`）+ 5 秒代理确认超时（`quit continued before the proxy confirmed detach`），是 `QUIT_ASK_TIMEOUT` 与代理等待两段上限的叠加，不是卡死。用户确认按设计上限算通过；文档原写的「5 秒上限」只覆盖代理等待。
      - 空闲 5 分钟自动退出本轮未重测。
  - 提交：`记录：退出与停服解耦阶段收尾`

## 6. 整体验证

- 自动化验证：`npm test`、`npm run check:boundaries`、`cargo test`、`git diff --check`。
- 手工验证：P1.Z 第 3 项。
- 文档验证：P1.4 的 rg 检查；手册测试通过。
- 发布门禁：由 P1.Z 给出结论。本计划不包含发布、推送和 DMG 打包。
- 验收标准：成功标准 1–4 全部有证据。

## 7. 风险与回滚

- 风险：sidecar 断开卡住导致 App 退不出。规避：断开最多等 5 秒，超时照常退出。回滚：恢复 `lib.rs` 的退出逻辑。
- 风险：macOS 系统退出没有收到回复，导致关机或注销被挂起。规避：断开退出路径必须调用 `macos_quit::reply(true)`；用单元测试和手工关机前退出验证。回滚：同上。
- 风险：用户以为退出 App 就停了工作，但后台仍在调用模型、产生费用。规避：手册和恢复页卡片写明；工作结束后服务空闲自动退出。残余风险：没有退出时的提醒，已列为不解决。
- 风险：会话里的工作在 App 退出后继续执行，用户看不到进度。说明：这与 README 现有的「关闭窗口只断开界面，后台工作继续」一致；重开 App 即可看到。
- 回滚：每个 slice 单独 commit，可以按 slice `git revert`。

## 8. 当前下一步

- 当前下一步：P1.1–P1.4 已按 slice 提交（`07c84cc`、`4dd41fe`、`628c7e5`、`4520f47`），本记录随 P1.Z 提交。用户 2026-12-10 决定不再复审。发布前仍需：全量 `npm test`（需用户同意）、App 内显式停服手工验收、定位 12 秒退出（看 `sidecar.log` 计时）。原记录：本机 `/Applications/AgentMesh.app` 已同步并重签名，需重开生效；手工验收已完成（标准 3 跳过）；待做：`npm test` 全量（需用户同意）、阶段外审、按 slice 提交。用户 2026-12-09 要求暂不运行全量用例，`P1.Z` 的 `npm test` 待用户同意后再跑。
