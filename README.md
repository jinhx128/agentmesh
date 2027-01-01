# AgentMesh

AgentMesh 是一个本地优先的多 Agent 协作工具，当前版本 **2.1.13**。它把已经安装在电脑上的
Codex CLI、Claude Code CLI、Antigravity CLI、OpenCode CLI 和自定义 shell command 注册成可复用的
agents，提供两种主要工作方式：

- **工作空间客户端（Desktop / Studio）**：以本地工作空间和会话为中心，多个成员在同一消息流里
  直接对话、协作、调用工具、处理附件和交付文件变更。
- **CLI Call / Run / Workflow**：对单个 Agent 发起可追踪的直接调用，或按 workflow 分阶段执行
  plan、execute、verify、review、decide，并把过程写入本机 packet、事件与产物。

它不替代任何一个 coding agent，也不托管模型或登录态。AgentMesh 负责把多个入口工具接到同一套
本地认证 runtime 协议里，让协作过程可以被追踪、重试、交接和复盘。

## 当前形态

| 组件 | 入口 | 说明 |
| --- | --- | --- |
| Desktop Studio | `AgentMesh.app` | macOS Apple Silicon 桌面应用，内置 app-managed runtime 与内置 CLI |
| Web Studio | `agentmesh studio` | 本地浏览器 UI，连接同一个认证 loopback runtime |
| CLI | `agentmesh` | 管理 agents / workflows / Call / Run / conversations / service |
| SDK | `@agentmesh/sdk`（本地构建，尚未公开发布） | 连接认证本地服务，提供会话、Call、Run 与事件流接口 |
| Runtime / App Server | `agentmesh service` / App 内置 | 共享本地服务，负责会话调度、执行、权限与数据持久化 |
| Skill | `agentmesh skill install --target <host>` | 给入口 Agent 使用的协议说明 |

公共 SDK 目标包 `@jinhx128/agentmesh-sdk` 已通过本地 tarball 构建安装验证，但**尚未公开发布**。
各组件版本需要保持一致；CLI 与 Desktop 版本不一致时会拒绝连接并提示，旧后台服务可停止后重新启动。

## 工作空间客户端

工作空间客户端覆盖 Desktop、CLI、SDK、共享 runtime、单人与团队会话、自然语言协作、文件附件、
文件预览和 Git 隔离交付。当前门禁验收记录见 `docs/reviews/workspace-client/P7.md`（历史基线见 P6.Z）。

### 主要路径

1. 打开一个本地目录作为工作空间。
2. 新建会话并配置成员；桌面新建最多 5 位，选择其中一位作为主 Agent。
3. 在统一消息流中直接发送消息；新会话首条消息默认选择全部成员，多人时由主 Agent 协调；之后未指定接收人时交给主 Agent。单个 `@` 直达该成员；多个 `@` 由接收时冻结的主 Agent 先分工，所选成员并行后由主汇总。输入区会显示协调者和参与成员，`/` 打开控制操作。输入框可选图片／文件、拖入文件或粘贴图片，新会话首条消息也支持附件；附件可逐成员授予只读或编辑权限，默认只读给接收成员，多选包括协调主 Agent（新会话首条给全部成员）。成员可在正常回复中使用授权工具或邀请同会话成员协作，无需选择消息类型或创建任务卡。
4. 通过顶部成员条管理成员与主 Agent；仅当前会话没有未结束请求时可以切换主 Agent；排队、暂停、预算等待及结果未知均需先完成或取消并核对。
   邀请历史按最新在前排列，默认零勾选，即“不提供旧历史”；也可勾选最近 30 条中的记录，或通过表头明确全选全部记录（当前授权上限 1000 条）。已验收的 Claude Code 2.1.319、Codex 0.167.0、OpenCode 2.2.6 和 Antigravity 1.5.5 使用受控集成配置，邀请无需手动验证或额外模型探针；后台仍检查当前版本和配置。不会自动扩大选择范围。版本冲突有中文提示，可在旁边刷新，保留配置和仍在列表内的勾选，新消息不会自动提供给新成员。
5. 右侧面板按需查看文件、附件和 Git 变更；常见文本、源码、Markdown、PDF、Word、Excel 与 CSV/TSV 最多可预览 64 MiB，工作空间内的本地文件链接可直接打开预览；Git 成果先预览，再由用户确认应用。
6. 运行记录页集中查看 Call 与 Run 的历史、阶段详情、成员卡片、产物和日志；恢复中心查看许可、待核对项与后台服务状态。
7. 关闭窗口或选择「退出」时，有会话正在进行会先弹窗确认，确认后暂停这些会话再退出；CLI 的 call / run 继续执行。没有进行中的工作和待核对结果、也没有其他客户端时，后台服务在约 3 秒空闲确认后自动停止；有工作则继续执行，完成后无工作且空闲 5 分钟自动退出。需要停止时，在「运行记录 → 恢复中心 → 后台服务」选择「停止后台服务并退出」，或运行 `agentmesh service stop`，停止会取消正在执行的工作。

