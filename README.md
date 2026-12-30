# AgentMesh

AgentMesh 是一个本地优先的多 Agent 协作工具，支持 workflow 运行和 Studio 持久协作群。它把已经安装在电脑上的
Codex CLI、Claude Code CLI、Antigravity CLI、OpenCode CLI 和自定义
shell command 注册成可复用的 agents，再用统一的 workflow、packet、event 和 artifact
文件记录一次协作过程。

它不替代任何一个 coding agent，也不托管模型或登录态。AgentMesh 负责把多个入口工具接到
同一套本地协议里，让 plan、execute、verify、review、decide 这些步骤可以被追踪、
重试、交接和复盘。

## 工作空间客户端

当前分支把 AgentMesh 改造成以工作空间为核心的独立客户端。实现已覆盖 Desktop、CLI、SDK、共享
runtime、单人与团队会话、自然语言协作、文件附件、文件预览和 Git 隔离交付；P0–P6 基线已完成，后续局部修复的当前门禁
验收结论及本次消息驱动改造见 `docs/reviews/workspace-client/P7.md`（历史基线见P6.Z）。公共 SDK 目标
`@jinhx128/agentmesh-sdk` 已通过本地 tarball 独立构建安装验证，但**尚未公开发布**。

### 主要路径

1. 打开一个本地目录作为工作空间。
2. 新建会话并配置成员；桌面新建最多5位，选择其中一位作为主 Agent。
3. 在统一消息流中直接发送消息；新会话首条消息默认选择全部成员，多人时由主 Agent 协调；之后未指定接收人时交给主 Agent。单个 `@` 直达该成员；多个 `@` 由接收时冻结的主 Agent 先分工，所选成员并行后由主汇总。输入区会显示协调者和参与成员，`/` 打开控制操作。输入框可选图片／文件、拖入文件或粘贴图片，新会话首条消息也支持附件；附件可逐成员授予只读或编辑权限，默认只读给接收成员，多选包括协调主 Agent（新会话首条给全部成员）。成员可在正常回复中使用授权工具或邀请同会话成员协作，无需选择消息类型或创建任务卡。
4. 通过顶部成员条管理成员与主 Agent；仅当前会话没有未结束请求时可以切换主 Agent；排队、暂停、预算等待及结果未知均需先完成或取消并核对。
   邀请历史按最新在前排列，默认零勾选，即“不提供旧历史”；也可勾选最近30条中的记录，或通过表头明确全选全部记录（当前授权上限1000条）。已验收的Claude Code 2.1.319、Codex 0.167.0、OpenCode 2.2.6和Antigravity 1.5.5使用受控集成配置，邀请无需手动验证或额外模型探针；后台仍检查当前版本和配置。不会自动扩大选择范围。版本冲突有中文提示，可在旁边刷新，保留配置和仍在列表内的勾选，新消息不会自动提供给新成员。
5. 右侧面板按需查看文件、附件和 Git 变更；常见文本、源码、Markdown、PDF、Word、Excel 与 CSV/TSV 最多可预览 64 MiB，工作空间内的本地文件链接可直接打开预览；Git 成果先预览，再由用户确认应用。
6. 关闭窗口或选择「退出」时，有会话正在进行会先弹窗确认，确认后暂停这些会话再退出；CLI 的 call / run 继续执行。没有进行中的工作和待核对结果、也没有其他客户端时，后台服务在约 3 秒空闲确认后自动停止；有工作则继续执行，完成后无工作且空闲 5 分钟自动退出。需要停止时，在「运行记录 → 恢复中心 → 后台服务」选择「停止后台服务并退出」，或运行 `agentmesh service stop`，停止会取消正在执行的工作。

### 入口与边界

