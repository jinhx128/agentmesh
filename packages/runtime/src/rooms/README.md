# rooms（遗留领域，冻结）

此目录是早期「room / call / run」执行模型。**冻结维护**：只接受必要修复，不再新增功能，也不再接受新的引用方。

## 允许的调用方

以下文件是当前既有的引用点，名单同步写在 `scripts/check-boundaries.mjs`（`LEGACY_ROOMS_IMPORTERS`）：

- `packages/runtime/src/index.ts`：历史导出
- `packages/runtime/src/invocations/{room,protocol,repair}.ts`：CLI call/run/flow 现有执行路径
- `packages/runtime/src/conversations/{binding-retry,cli-error,context-delivery,context-read,native-runner}.ts`：复用 `member-session`、`context`
- `packages/app-server/src/{discovery,discovery-worker}.ts`：历史集成点

其它文件引用本目录会被 `npm run check:boundaries` 拒绝。

## 决策（2026-12-10）

Claude Opus 5.5、DeepSeek、GLM 三方评审一致：不把 CLI call/run 整体迁到 conversations，保留双线；本目录冻结，等替换完成整体删除。最大风险是双线语义漂移，因此新增依赖必须在边界脚本里显式登记。

## 退出路径

**步骤 1 已完成（2026-12-10）：** `member-session.ts`、`context.ts` 及其闭包已迁移至 `runtime/src/member-sessions/`，包含 17 个模块。conversations 现在引用 `member-sessions/`，不再依赖 rooms。

**剩余步骤：**
2. 收敛 CLI 一次性调用与 conversations 的公共执行原语，去掉 `invocations` 对 rooms 的依赖。
3. 整体删除本目录。

在退出路径完成前，不要为整理而移动本目录内的文件——纯路径迁移已被否决（见 `changelog/2026-12-10.md`）。

**2026-12-10 进展：** SDK RoomClient 与 `/api/rooms` HTTP 接口已删除（3173917），白名单从 16 项缩减至 11 项。member-session 相关模块已迁移（3aa5b6b），剩余 10 个高层编排模块。