### 入口与边界

- Desktop 内置 app-managed runtime，不要求安装全局 AgentMesh CLI；provider CLI 仍需单独安装和登录。
- 会话成员支持 Claude Code、Codex、Antigravity 1.5.5 和 OpenCode 1.x/2.x。隐藏旧历史的受控集成使用上述固定版本；未知版本仍需独立集成证据，OpenCode 1.x 需升级 2.x。Codex 使用成员/通道/代际私有目录，数据库与日志同样私有，配置及认证仅引用，管理员强制配置保守拒绝；OpenCode 关闭自动规则、引用、技能和 warming 注入。旧绑定不自动迁移。原生工具及 AgentMesh 文件授权仍独立校验；隐藏历史不等于 OS 沙箱，也不能阻止成员在公开消息中转述旧内容。此适配限会话成员，独立 Call/Run 不在本轮范围。
- 原生续聊首次补充获准历史，后续仅补充新增消息与变化材料；自己的上一回复不重复拼接。成功完成后才记送达，新成员、新原生绑定和新代际各自补齐；旧安装首次保守补齐一次。此优化减少 AgentMesh 重复拼接，原生工具仍按自身会话上下文和模型规则计费。
- 取消只停止当前请求；确认进程退出且原生身份有效后，下条消息优先继续原工具会话。不会自动重发取消消息，也不会静默新建。原会话确实无法读取时，在对应消息的成员失败处说明原因，明确确认后才安排下次发送启用新工具会话；工具内部记忆可能无法保留。退出或身份尚未确认时继续保留阻断与执行证据。
- 只有当前有效历史中最近一条公共根用户消息可以修改正文、接收成员和附件。更新的排队输入会让旧已消费消息失去资格；未消费内容可原地修改，已消费内容创建修订版并保留旧消息、回复和费用审计，同时恢复所有受影响成员的上下文再发送修正版。同一原生线程后续回合和依赖结果失效，后续用户原文保留为待重新提交，已产生的文件与外部动作不撤销。协议见[消息修订](docs/contracts/message-revisions.md)。
- 桌面聊天可粘贴、拖入或选择 PNG/JPEG/GIF/WebP 原图：单张最多 32 MiB，每条消息最多 8 张、原图合计 64 MiB。上传保留原文件；投递给模型时，超过 2 MiB 的图片自动生成预览，需转换的动图仅提供首帧，并向模型注明。每回合优先当前消息，最多 8 张、合计 16 MiB；超出预算的历史图片留给后续回合，不额外调用模型。每条消息最多 16 个附件，普通单文件最多 128 MiB。文本文件每回合正文预算 64 KiB，已提供材料不挤占新增材料预算；普通二进制只提供元数据。模型是否支持看图仍取决于所选工具和模型。
- CLI、SDK 和外部客户端 Skill 是可选入口。它们只连接认证 loopback runtime；SDK 不启动服务。
- 新版会话与活动数据写入 client-v1 authority，runtime 发现写入 runtime-v1。设置绝对路径 `AGENTMESH_HOME` 可隔离安装或恢复演练；显式 `AGENTMESH_RUNTIME_DIRECTORY` 仍可覆盖 runtime 目录。隔离状态根只用于独立演练，不得与另一状态根同时写同一工作空间；调用写许可按状态根隔离，旧版许可也按其实际 HOME 扫描。`AGENTMESH_HOME` 一旦设置就必须是非空绝对路径，空值会拒绝启动而不是静默回退。
- 服务重启后的现有队列冻结，必须用当前 revision 显式恢复。新 CLI 启动和新发送不会自动解冻。
- 同一 `requestId` 和正文重复提交返回原回执，复用 ID 改正文会被拒绝。接收回执不等于成员已经执行；已知未启动失败可显式重试，未知退出或副作用保留证据，不能自动重放。
- 主 Agent 只在收到请求时补齐获准且未读的公开消息、结果及请求状态，单独 `@` 其他成员不会额外唤醒主。补齐受权限、因果、每回合 128KiB/100 条限制；必要时在同一预算内按需读取旧内容。切主不搬运工具私有记忆、不额外调用模型。
- 结果未知但进程已被可信证据确认退出时，可在原请求旁选择“结束此请求（结果未核实）”：结束整根、保留结果和未知证据、不再汇总、不自动重发或恢复工具绑定。缺停止证据时禁用。
- 每个成员有独立消息队列，同成员按实际派发顺序逐条回复、不合并消息；工具续跑归属原请求。暂停成功前不能继续、修改或绕过暂停发送；暂停后「继续」只恢复当前用户请求根下确有检查点或等待内容的暂停执行，后续用户请求首次领取后旧暂停保留证据但退出默认恢复范围；历史暂停请求可在原消息下显式继续（不恢复其他历史请求）或保留证据结束。输入框「发送」只运行新消息，不隐式恢复历史暂停；没有默认继续目标但仍有排队消息时单独提供「恢复队列」。时间线顺序、实际派发顺序和输入依赖分别记录，未投递内容不进入后续提示词；文件写许可和同成员 session 串行仍有效。
- 普通消息不调用独立分类模型，不自动建立 WorkItem/Goal/Task/Deliverable。轻量执行回执保存调用预算、工具结果、委派和复核关系；默认每条请求 8 次调用、累计 5 分钟。暂停只记录检查点和真实部分结果，用户明确继续后才创建唯一续接；耗尽时需明确增加额度，unknown 不允许重放。旧版未投递消息可明确发送给原成员，历史工作记录和原结构化接口保留。
- 不导入或迁移旧 Room、Call、Run、provider native locator 或旧路由。`rooms` 命令返回退出码 2 / `REMOVED_COMMAND`；不要恢复旧 Room 调度来掩盖新版错误。旧数据不会被自动删除。
- non-Git 工作空间支持文件浏览和直接工作，但不提供 diff、内容快照、版本历史或一键回滚。
- 正式审阅、签名、公证、发布、推送和替换 `/Applications/AgentMesh.app` 或全局 CLI 仍需单独授权。