- Desktop 内置 app-managed runtime，不要求安装全局 AgentMesh CLI；provider CLI 仍需单独安装和登录。
- 会话成员支持 Claude Code、Codex、Antigravity 1.5.5 和 OpenCode 1.x/2.x。隐藏旧历史的受控集成使用上述固定版本；未知版本仍需独立集成证据，OpenCode 1.x需升级2.x。Codex使用成员/通道/代际私有目录，数据库与日志同样私有，配置及认证仅引用，管理员强制配置保守拒绝；OpenCode关闭自动规则、引用、技能和warming注入。旧绑定不自动迁移。原生工具及AgentMesh文件授权仍独立校验；隐藏历史不等于OS沙箱，也不能阻止成员在公开消息中转述旧内容。此适配限会话成员，独立 Call/Run 不在本轮范围。
- 原生续聊首次补充获准历史，后续仅补充新增消息与变化材料；自己的上一回复不重复拼接。成功完成后才记送达，新成员、新原生绑定和新代际各自补齐；旧安装首次保守补齐一次。此优化减少AgentMesh重复拼接，原生工具仍按自身会话上下文和模型规则计费。
- 取消只停止当前请求；确认进程退出且原生身份有效后，下条消息优先继续原工具会话。不会自动重发取消消息，也不会静默新建。原会话确实无法读取时，在对应消息的成员失败处说明原因，明确确认后才安排下次发送启用新工具会话；工具内部记忆可能无法保留。退出或身份尚未确认时继续保留阻断与执行证据。
- 只有当前有效历史中最近一条公共根用户消息可以修改正文、接收成员和附件。更新的排队输入会让旧已消费消息失去资格；未消费内容可原地修改，已消费内容创建修订版并保留旧消息、回复和费用审计，同时恢复所有受影响成员的上下文再发送修正版。同一原生线程后续回合和依赖结果失效，后续用户原文保留为待重新提交，已产生的文件与外部动作不撤销。协议见[消息修订](docs/contracts/message-revisions.md)。
- 桌面聊天可粘贴、拖入或选择 PNG/JPEG/GIF/WebP 原图：单张最多 32 MiB，每条消息最多 8 张、原图合计 64 MiB。上传保留原文件；投递给模型时，超过 2 MiB 的图片自动生成预览，需转换的动图仅提供首帧，并向模型注明。每回合优先当前消息，最多 8 张、合计 16 MiB；超出预算的历史图片留给后续回合，不额外调用模型。每条消息最多 16 个附件，普通单文件最多 128 MiB。文本文件每回合正文预算 64 KiB，已提供材料不挤占新增材料预算；普通二进制只提供元数据。模型是否支持看图仍取决于所选工具和模型。
- CLI、SDK 和外部客户端 Skill 是可选入口。它们只连接认证 loopback runtime；SDK 不启动服务。
- 新版会话与活动数据写入 client-v1 authority，runtime 发现写入 runtime-v1。设置绝对路径
  `AGENTMESH_HOME` 可隔离安装或恢复演练；显式 `AGENTMESH_RUNTIME_DIRECTORY` 仍可覆盖 runtime 目录。
  隔离状态根只用于独立演练，不得与另一状态根同时写同一工作空间；调用写许可按状态根隔离，旧版许可也按其实际 HOME 扫描。
  `AGENTMESH_HOME` 一旦设置就必须是非空绝对路径，空值会拒绝启动而不是静默回退。
- 服务重启后的现有队列冻结，必须用当前 revision 显式恢复。新 CLI 启动和新发送不会自动解冻。
- 同一 `requestId` 和正文重复提交返回原回执，复用 ID 改正文会被拒绝。接收回执不等于成员已经执行；已知未启动失败可显式重试，未知退出或副作用保留证据，不能自动重放。
- 主 Agent 只在收到请求时补齐获准且未读的公开消息、结果及请求状态，单独 @ 其他成员不会额外唤醒主。补齐受权限、因果、每回合128KiB/100条限制；必要时在同一预算内按需读取旧内容。切主不搬运工具私有记忆、不额外调用模型。
- 结果未知但进程已被可信证据确认退出时，可在原请求旁选择“结束此请求（结果未核实）”：结束整根、保留结果和未知证据、不再汇总、不自动重发或恢复工具绑定。缺停止证据时禁用。
- 每个成员有独立消息队列，同成员按实际派发顺序逐条回复、不合并消息；工具续跑归属原请求。暂停成功前不能继续、修改或绕过暂停发送；暂停后在第一条可恢复消息下点「继续」恢复整个会话，输入框「发送」只运行新消息，旧暂停项保持冻结。时间线顺序、实际派发顺序和输入依赖分别记录，未投递内容不进入后续提示词；文件写许可和同成员 session 串行仍有效。
- 普通消息不调用独立分类模型，不自动建立 WorkItem/Goal/Task/Deliverable。轻量执行回执保存调用预算、工具结果、委派和复核关系；默认每条请求 8 次调用、累计 5 分钟。暂停只记录检查点和真实部分结果，用户明确继续后才创建唯一续接；耗尽时需明确增加额度，unknown 不允许重放。旧版未投递消息可明确发送给原成员，历史工作记录和原结构化接口保留。
- 不导入或迁移旧 Room、Call、Run、provider native locator 或旧路由。`rooms` 命令返回退出码
  2 / `REMOVED_COMMAND`；不要恢复旧 Room 调度来掩盖新版错误。旧数据不会被自动删除。
- non-Git 工作空间支持文件浏览和直接工作，但不提供 diff、内容快照、版本历史或一键回滚。
- 正式审阅、签名、公证、发布、推送和替换 `/Applications/AgentMesh.app` 或全局 CLI 仍需单独授权。

新版协议与示例见 [客户端协议](docs/diagnostics/workspace-clients.md)、
[SDK](packages/sdk/README.public.md) 和 [工作空间客户端验收记录](docs/reviews/workspace-client/)。
使用源码时可先运行：

```bash
npm install
npm run build
node dist-node/packages/cli/src/cli.js --help
node dist-node/packages/cli/src/cli.js help conversations
node dist-node/packages/cli/src/cli.js help packet
```

以下 v1.0.2 发布下载和运行示例对应当前版本。

## v1.0.2 发布资产

GitHub 仓库：

```text
https://github.com/jinhx128/agentmesh
```

v1.0.2 Release：

```text
https://github.com/jinhx128/agentmesh/releases/tag/v1.0.2
```

Release 资产：

