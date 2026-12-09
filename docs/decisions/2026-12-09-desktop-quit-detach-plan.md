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
  - 修改 `apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx:162`（把新卡片放在 `RecoveryCenter` 上方）。这样不用改有未提交改动的 `RecoveryCenter.tsx`。
  - 修改 `apps/studio-web/src/features/manual/ManualView.tsx:219-226`、`tests-node/studio-ui.test.ts:1332-1334`
  - 修改 `README.md:27`、`docs/diagnostics/workspace-clients.md:59`、`packages/skills/agentmesh-skill/SKILL.md:24`
  - 新增测试用例，放在 `tests-node/desktop-runtime-lifecycle.test.ts` 或 `tests-node/runtime-service-cli-worker.test.ts`
  - 新增 `changelog/2026-12-09.md`，沿用已有格式
- 数据 / 配置 / 接口变化：新增 Tauri 命令 `desktop_stop_request`，事件 `agentmesh:quit-requested` 改名为 `agentmesh:stop-requested`。HTTP 接口不变。

## 5. 完整计划

### P1. 退出与停服解耦

- [ ] P1 阶段完成门禁（仅在 `P1.Z` 完成审查、日志和 commit 后勾选）
- 阶段目标：普通退出只断开；停服成为显式操作；文档和测试同步。
- 阶段门禁：P1.1 到 P1.4 完成，并且 P1.Z 收尾校准通过。

- [ ] P1.1 Rust 退出状态机拆成「断开退出」和「停服退出」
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
  - 进度记录：
  - 收尾：标 [x] 加删除线 → 写进度记录 → `git diff --check` → commit → 更新当前下一步。
  - 提交：`修复(desktop)：普通退出只断开桌面代理，停止服务改为显式操作`

- [ ] P1.2 前端：停服退出框与「后台服务」卡片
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
  - 进度记录：
  - 收尾：同 P1.1。
  - 提交：`功能(studio-web)：设置恢复页提供停止后台服务并退出`

- [ ] P1.3 回归测试：桌面断开后 CLI worker 继续执行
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
  - 进度记录：
  - 收尾：同 P1.1。
  - 提交：`测试(desktop)：覆盖桌面断开后 CLI 工作继续执行`

- [ ] P1.4 文档、手册与 Skill 同步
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
  - 进度记录：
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
       - 再发起一个长 call，在「设置 → 恢复 → 后台服务」点「停止后台服务并退出」并确认：call 返回 `SERVICE_STOPPED`，退出码 130。
       - 不再有工作时，`agentmesh service status` 显示服务大约 5 分钟后退出。
  - 审查方式：外审
  - 审查判定依据：改变用户退出行为，跨 Rust、前端、文档和 Skill。
  - 审查：对整个 P1 的 diff 做阶段级审查，并给出发布门禁结论（ready / not_ready / needs_decision）。
  - 外审执行：按 `agentmesh` skill，用 `a-43b80078` 只读审查。
  - 外审失败策略：重试或换 `a-4fe00e0b`；仍失败标 `blocked`，不降级自审。
  - 证据：全量测试结果、cargo 结果、手工验收记录、审查 call_id 和结论。
  - 进度记录：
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

- 当前下一步：确认工作区未提交改动的处理方式，然后开始 `P1.1`。