新版协议与示例见[客户端协议](docs/diagnostics/workspace-clients.md)、
[SDK](packages/sdk/README.public.md) 和[工作空间客户端验收记录](docs/reviews/workspace-client/)。

## 快速开始（源码）

```bash
npm install
npm run build
node dist-node/packages/cli/src/cli.js --help
node dist-node/packages/cli/src/cli.js help conversations
node dist-node/packages/cli/src/cli.js version --json
```

要求 Node.js `>= 22`。

## 安装与升级

### Desktop Studio（macOS）

从 GitHub Releases 下载对应版本的 `AgentMesh_<version>_aarch64.dmg`（当前为
`AgentMesh_2.1.13_aarch64.dmg`），打开 DMG 后将 `AgentMesh.app` 拖入 Applications。

- 面向 macOS 12+、Apple Silicon（aarch64）。
- 应用使用 `AgentMesh Team Signing` 自签证书签名，**未 notarize**，首次打开如被 Gatekeeper
  拦截，请在 Finder 右键打开，或在系统设置 → 隐私与安全性中允许。
- 升级请先退出正在运行的 AgentMesh，再用新版本完整替换 `AgentMesh.app`，不要混用旧 app
  resources、sidecar 或 UI assets。后续版本支持应用内检查更新和下载安装。
- 如果只更新全局 CLI，已安装的 Desktop Studio 不会随之更新；Desktop 和 PATH-visible CLI
  是两个独立安装渠道，需使用同一版本。

可以通过 CLI 检查更新：

```bash
agentmesh update check --json
agentmesh update install --target desktop --dry-run --json
```

### CLI

```bash
npm install -g @jinhx128/agentmesh
agentmesh --version
agentmesh doctor --json
```

或使用 Release tarball：

```bash
npm install -g https://github.com/jinhx128/agentmesh/releases/download/v2.1.13/agentmesh-2.1.13.tgz
```

CLI 更新也可以通过 Release tarball 覆盖全局安装：

```bash
agentmesh update install --target cli
agentmesh update install --target cli --dry-run --json
```

「设置 → 关于 → AgentMesh CLI」列出 App 内置入口、npm 全局安装及其他来源的路径和版本；
「当前生效」以新登录终端解析的命令及实际版本为准；「设为默认」通过 `~/.local/bin/agentmesh`
切换到选定安装，验证失败会恢复原入口。App 内置 CLI 随应用升级，由桌面应用管理，不在设置中单独卸载。
npm 更新和卸载仅操作所选全局目录；来源未知的命令仅供查看，应用不会覆盖已有第三方入口或修改终端配置。

### SDK

SDK 尚未发布到 npm，可在仓库中本地构建打包：

```bash
node scripts/build-sdk.mjs
npm pack ./dist-release/sdk
```

然后在使用方项目中安装生成的 tarball。SDK 只连接已由 Desktop 或 CLI 启动并认证的本地服务，
不会自行安装、下载或启动服务。

### Skill

先确认 `agentmesh` 在 PATH 中可用（或使用 App 内置 CLI）：

```bash
agentmesh skill install --target codex
agentmesh skill install --target antigravity
agentmesh skill install --target opencode
agentmesh skill install --target claude
agentmesh skill verify --target codex --json
```

Skill 安装到用户级全局路径，一次安装对所有项目生效：