- `agentmesh-1.0.2.tgz`：CLI npm tarball，可用 `npm install -g` 安装。
- `AgentMesh_1.0.2_aarch64.dmg`：macOS Apple Silicon Desktop Studio，未签名、未 notarize。
- `AgentMesh_1.0.2_aarch64.app.tar.gz`：Tauri 应用内更新归档。
- `AgentMesh_1.0.2_aarch64.app.tar.gz.sig`：更新归档签名。
- `latest.json`：stable updater 元数据，使用不可变 `v1.0.2` 资产 URL。
- `agentmesh-skill-1.0.2.md`：单独下载的 AgentMesh Skill markdown。
- `SHA256SUMS`：发布文件校验值。

v1.0.2 是 1.0 的修复版本：桌面端在运行记录、设置与使用手册三个整页视图下自动收起
右侧文件与预览面板，回到会话时恢复原布局；AgentMesh Skill 把宿主枚举修正为
`claude-code`，补充了直接询问已注册 Agent 的 `agents list` / `call` 用法，并移除了
会遮蔽全局版本的项目级旧副本；图片缩略图在加载阶段重新显示文件名、尺寸和「加载中」标签。

1.0 本身是不兼容重构：旧版本遗留的隔离探针、兼容自检和受限执行层已移除，
旧成员的原生会话绑定可能不再匹配，界面会提示替换会话。CLI 与 Desktop
继续是两个独立安装渠道，两个渠道需使用同一版本。

从 1.0.3 起运行时数据版本为 2。CLI 与 Desktop 版本不一致时会互相拒绝并提示
「Runtime service version mismatch…」：先停掉旧后台服务（旧版 App 内「停止后台服务并退出」
或用同版本 CLI `agentmesh service stop`），再升级并重开；旧服务空闲 5 分钟也会自行退出。
`agentmesh service stop` 可以停止版本不一致的后台服务；桌面端遇到旧版本服务时会打开提示页，
显示旧服务的版本与来源，并可一键停止后重试。

CLI 也发布到公共 npm registry：

```bash
npm install -g @jinhx128/agentmesh
agentmesh --help
```

`@jinhx128/agentmesh` 的 `bin` 仍然是 `agentmesh`，所以安装后命令名不变。
Release 资产是固定快照；Desktop Studio 修复需要安装包含该修复的新 DMG，不会因为
更新 PATH-visible CLI 自动改变已经安装的 `AgentMesh.app`。

「设置 → 关于 → AgentMesh CLI」列出 App 内置入口、npm 全局安装及其他来源的路径和版本。
「当前生效」以新登录终端解析的命令及实际版本为准。「设为默认」通过 `~/.local/bin/agentmesh`
切换到选定安装，验证失败会恢复原入口。已有终端可能缓存旧路径，请打开新终端后重新检测。
App 内置 CLI 使用随应用升级的 Node 和 CLI，由桌面应用管理，不在设置中单独卸载。
npm 更新和卸载仅操作所选全局目录。
来源未知的命令仅供查看，应用不会覆盖已有的第三方入口或修改终端配置。

## 组件

AgentMesh 由三层组成。

### CLI

`agentmesh` 是主要运行时入口，负责：

- 管理本机 agents、workflows、MCP servers 和 model aliases。
- 创建 run packet，并把 workflow 的 stage assignment、fallback、timeout、context policy
  和 release policy 固化到本地文件。
- 调用底层 agent CLI，记录 stdout、stderr、timing、exit code、artifacts 和 events。
- 支持 `run create|dispatch|retry|resume|attach|status|events|validate` 等运行操作。
- 生成 release-check summary，把 diff、verification、review findings、decision 和 verdict
  汇总成可读证据。

### Studio

Studio 是本地 Web UI。它读取同一套 runtime API 和 packet 文件，可以查看：

- Runs 与 Calls 会按活动时间混排在统一导航中，支持中文展示标题、日期分组、组内 5 条预览、搜索和自动刷新。
- 运行/调用详情、events、artifacts、review evidence 和 release evidence。
- Agents、workflows、MCP 和保留的高级设置；预设与全局分工已移除。
- Agent lifecycle 操作的命令、stdout、stderr、状态和错误。

Studio 有两种运行方式：

- `agentmesh studio`：本地浏览器里的 Web Studio。
- `AgentMesh.app`：Tauri macOS Desktop Studio，包含 app-managed runtime。

### Skill

AgentMesh Skill 是给入口 agent 看的协议说明。安装后，Codex、Claude Code、
Antigravity CLI 或 OpenCode 可以知道什么时候调用
`agentmesh`、怎么创建 run、怎么读取 packet、怎么提交 review 结果。

Skill 只是一份 host guidance，不包含私有 CLI 副本。入口 agent 要真正调用
AgentMesh，机器上必须先有 PATH-visible 的 `agentmesh` 命令。

## 系统要求

CLI：

- Node.js `>= 22`
- npm
- macOS、Linux 或其他能运行 Node.js 的本地环境

Desktop Studio DMG：

- macOS 12 或更新版本
- 当前 Release 的 DMG 是 `aarch64`，面向 Apple Silicon
- 未签名；首次打开可能需要右键 Open，或在系统安全设置里允许

底层 agent CLI 按需安装：

```bash
node --version
codex --help          # 使用 Codex CLI agent 时需要
claude --help         # 使用 Claude Code CLI agent 时需要
agy --help            # 使用 Antigravity CLI agent 时需要
opencode --help       # 使用 OpenCode CLI agent 时需要
```

也可以让 AgentMesh 用统一 resolver 检测当前机器上已安装的 provider CLI：

```bash
agentmesh cli detect --json
```

这些 CLI 的登录态由它们自己管理。AgentMesh 不保存 provider token，也不替它们登录。

## 安装 CLI

### 从 GitHub Release 安装

```bash
npm install -g https://github.com/jinhx128/agentmesh/releases/download/v1.0.2/agentmesh-1.0.2.tgz
agentmesh --help
agentmesh --version
agentmesh doctor --json
```

如果已经下载了 tarball：

```bash
npm install -g ./agentmesh-1.0.2.tgz
agentmesh --help
agentmesh --version
agentmesh doctor --json
```

检查当前安装版本和 GitHub Release 最新版本：

```bash
agentmesh version --json
agentmesh update check --json
```

CLI 更新使用 Release tarball，通过 npm 覆盖当前全局安装：

```bash
agentmesh update install --target cli
```

如果只想确认将执行的命令：

```bash
agentmesh update install --target cli --dry-run --json
```

### 从源码使用

```bash
git clone https://github.com/jinhx128/agentmesh.git
cd agentmesh
npm install
npm run build
node dist-node/packages/cli/src/cli.js --help
```

开发机上可以链接成全局命令：

```bash
npm link
agentmesh --help
agentmesh doctor --json
```

`npm link` 会把当前 checkout 作为本机全局 `agentmesh` 命令。换机器使用时，推荐重新
clone 或安装 Release tarball。

## 安装 Desktop Studio

从 Release 下载：

```text
AgentMesh_1.0.2_aarch64.dmg
```

打开 DMG，把 `AgentMesh.app` 拖到 Applications。因为 v1.0.2 的 DMG 未签名且未 notarize，macOS
可能提示无法验证开发者。可以右键应用选择 Open，或在 System Settings / Privacy &
Security 里允许打开。

升级时请退出正在运行的 AgentMesh Studio，然后用新 DMG 里的 `AgentMesh.app` 完整替换
旧应用。不要混用不同版本的 app resources、sidecar 或 UI assets；如果只更新全局 CLI，
已经安装的 Desktop Studio 不会随之更新。

可以用 CLI 查看 Desktop Studio 是否有新 DMG：

```bash
agentmesh update check --json
agentmesh update install --target desktop --dry-run --json
```

`0.1.10` 尚未包含应用内 updater，因此升级到首个 updater-enabled 版本 `0.1.11` 时仍需
手动用 DMG 替换 `/Applications/AgentMesh.app`。安装 `0.1.11` 后，Settings / About 可以
检查、下载、验签、安装并重启后续版本。

DMG 只提供 Desktop Studio。Codex、Antigravity CLI、OpenCode 或
Claude Code 如果要通过 Skill 调用 AgentMesh，仍然需要 PATH-visible 的
`agentmesh` CLI。

Desktop Studio 内的 Settings / Agent Integrations 会检测 PATH 中的 `agentmesh`，执行
`--version` 显示实际版本，并通过公共 npm 安装或更新 `@jinhx128/agentmesh@latest`。
界面不要求用户输入 Bin 路径，也不会自动修改 shell profile 或请求管理员权限。
从 v0.1.12 开始，Finder、Dock 或 `open` 无参数启动会从 workspace registry 选择最近启用且
仍存在的工作区，不会把 macOS app 的 `/` 工作目录当作 workspace。CLI 和 flow 操作过的
项目会自动进入 registry；也可以显式注册并检查：

```bash
agentmesh workspaces add /path/to/project
agentmesh workspaces list
```

如果项目尚未注册，Desktop 会安全回退到 Home。需要固定启动项目时，可以用
`AGENTMESH_STUDIO_WORKSPACE=/path/to/project`，或运行
`/Applications/AgentMesh.app/Contents/MacOS/agentmesh-studio-desktop --workspace /path/to/project`。

## 安装 Skill

先确认 `agentmesh` 在 PATH 中可用：

```bash
agentmesh --help
```

然后只给实际使用的 host 安装 Skill：

```bash
agentmesh skill install --target codex
agentmesh skill install --target antigravity
agentmesh skill install --target opencode
agentmesh skill install --target claude
```

验证：

```bash
agentmesh skill verify --target codex --json
agentmesh skill verify --target antigravity --json
```

导出 Skill markdown：

```bash
agentmesh skill export --format markdown > agentmesh-skill.md
```

Release 里的 `agentmesh-skill-1.0.2.md` 是同一份可单独下载的 markdown。Skill 安装到用户
主目录下的全局路径，一次安装对所有项目生效。手动安装时，
Codex、Antigravity CLI 和 OpenCode 使用：

```text
~/.agents/skills/agentmesh/SKILL.md
```

Claude Code 使用：