- Codex、Antigravity CLI、OpenCode 使用 `~/.agents/skills/agentmesh/SKILL.md`
- Claude Code 使用 `~/.claude/skills/agentmesh/SKILL.md`

导出 Skill markdown：

```bash
agentmesh skill export --format markdown > agentmesh-skill.md
```

## 组件

### CLI

`agentmesh` 是主要命令行入口，负责：

- 管理本机 agents、workflows、MCP servers、corrections 与 project spec。
- 启动/停止/查看共享 runtime 服务（`service start|status|stop`）。
- 浏览工作空间与持久会话（`workspaces`、`conversations`），发送消息、查看事件流、控制执行。
- 对单个 Agent 发起 Call，记录 prompt、output、stderr、exit code、timing 和用量。
- 创建 Run packet，把 workflow 的 stage assignment、fallback、timeout、context policy 和 release policy
  固化到本地文件；支持 `run create|dispatch|retry|resume|attach|status|events|validate|artifacts|read`。
- 汇总 release-check evidence，把 diff、verification、review findings、decision 和 verdict 整理成可读证据。
- 探测 provider CLI、执行 doctor、检测与安装更新、生成/安装 AgentMesh Skill。

### Studio

Studio 是本地 Web UI，读取同一套 runtime API 和本机数据：

- 以工作空间为核心的会话界面：消息流、成员管理、文件/附件预览、Git 变更与交付预览。
- 运行记录：Call、Run 按时间混排，支持日期分组、组内预览、搜索、Call/Run 切换、自动刷新和删除。
- 运行/调用详情：任务/过程/结果概览、阶段时间线与成员卡片、events、artifacts、用量与日志。
- 恢复中心：许可记录、待核对项与后台服务管理。
- 设置：通用、Agents、资源、Skill 集成、关于与使用手册。

运行方式：

- `agentmesh studio`：本地浏览器访问的 Web Studio。
- `AgentMesh.app`：Tauri macOS Desktop Studio，内置 app-managed runtime 与 sidecar。

### Skill

AgentMesh Skill 是给入口 Agent 看的协议说明。安装后，Codex、Claude Code、Antigravity CLI 或
OpenCode 可以知道何时调用 `agentmesh`、如何创建 Run、如何读取 packet、如何提交 review 结果以及
如何使用会话命令。

Skill 只是一份 host guidance，不包含私有 CLI 副本。入口 Agent 要真正调用 AgentMesh，机器上必须
有 PATH-visible 的 `agentmesh` 命令，或使用 App 内置 CLI。

## 系统要求

CLI：

- Node.js `>= 22`
- npm
- macOS、Linux 或其他能运行 Node.js 的本地环境

Desktop Studio：

- macOS 12 或更新版本
- Apple Silicon（aarch64）
- 当前 DMG 使用团队自签证书签名，未 notarize；首次打开可能需要右键 Open 或到系统安全设置允许

底层 provider CLI 按需安装：

```bash
node --version
codex --help          # 使用 Codex CLI agent 时需要
claude --help         # 使用 Claude Code CLI agent 时需要
agy --help            # 使用 Antigravity CLI agent 时需要
opencode --help       # 使用 OpenCode CLI agent 时需要
agentmesh cli detect --json
```

这些 CLI 的登录态由它们自己管理。AgentMesh 不保存 provider token，也不替它们登录。

## 支持的 agent 工具

`agentmesh adapters list` 会列出运行时支持的 adapters。`agentmesh cli detect --json` 只检测
provider CLI 的命令、路径来源和版本；不检测 `command` adapter，也不要求 4 个工具全部安装。

| Adapter | Alias | 默认命令 | 模型处理 | 备注 |
| --- | --- | --- | --- | --- |
| `codex-cli` | `codex` | `codex exec` | AgentMesh 传 `-m <model>` 和 reasoning effort | 适合 plan、execute、verify、review、decide |
| `claude-code-cli` | `claude` | `claude -p` | AgentMesh 传 `--model <model>` 和 effort | 依赖 Claude Code CLI 自己的登录态 |
| `antigravity-cli` | `antigravity` | `agy` | 从 `agy models` 发现实际模型 slug，会话强度取自 ACP 目录 | Call/Run 传 `--model`、`--effort`；会话使用受控 ACP |
| `opencode-cli` | `opencode` | `opencode run` | AgentMesh 传 `--model <model>` 和 variant | 依赖 OpenCode CLI 自己的 provider 配置 |
| `command` | 无 | 自定义命令 | 无固定模型语义 | 用于接入任意本地可执行命令 |

所有 AI CLI adapters 默认可承担这些 stage：`plan, execute, verify, review, decide`。
可以在 agent 注册时用 `--capability` 缩小能力范围。

## 注册 agents