```text
~/.claude/skills/agentmesh/SKILL.md
```

## 支持的 agent 工具

`agentmesh adapters list` 会列出运行时支持的 adapters。
`agentmesh cli detect --json` 只检测上表这 4 个 provider CLI 的命令、路径来源和版本；
不检测 `command` adapter，也不要求 4 个工具全部安装。

| Adapter | Alias | 默认命令 | 模型处理 | 备注 |
| --- | --- | --- | --- | --- |
| `codex-cli` | `codex` | `codex exec` | AgentMesh 传 `-m <model>` 和 reasoning effort | 适合 plan、execute、verify、review、decide |
| `claude-code-cli` | `claude` | `claude -p` | AgentMesh 传 `--model <model>` 和 effort | 依赖 Claude Code CLI 自己的登录态 |
| `antigravity-cli` | `antigravity` | `agy` | 从 `agy models` 发现实际模型 slug，会话强度取自 ACP 目录 | Call/Run 传 `--model`、`--effort`；会话使用受控 ACP |
| `opencode-cli` | `opencode` | `opencode run` | AgentMesh 传 `--model <model>` 和 variant | 依赖 OpenCode CLI 自己的 provider 配置 |
| `command` | 无 | 自定义命令 | 无固定模型语义 | 用于接入任意本地可执行命令 |

所有 AI CLI adapters 默认可承担这些 stage：

```text
plan, execute, verify, review, decide
```

可以在 agent 注册时用 `--capability` 缩小能力范围。

## 注册 agents

查看可用 adapter：

```bash
agentmesh adapters list
```

添加 Codex agent：

```bash
agentmesh agents add \
  --adapter codex \
  --model gpt-5.5 \
  --label "Codex GPT-5.5 High" \
  --reasoning-effort high
```

添加 Claude Code agent：

```bash
agentmesh agents add \
  --adapter claude \
  --model claude-opus-4-6 \
  --label "Claude Opus 4.6 High" \
  --reasoning-effort high
```

添加 Antigravity agent：

```bash
agentmesh agents add \
  --adapter antigravity \
  --model "claude-sonnet-4-6" \
  --label "Antigravity Claude Sonnet 4.6" \
  --reasoning-effort none
```

模型值以本机 `agy models` 的实际 slug 为准，例如 `claude-sonnet-4-6`。Call/Run 传入 `--model`，非默认强度另传 `--effort`；旧配置 `model = "current"` 仅在该调用路径兼容工具当前模型。

Antigravity 会话使用已验证的 **agy 1.5.5 / ACP v1**，从 ACP 元数据读取每个模型实际支持的思考强度，不根据显示名称推断；读取目录不调用模型。当前 Gemini 目录提供 low/medium/high，Claude 与 GPT-OSS 目录仅提供工具默认。会话使用每成员、通道、代际独立的私有存储和空工作目录，登录文件仅引用；关闭原生工具、MCP、技能和默认自定义注入。邀请、原生ID续聊、成员各自FIFO与并发、取消、授权附件及 runtime 文件操作沿用会话合同。缺失会话、配置不符或未知版本均阻断，不静默创建新会话；隐藏历史不额外要求付费模型探针。工作空间文件读写通过 AgentMesh 授权协议。此合同不等于 OS 沙箱，也不解除独立 reviewer 续聊门禁。

添加 OpenCode agent：

```bash
agentmesh agents add \
  --adapter opencode \
  --model xiaomi/mimo-v2.5-pro \
  --label "OpenCode Mimo V2.5 Pro" \
  --reasoning-effort high
```

查看 agents：

```bash
agentmesh agents list
agentmesh agents show <agent-id> --json
```

Agent 可以设置 `context_level = "full" | "skills" | "lean"`，会话成员创建时复制该快照，之后可在自己的三档配置中独立修改；修改 Agent 不会回写已有成员。

删除：

```bash
agentmesh agents remove <agent-id>
```

Agent 注册写入用户级配置：

```text
~/.config/agentmesh/config.toml
```

同一台电脑上的多个项目可以复用同一批 agents。

## 直接调用 agent

`call` 用于对单个 agent 发起一次直接调用，并在 `.agentmesh/calls/` 下记录证据。

```bash
agentmesh call --agent <agent-id> --prompt "检查当前改动有没有明显风险" --json
agentmesh call --agent <agent-id> --prompt-file ./prompt.md --output-file ./review.md
```

`--output-file` 必须位于当前工作空间（cwd）内，记录型调用会拒绝指向工作空间外的路径（`output file escapes workspace`）；不传时结果写入该次调用的 `output.md`。