```bash
agentmesh agents add \
  --adapter codex \
  --model gpt-5.5 \
  --label "Codex GPT-5.5 High" \
  --reasoning-effort high

agentmesh agents add \
  --adapter claude \
  --model claude-opus-4-6 \
  --label "Claude Opus 4.6 High" \
  --reasoning-effort high

agentmesh agents add \
  --adapter opencode \
  --model xiaomi/mimo-v2.5-pro \
  --label "OpenCode Mimo V2.5 Pro" \
  --reasoning-effort high

agentmesh agents list
agentmesh agents show <agent-id> --json
agentmesh agents update <agent-id> --label "新名称" --context-level lean
agentmesh agents remove <agent-id>
```

模型值以本机各工具实际目录为准；Antigravity 从 `agy models` 发现实际 slug，例如
`claude-sonnet-4-6`，Call/Run 传入 `--model`，非默认强度另传 `--effort`；旧配置
`model = "current"` 仅在该调用路径兼容工具当前模型。Antigravity 会话使用已验证的
**agy 1.5.5 / ACP v1**，从 ACP 元数据读取每个模型实际支持的思考强度；缺失会话、配置不符或未知
版本均阻断，不静默创建新会话。

Agent 可以设置 `context_level = "full" | "skills" | "lean"`，会话成员创建时复制该快照，之后可在
自己的三档配置中独立修改；修改 Agent 不会回写已有成员。Agent 注册写入用户级配置
`~/.config/agentmesh/config.toml`，同一台电脑上的多个项目可以复用同一批 agents。

## 直接调用 agent（Call）

`call` 用于对单个 agent 发起一次直接调用，并在 `.agentmesh/calls/` 下记录证据：

```bash
agentmesh call --agent <agent-id> --prompt "检查当前改动有没有明显风险" --json
agentmesh call --agent <agent-id> --prompt-file ./prompt.md --output-file ./review.md
```

`--output-file` 必须位于当前工作空间（cwd）内，记录型调用会拒绝指向工作空间外的路径
（`output file escapes workspace`）；不传时结果写入该次调用的 `output.md`。

Call record 包含 prompt、output、stderr、exit code、timing、用量和结果处理状态。`--context` 支持
`full`、`skills`、`lean` 三档：`full` 按 CLI 默认行为加载指令、Skills、插件、MCP、Hooks 和完整
工具集；`skills` 保留指令与 Skills，关闭插件、MCP、Hooks 等可选扩展；`lean` 再关闭 Skills，只
保留必要指令、模型、认证和权限控制。Claude Code 直接调用默认仍显式传 `--tools` 白名单
（`Read,Bash,WebSearch,WebFetch`，`full`/`skills` 额外含 `Skill`）；Agent 参数已自带 `--tools` 时
不覆盖。未指定时使用 Agent 的 `context_level`。当前 Antigravity
直接调用只支持 `full`，会话成员只支持其已隔离的 `lean`；不支持或无法证明的组合会在启动前明确
拒绝。Codex、Claude 和 OpenCode 的直接调用会提取 Provider 报告的输入、输出和缓存用量；缺失项
标为未知，不按字节估算。

只有实际消费调用结果的主控 Agent 或 Workflow 才能确认结果状态；Studio 只读展示调用证据。主控
从 `call --json` 取得 `call_id` 后，在确实采用或放弃结果时调用 `agentmesh calls mark`；同一
`--comparison-group` 的多个结果最终通过 `agentmesh calls select` 选择。调用成功本身不等于结果
被采用。`calls mark/select` 可传 `--summary-file <path>` 提交只含 `task`、`outcome`、`process`
的纯 JSON，用于 Studio 概览；非法摘要只写入 `summary_warning`，不阻止状态更新，终端 Call 在摘要
缺失或非法时使用运行时兜底概览。`rejected` 保留摘要并标记「未采纳」，被 `select` 替换的旧调用
会清除旧摘要。

截图或文件路径不可靠时，可先从 stdin 导入有效期 1 小时、绑定当前工作空间的附件句柄，再通过
`--attachment <id>` 传给 `call` 或 `run create`（可与 `--file` 混用）：

```bash
agentmesh attachments import --stdin --name screenshot.png --json < ./screenshot.png
agentmesh call --agent <agent-id> --prompt-file ./prompt.md --attachment att-... --json
```

## Workflows 与 Run

任务和直接调用支持可选 `--title <title>` 作为展示标题。Agent id 使用短内部 id，命令与配置以它
作为稳定引用。

AgentMesh 的公开概念只有三个：`call` 直接询问一个 Agent，`run` 执行可跟踪任务，
`workflow` 保存阶段、交付要求、人员与策略。独立的 Preset、Flow 命令和 Packet 用户入口已删除。

内置工作流只有五个：