Call record 包含 prompt、output、stderr、exit code、timing 和结果处理状态。
`--context` 支持 `full`、`skills`、`lean` 三档：`full` 按 CLI 默认行为加载指令、Skills、插件、MCP、Hooks 和完整工具集；`skills` 保留指令与 Skills，关闭插件、MCP、Hooks 等可选扩展；`lean` 再关闭 Skills，只保留必要指令、模型、认证和权限控制。未指定时使用 Agent 的 `context_level`，注册时可通过 `--context-level full|skills|lean` 设置，默认 `full`。当前 Antigravity 直接调用只支持 `full`，会话成员只支持其已隔离的 `lean`；不支持或无法证明的组合会在启动前明确拒绝。Codex 和 Claude 的直接调用会提取 Provider 报告的输入、输出和缓存用量；缺失项标为未知，不按字节估算。
只有实际消费调用结果的主控 Agent 或 Workflow 才能确认结果状态；Studio
只读展示调用证据。主控从 `call --json` 取得 `call_id` 后，在确实采用或放弃
结果时调用 `agentmesh calls mark`；同一 `--comparison-group` 的多个结果最终
通过 `agentmesh calls select` 选择。调用成功本身不等于结果被采用。
`calls mark/select` 可传 `--summary-file <path>` 提交只含 `task`、`outcome`、`process`
的纯 JSON，用于 Studio「调用概览」；非法摘要只写入 `summary_warning`，不阻止状态更新，终端 Call 在摘要缺失或非法时使用运行时兜底概览。
`rejected` 保留摘要并标记「未采纳」，被 `select` 替换的旧调用会清除旧摘要。

截图或文件路径不可靠时，可先从 stdin 导入有效期 1 小时、绑定当前工作空间的附件句柄，
再通过 `--attachment <id>` 传给 `call` 或 `run create`（可与 `--file` 混用）：

```bash
agentmesh attachments import --stdin --name screenshot.png --json < ./screenshot.png
agentmesh call --agent <agent-id> --prompt-file ./prompt.md --attachment att-... --json
```

## Workflows 与 Run

任务和直接调用支持可选 `--title <title>` 作为展示标题。

Agent id 使用短内部 id，命令与配置以它作为稳定引用。

AgentMesh 的公开概念只有三个：`call` 直接询问一个 Agent，`run` 执行可跟踪任务，
`workflow` 保存阶段、交付要求、人员与策略。独立的 Preset、Flow 命令和 Packet 用户入口已删除。

内置工作流只有五个：

- 制定计划 `w-4963ede2`：plan → decide
- 独立审查 `w-9d94d0db`：review → decide，强制独立审查
- 任务交付 `w-f43236a0`：plan → execute → review → decide；可加复现和验证要求
- 调研与交接 `w-218be11e`：plan → execute → decide；可要求交接材料
- 发布检查 `w-67ef1b1f`：review → decide，强制独立并校验发布结论

`run create` 只创建任务，模型调用数为零。`--workflow` 或 `--workflow-file` 必须二选一，
也必须在任务文本和任务文件之间二选一。每个实际节点用 `--assign <节点>=<Agent>` 指定。
本次指定覆盖该节点保存的分工；必需审查策略仍取并集。

```bash
agentmesh run create --workflow w-f43236a0 \
  --require reproduce --require verify \
  --assign plan=current --assign execute="$DEV" --assign "verify=$QA" \
  --assign "review=$OPUS" --assign decide=current \
  --title "修复登录超时" --task-file ./bug.md
```

`--require reproduce` 保留复现证据要求，`--require verify` 在 execute 与 review 之间插入一个
真实验证节点，`--require handoff` 保留完整交接材料。要求可以组合且去重。它们不是独立场景。
验证报告为空或缺失时不能完成，也不能进入后续审查。当前按节点精确指定；重复阶段使用
`review`、`review_2`。`current` 必须单独占用节点，不能与 worker 混在同一节点。

查看和推进任务：

```bash
agentmesh run status <run-id>
agentmesh run events <run-id>
agentmesh run artifacts <run-id>
agentmesh run dispatch <run-id> --node all
agentmesh run retry <run-id> --node review
agentmesh run resume <run-id> --node decide
agentmesh run prompt <run-id> --node plan
agentmesh run attach <run-id> --node plan --file plan.md
agentmesh run validate <run-id>
```

`run prompt` 只生成提示，不推进任务。状态和事件读取使用同一契约。旧 `flow`、`packet`、`preset`
命令返回非零；旧配置不迁移，删除旧本机数据后重新配置。

强制升级不读取、迁移或兼容旧 AgentMesh 本机数据。执行升级前停止旧服务并退出 AgentMesh Desktop，
删除旧的 `~/.config/agentmesh`、`~/.local/share/agentmesh` 与工作区运行目录 `.agentmesh/runs` 等本机状态；
项目源码中受 Git 管理的 `.agentmesh/spec` 和 `.agentmesh/corrections` 不属于运行数据，必须保留。

升级后以空状态重新注册 Agent、创建工作流和完成任务，不提供旧 ID 别名、双写或回退入口。

## Reviewer Session 复用

`agentmesh run resume <run-id>` 恢复的是 AgentMesh Run 中断或待处理的 workflow stage；
Reviewer Session resume 则是在多次 Run 之间恢复底层 reviewer provider 的会话。两者不是同一件事，
也不会互相替代。

Reviewer Session 有三种请求模式：

- `interactive_continuous`：用于同一个入口宿主对话里的普通连续 review。每轮仍会重发当前 packet、diff、verification、corrections 和风险；恢复成功的证据标记为 `non-hermetic`，provider 历史只作辅助上下文。
- `independent`：始终新建 reviewer 会话并绕过本机 session registry。release、安全、合规、审批、首次冷读等正式 gate 必须使用该模式。
- `auto`：遵循 workflow policy；只有宿主 scope、adapter 能力和安全 registry 都可用时才可能连续恢复，否则安全退化为 fresh。`independent` workflow 不能被 CLI 参数降级。

当前 P5 A/B 未产生合格的 resumed arm：Claude Code 的 independent/fresh 审查能检出缺陷，
但 continuous structured start 失败；OpenCode 的 structured start 失败，independent 对照又超时。
因此所有五个内置 reviewer provider 均保持 fresh-only；Claude Code/OpenCode 的底层结构化 probe
代码仅供后续重新验证，不在默认 runtime 启用。入口宿主仍可传递安全的 conversation scope，
但这不代表对应 reviewer provider 已启用 resume。

同一入口对话第一次需要连续 review、且宿主没有 native scope 时，先生成 propagated scope：

```bash
agentmesh sessions scope create --host codex --json

agentmesh run create \
  --workflow w-f43236a0 \
  --assign plan=current --assign execute=current \
  --assign review=<reviewer-agent-id> --assign decide=current \
  --review-session-mode interactive_continuous \
  --host-kind codex \
  --conversation-scope amscope_v1:11111111-1111-4111-8111-111111111111 \
  --task "复审当前改动"
```

后续调用只在同一入口宿主对话内原样复用该 `amscope_v1` token。token 丢失或无效时省略
`--conversation-scope` 并 fresh；不得从 workspace、repository、worktree、旧 packet、provider state
或其他宿主对话推断或恢复 scope。不要传递 provider/native session ID。

本机会话管理命令：

```bash
agentmesh sessions list --json
agentmesh sessions inspect <session-ref> --json
agentmesh sessions close <session-ref> --json
agentmesh sessions close --scope <scope-ref> --json
agentmesh sessions purge --expired --json
```

默认生命周期是空闲 2 小时、绝对最多 12 小时、最多 8 次成功 resume；provider retention 更短时
以 provider 为准。过期、不存在、context overflow 或不支持的 adapter 最多一次有界 fresh recovery；
认证、权限或 trust 失败不会被静默伪装成 fresh 成功。

Registry 只保存在本机用户配置目录，保存 provider opaque ID 但不进入 packet、logs、errors 或 Studio。
AgentMesh 不读取 provider token、cookie、keychain、登录态或私有 session store；Studio 只展示不可逆
`session_ref` 与 reviewer、host、mode、last-used、expiry、hermetic 状态，并提供关闭和过期清理。

## Packet 文件

每个 workflow run 都落在 `.agentmesh/runs/<run-id>/`，核心文件包括：

- `request.md`：原始任务。
- `context.md`：输入上下文、MCP 资源、项目事实、corrections 和 provenance。
- `status.json`：workflow、stage、assignment、attempt、timeout、fallback、release verdict，以及最终 decide 写入的结构化 `summary`、阶段摘要与 `stage_results`（缺失或非法时附 `summary_warning` 等诊断并生成运行时兜底摘要）。
- `events.jsonl`：append-only 事件流。
- `artifacts.toml`：stage artifacts 的索引。
- `plan.md`、`handoff.md`、`findings.md`、`decision.md`、`release-summary.md` 等 stage 输出。

最终 `decide` 阶段需在 `decision.md`（重复节点为 `decision_2.md`）中包含唯一的 `agentmesh-summary` fenced JSON 块，只含 `task`、`outcome` 和可选的 `process`；runtime 在阶段完成后解析并写入 `status.json.summary`。超长字段自动截断，未知字段忽略；缺失、重复或非法摘要会记录诊断并生成运行时兜底摘要，不阻断阶段完成，也不新增 `artifacts.toml` 条目。

Packet 是本地事实来源。Studio、CLI status、release summary 和 read SDK 都读同一套文件。

## Review 和 release evidence

Review stage 会保留每个 reviewer 的原始输出、失败说明和聚合结果。Decide stage 负责把
review findings 分类成 controller 可执行的结论。

Release summary：

```bash
agentmesh release-check summary <run-id> --write
```

输出会记录：

- 相关 diff 或 scope。
- verification evidence。
- reviewer findings。
- skipped checks。
- residual risk。
- release verdict。

`release-check` 不替用户做发布决策；它把本地证据整理成可审计的文件。

## Studio 使用

Web Studio：

```bash
agentmesh studio --port 4777
```

常用选项：