- 制定计划 `w-4963ede2`：plan → decide
- 独立审查 `w-9d94d0db`：review → decide，强制独立审查
- 任务交付 `w-f43236a0`：plan → execute → review → decide；可加复现和验证要求
- 调研与交接 `w-218be11e`：plan → execute → decide；可要求交接材料
- 发布检查 `w-67ef1b1f`：review → decide，强制独立并校验发布结论

`run create` 只创建任务，模型调用数为零。`--workflow` 或 `--workflow-file` 必须二选一，也必须在
任务文本和任务文件之间二选一。每个实际节点用 `--assign <节点>=<Agent>` 指定；本次指定覆盖该节点
保存的分工，必需审查策略仍取并集。

```bash
agentmesh run create --workflow w-f43236a0 \
  --require reproduce --require verify \
  --assign plan=current --assign execute="$DEV" --assign "verify=$QA" \
  --assign "review=$OPUS" --assign decide=current \
  --title "修复登录超时" --task-file ./bug.md
```

`--require reproduce` 保留复现证据要求，`--require verify` 在 execute 与 review 之间插入一个真实
验证节点，`--require handoff` 保留完整交接材料。要求可以组合且去重，不是独立场景。验证报告为空或
缺失时不能完成，也不能进入后续审查。当前按节点精确指定；重复阶段使用 `review`、`review_2`。
`current` 必须单独占用节点，不能与 worker 混在同一节点。

查看和推进任务：

```bash
agentmesh run status <run-id>
agentmesh run events <run-id>
agentmesh run artifacts <run-id>
agentmesh run read <run-id> --workspace-id <id> --path <relative-artifact>
agentmesh run dispatch <run-id> --node all
agentmesh run retry <run-id> --node review
agentmesh run resume <run-id> --node decide
agentmesh run prompt <run-id> --node plan
agentmesh run attach <run-id> --node plan --file plan.md
agentmesh run validate <run-id>
```

`run prompt` 只生成提示，不推进任务。状态和事件读取使用同一契约。旧 `flow`、`packet`、`preset`
命令返回非零；旧配置不迁移，删除旧本机数据后重新配置。

## 持久会话（CLI / SDK）

会话是工作空间客户端的核心协作单元；CLI 和 SDK 通过认证 loopback runtime 接入同一协议：

```bash
agentmesh service status --json
agentmesh service start --json
agentmesh workspaces open /absolute/business/project --json
agentmesh workspaces list --json
agentmesh conversations create --file /absolute/create.json --request-id create-1 --json
agentmesh conversations list --workspace-id <workspace-id> --json
agentmesh conversations show <conversation-id> --workspace-id <workspace-id> --json
agentmesh conversations send <conversation-id> --workspace-id <workspace-id> --text '你好' --request-id send-1 --json
agentmesh conversations events <conversation-id> --workspace-id <workspace-id> --after 0 --follow
```

- 创建 JSON 包含 workspaceId、title、mode（single/team）、primaryParticipantIndex，以及
  participants（profileId/name/responsibility）；团队至少两人，单人恰好一人。
- 暂停、恢复、删除、修改等控制命令必须携带 `--expected-revision`，先通过 `show`/`status` 获取当前值。
- 单条请求控制使用 `conversations execution ... --action pause|resume|cancel`，可显式追加调用次数与时长额度。
- 尚未派发的最近公共根用户消息支持修改与取消；旧版未投递消息可用 `message.deliver` 显式投递给原成员。
- 完整协议、CAS、消息修订与协调规则见[客户端协议](docs/diagnostics/workspace-clients.md)、
  [消息修订](docs/contracts/message-revisions.md) 和 [会话协调](docs/contracts/conversation-coordination.md)。

## 配置模型

AgentMesh 读取配置的优先级：

1. 用户配置：`~/.config/agentmesh/config.toml`
2. 显式 overlay：`--config <path>` 或 `$AGENTMESH_CONFIG`

不再自动读取仓库内的 `.agentmesh/config.toml` 或 `agentmesh.toml`。`review_policy`、`release_policy`
和 `capability_profiles` 只能通过显式 overlay 设置。

常见写入位置：

- `agents add/update/remove` 写用户级 `~/.config/agentmesh/config.toml`。
- `mcp add/remove` 写用户级 `~/.config/agentmesh/config.toml`。
- `workflows add/update/remove` 管理用户级 workflow registry。
- `agentmesh init` 初始化当前项目的 `.agentmesh/` 目录并把 `.agentmesh/` 加入 `.gitignore`。

人员、阶段与替补保存在对应 Workflow。旧 workflow defaults、default stage agents 和全局 fallback
不迁移，升级时直接清理旧本机数据。

## Reviewer Session 复用

`agentmesh run resume <run-id>` 恢复的是 AgentMesh Run 中断或待处理的 workflow stage；
Reviewer Session 恢复的是多次 Run 之间底层 reviewer provider 的会话，两者不是同一件事。

Reviewer Session 请求模式：

- `interactive_continuous`：同一入口宿主对话里的普通连续 review；恢复成功证据标记为
  `non-hermetic`，provider 历史只作辅助上下文。
- `independent`：始终新建 reviewer 会话并绕过本机 session registry；release、安全、合规、审批、
  首次冷读等正式 gate 必须使用该模式。
- `auto`：遵循 workflow policy；只有宿主 scope、adapter 能力和安全 registry 都可用时才可能连续
  恢复，否则安全退化为 fresh。`independent` workflow 不能被 CLI 参数降级。

正式 Review Gate 和 Release Check 通过 `review_session_mode = "independent"` 冻结审查模式；
当前默认审查链路保持 fresh / independent，不以非独立恢复冒充独立证据。所有五个内置 reviewer provider 均保持 fresh-only；
入口宿主仍可传递安全的 conversation scope，但这不代表对应 reviewer provider 已启用 resume。
已有会话 scope 时按 `--host-kind`、`--conversation-scope` 传递 `amscope_v1` token，不得从 workspace、
repository、worktree、旧 packet、provider state 或其他宿主对话推断/恢复 scope，也不要传递
provider native session ID。scope 缺失或无效时省略 `--conversation-scope` 并 fresh。

本机会话管理命令：

```bash
agentmesh reviewers list --json
agentmesh sessions scope create --host codex --json
agentmesh sessions list --json
agentmesh sessions inspect <session-ref> --json
agentmesh sessions close <session-ref> --json
agentmesh sessions purge --expired --json
```

默认生命周期是空闲 2 小时、绝对最多 12 小时、最多 8 次成功 resume；provider retention 更短时
以 provider 为准。过期、不存在、context overflow 或不支持的 adapter 最多一次有界 fresh recovery；
认证、权限或 trust 失败不会被静默伪装成 fresh 成功。

Registry 只保存在本机用户配置目录，保存 provider opaque ID 但不进入 packet、logs、errors 或
Studio。AgentMesh 不读取 provider token、cookie、keychain、登录态或私有 session store；
Studio 只展示不可逆 `session_ref` 与 reviewer、host、mode、last-used、expiry、hermetic 状态。

## Packet 文件

每个 workflow run 都落在 `.agentmesh/runs/<run-id>/`，核心文件包括：

- `request.md`：原始任务。
- `context.md`：输入上下文、MCP 资源、项目事实、corrections 和 provenance。
- `status.json`：workflow、stage、assignment、attempt、timeout、fallback、release verdict，以及最终
  decide 写入的结构化 `summary`、阶段摘要、成员摘要与 `stage_results`（缺失或非法时附
  `summary_warning` 等诊断并生成运行时兜底摘要）。
- `events.jsonl`：append-only 事件流。
- `artifacts.toml`：stage artifacts 的索引。
- `plan.md`、`handoff.md`、`findings.md`、`decision.md`、`release-summary.md` 等 stage 输出。

最终 `decide` 阶段需在 `decision.md`（重复节点为 `decision_2.md`）中包含唯一的
`agentmesh-summary` fenced JSON 块，只含 `task`、`outcome` 和可选的 `process`；runtime 在阶段
完成后解析并写入 `status.json.summary`。摘录块允许位于产物任意位置（仍要求唯一）；超长字段自动
截断，未知字段忽略；缺失、重复或非法摘要会记录诊断并生成运行时兜底摘要，不阻断阶段完成，也不
新增 `artifacts.toml` 条目。review/verify 多成员阶段新增阶段级汇总并写入 `stage_results`。

Packet 是本地事实来源。Studio、CLI status、release summary 和 read SDK 都读同一套文件。

## Review 和 release evidence

Review stage 会保留每个 reviewer 的原始输出、失败说明和聚合结果。Decide stage 负责把 review
findings 分类成 controller 可执行的结论。

```bash
agentmesh release-check summary <run-id> --write
```

输出会记录相关 diff/scope、verification evidence、reviewer findings、skipped checks、residual risk
和 release verdict。`release-check` 不替用户做发布决策，它把本地证据整理成可审计的文件。

## MCP resources

```bash
agentmesh mcp add docs --command node --arg ./mcp-server.js --resource-hint docs://overview
agentmesh mcp list
agentmesh mcp inventory --json

agentmesh run create --workflow w-f43236a0 \
  --assign plan=<planner> --assign execute=<worker> \
  --assign review=<reviewer> --assign decide=<decider> \
  --mcp-resource docs:docs://overview \
  --task "根据文档完成修改"
```

MCP 读取失败不会被静默吞掉。Packet 会记录失败类型、server id、URI、stderr 或协议错误，让
reviewer 能看到上下文缺口。

## Corrections 和 project spec

```bash
agentmesh correction add \
  --scope repo \
  --statement "本项目不再使用 Gemini CLI adapter，使用 antigravity-cli"
agentmesh correction list --json
agentmesh correction supersede <correction-id> --statement "更新后的事实"

agentmesh spec check --path .agentmesh/spec/project.toml --json
```