```bash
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

Studio 使用本地 App Server，不把通用 shell command 暴露成 HTTP API。Desktop Studio
通过 per-launch token 和 HttpOnly cookie 保护本地页面访问。

## 配置模型

AgentMesh 读取多个配置层：

1. 内置 defaults。
2. 用户配置：`~/.config/agentmesh/config.toml`
3. 项目配置：`./.agentmesh/config.toml`
4. 显式 overlay：`--config <path>` 或 `$AGENTMESH_CONFIG`

常见写入位置：

- `agents add/remove` 写用户级 `~/.config/agentmesh/config.toml`。
- `mcp add/remove` 写用户级 `~/.config/agentmesh/config.toml`。
- `workflows add/remove` 管理用户级 workflow registry。
- `agentmesh init` 初始化当前项目的 `.agentmesh/config.toml` 和 `.agentmesh/` 目录。

项目配置适合放 run defaults、context policy、review policy 和 release policy。
人员、阶段与替补保存在对应 Workflow。旧 workflow defaults、default stage agents 和全局 fallback 不迁移，升级时直接清理旧本机数据。

## MCP resources

添加 MCP server：

```bash
agentmesh mcp add docs --command node --arg ./mcp-server.js --resource-hint docs://overview
agentmesh mcp list
agentmesh mcp inventory --json
```

在 run 中引入 MCP text resource：

```bash
agentmesh run create --workflow w-f43236a0 \
  --assign plan=<planner> --assign execute=<worker> \
  --assign review=<reviewer> --assign decide=<decider> \
  --mcp-resource docs:docs://overview \
  --task "根据文档完成修改"
```

MCP 读取失败不会被静默吞掉。Packet 会记录失败类型、server id、URI、stderr 或协议错误，
让 reviewer 能看到上下文缺口。

## Corrections 和 project spec

Corrections 是本地长期事实修正，用于提醒 agent 避免重复犯错：

```bash
agentmesh correction add \
  --scope repo \
  --statement "本项目不再使用 Gemini CLI adapter，使用 antigravity-cli"

agentmesh correction list --json
agentmesh correction supersede <correction-id> --statement "更新后的事实"
```

Project spec 可以记录项目事实：

```bash
agentmesh spec check --path .agentmesh/spec/project.toml --json
```

创建 run 时可用 `--include-spec` 把项目事实加入 context。

## Doctor 和诊断

查看整体环境：

```bash
agentmesh cli detect --json
agentmesh doctor --json
```

`cli detect` 只检查支持的 provider CLI 是否能通过 PATH、常见安装目录或登录 shell 解析到；
`doctor` 会进一步检查已注册 agent、模型、help/version probe、auth probe、MCP 和 packet compatibility。

只检查指定 agent：

```bash
agentmesh doctor --agent <agent-id> --json
```

跳过非交互 auth probe：

```bash
agentmesh doctor --skip-auth-probe --json
```

Doctor 会检查配置层、agent command、model 解析、help/version probe、auth probe、MCP
配置和 packet compatibility。底层 CLI 未登录、命令不存在、模型不可用或 Antigravity
尚未拉到模型列表时，AgentMesh 会把对应状态暴露给 CLI 和 Studio。

## 本地开发

安装依赖：

```bash
npm install
```

构建：

```bash
npm run build
```

测试（默认快速层，跳过 closure-round 慢用例）：

```bash
npm test
```

发版前全量测试（包含 `conversation-session-decision-closure-round*` 慢层，共 16 个文件 30 个分组用例、195 个场景；慢层按该文件名模式识别，新增同类慢测试需遵循命名）：

```bash
npm run test:full
```

发版验收同时执行 `npm run test:full` 与 `npm run cli:install-smoke`。

CLI 安装包 smoke：

```bash
npm run cli:install-smoke
```

生成 GitHub Release 形态的本地资产：

```bash
npm run release:assets
```

生成未签名 macOS DMG：

```bash
npm run studio-desktop:package:dev
cargo tauri build --config apps/studio-desktop/src-tauri/tauri.conf.json --bundles dmg --debug
```

发布 npm 包：

```bash
npm run publish:npm
```

如果 npm 开了 2FA：

```bash
npm run publish:npm -- --otp <one-time-code>
```

准备并发布 GitHub Release：

```bash
npm run publish:github -- --notes-file <release-notes.md>
```

只推送 tag 不算完成发布；GitHub Releases 页面必须能看到同名 Release 和完整资产。
完整 checklist 见 `docs/distribution/github-release.md`。

打包前需要本机安装 Rust 和 Tauri CLI：

```bash
cargo install tauri-cli --version "^2" --locked
```

## 仓库结构

```text
apps/studio-web/              React/Vite Studio 前端
apps/studio/                  Web Studio 启动入口
apps/studio-desktop/          Tauri Desktop Studio 和 sidecar host
packages/cli/                 agentmesh CLI
packages/runtime/             config、workflow、packet、dispatch、doctor、adapter runtime
packages/core/                schema、stage type、packet contract
packages/sdk/                 read-only SDK
packages/skills/              AgentMesh Skill 生成、安装和验证
docs/contracts/               runtime 和文件格式 contract
docs/distribution/            CLI、DMG、coinstall 分发说明
tests-node/                   Node test suite
```

## 安全边界

- AgentMesh 不保存 provider token。
- AgentMesh 不绕过底层 CLI 的登录态。
- Desktop Studio 的本地 App Server 使用 per-launch token 和 cookie bootstrap。
- Studio API 不提供任意 shell command 路由。
- Project config 不应该存放 secret。
- DMG 当前未签名，不适合作为企业静默安装包。

## 常用命令速查

```bash
agentmesh --help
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
agentmesh studio --port 4777
```