创建 run 时可用 `--include-spec` 把项目事实加入 context，或用 `--exclude-correction <id>` 排除
某条 correction。

## Doctor 和诊断

```bash
agentmesh cli detect --json
agentmesh doctor --json
agentmesh doctor --agent <agent-id> --json
agentmesh doctor --skip-auth-probe --json
```

`cli detect` 只检查支持的 provider CLI 是否能通过 PATH、常见安装目录或登录 shell 解析到；
`doctor` 会进一步检查已注册 agent、模型、help/version probe、auth probe、MCP 和 packet
compatibility。底层 CLI 未登录、命令不存在、模型不可用或 Antigravity 尚未拉到模型列表时，
AgentMesh 会把对应状态暴露给 CLI 和 Studio。

## Studio 使用

Web Studio：

```bash
agentmesh studio --port 4777
agentmesh studio --host 127.0.0.1 --port 4777 --workspace /path/to/project
agentmesh studio --no-open
```

源码开发时也可以运行：

```bash
npm run studio -- --port 4777
```

Desktop host harness：

```bash
npm run studio-desktop
```

Studio 使用本地 App Server，认证 loopback runtime；不把通用 shell command 暴露成 HTTP API。
Desktop Studio 通过 per-launch token 和 HttpOnly cookie 保护本地页面访问。

## 本地开发

```bash
npm install
npm run build             # build:node + build:studio-frontend
npm test                  # 构建并运行快速测试层
npm run test:full         # 包含慢用例的完整测试
npm run check:boundaries  # 架构边界检查
npm run cli:install-smoke # CLI 安装包 smoke
```

打包前需要本机安装 Rust 和 Tauri CLI：

```bash
cargo install tauri-cli --version "^2" --locked
npm run studio-desktop:package:dev
```

生成 GitHub Release 形态的本地资产与发布（需要已登录的 `gh`）：

```bash
npm run release:assets
npm run publish:npm              # npm 2FA 时追加 -- --otp <code>
npm run publish:github -- --notes-file <release-notes.md>
```

只推送 tag 不算完成发布；GitHub Releases 页面必须能看到同名 Release 和完整资产。完整清单见
[docs/distribution/github-release.md](docs/distribution/github-release.md)。

Desktop 签名、侧车打包与分发说明见 [docs/distribution/studio-macos.md](docs/distribution/studio-macos.md)。

## 仓库结构

```text
apps/studio-web/              React/Vite Studio 前端
apps/studio/                  Web Studio 启动入口
apps/studio-desktop/          Tauri Desktop Studio 和 sidecar host
packages/app-server/          本地 App Server、runtime 入口与 HTTP 路由
packages/cli/                 agentmesh CLI
packages/runtime/             config、workflow、packet、dispatch、conversations、doctor、adapter runtime
packages/core/                schema、stage type、packet contract
packages/sdk/                 SDK（本地构建，尚未发布）
packages/skills/              AgentMesh Skill 生成、安装和验证
docs/contracts/               runtime 和文件格式 contract
docs/diagnostics/             工作空间客户端协议与诊断
docs/distribution/            CLI、DMG、coinstall 分发说明
docs/reviews/                 验收记录
scripts/                      构建、打包、签名、发布与 smoke 脚本
tests-node/                   Node test suite
```

## 安全边界

- AgentMesh 不保存 provider token，不绕过底层 CLI 的登录态。
- 会话成员使用各自的私有目录和受控集成配置；隐藏历史不等于 OS 沙箱。
- Desktop Studio 的本地 App Server 使用 per-launch token 和 cookie bootstrap。
- Studio API 不提供任意 shell command 路由。
- Project config 不应该存放 secret。
- DMG 使用项目自签证书（未 notarize），不适合作为企业静默安装包。
- 正式审阅、签名、公证、发布、推送和替换正式 App 或全局 CLI 需单独授权。

## 常用命令速查

```bash
agentmesh --help
agentmesh version --json
agentmesh service status --json
agentmesh adapters list
agentmesh agents list
agentmesh agents add --adapter codex --model gpt-5.5 --label "Codex"
agentmesh doctor --json
agentmesh skill install --target codex
agentmesh skill verify --target codex --json
agentmesh workflows list
agentmesh run create --workflow <id> --assign plan=<id> --assign execute=<id> --assign review=<id> --assign decide=<id> --task "..."
agentmesh run status <run-id>
agentmesh run dispatch <run-id> --node all
agentmesh release-check summary <run-id> --write
agentmesh call --agent <agent-id> --prompt "..."
agentmesh conversations send <id> --workspace-id <workspace-id> --text "..."
agentmesh studio --port 4777
agentmesh update check --json
```
