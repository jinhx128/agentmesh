> 历史归档：此文件仅保存旧团队实现证据，不作为当前待办。当前方案见仓库根plan.md。

# AgentMesh 通用协作群：产品方案与实施计划

> 后续“独立工作空间会话客户端”改造使用 [2026-11-05 正式方案](docs/superpowers/plans/2026-11-05-workspace-conversation-client.md)。本文件保留原团队功能的实施与验收历史；新改造只在后续方案维护待办，新方案已按用户最新决定定稿：统一会话、可切主Agent、Git专属变更、无旧数据兼容；新增三轮Opus 5.5审查的实质意见已闭合，末轮措辞按建议修正并主控核对。设计ready，产品not_ready，等待实施授权。

- 日期：2026-10-30。
- 文档状态（更新至2026-11-05）：P1–P7源码实现与阶段验收完成，ready限本计划公开支持范围。P7.1基础门禁26d2bee、P7.2客户端e20d353、P7.3执行与软件验收ba2396a已提交；P7.Z独立范围审查LGTM，workflow-20261105112759裁决ready。最终生产源码2并发全量1323通过1平台跳过，追加混合交付后默认runner组合93/93及前端/边界/diff通过。正式发布、签名、公证与未测平台不包含在ready结论内；当前保留分支，未推送或合并。
- 目标：让用户在 Studio 建立长期多 agent 团队，分配职责，让成员自主讨论并交付方案、研究、文档、分析或软件，同时看清人员、责任、进度、全过程、上下文和产物。
- 技术基础：沿用本仓库 Node.js >= 22、TypeScript、React、Mantine、Vite、app-server 与现有 CLI adapter；第一版不引入新的数据库、前端框架或 agent 宿主协议。
- 维护约定：根目录 `plan.md` 是本功能唯一有效规格、实施清单和进度事实源；旧讨论稿仅保留指向本文件的索引。首版按 P1–P6 推进；P7 为后续工作目录/workflow 扩展，不阻塞首版，使用 `superpowers:executing-plans`；默认一个主控，外审通过 AgentMesh 完成，不默认启动并行编码。

## 1. 已确认需求、事实与设计边界

### 1.1 用户硬性要求

| 编号 | 要求 | 完成标准 |
| --- | --- | --- |
| U1 | 通用协作，覆盖写方案、调研、分析、文档和代码 | 无 Git 仓库也能从建群到交付，验收不依赖代码测试 |
| U2 | 拉多个 agent、分别指定职责、成员自主讨论执行 | 成员可定向提问、分工、交接、复核，用户无需手工转发 |
| U3 | 群长期存在 | 一个目标完成后保留成员、历史和结论，再接下一目标 |
| U4 | Studio 是主要交互入口 | 建群、资料配置、分工、交流、决策、暂停恢复和成果查看全程可在 UI 完成 |
| U5 | 一眼知道整体有谁、负责什么、进行到哪 | 固定概览显示成员职责/当前工作、任务计数、阻塞、等待事项、下一步和活动时间 |
| U6 | 看到整体会话过程 | 用户消息、成员互聊、交接、决策、产物和状态变化可追溯、筛选、定位 |
| U7 | 理解与管理上下文 | 查看共同资料、约束、决策、成员上下文，以及某次调用实际注入的内容和来源版本 |
| U8 | 用户随时参与和干预 | 普通发送、@成员、补充资料、调整任务、处理决策、暂停/取消均有明确语义 |
| U9 | 形成可交接方案 | 本文件包含模块边界、接口、阶段任务、验收、外审、风险及恢复措施 |

### 1.2 方案制定时的代码事实（2026-10-30历史基线）

- 现有 workflow 是复用流程定义，run 是执行实例，结束后仍保留 packet、事件与产物。Room 不以延长 run 生命周期实现。
- `packages/runtime/src/adapters.ts` 负责 CLI 调用；现有异步调用有超时处理，但尚无面向 Room 的逐回合事件、外部取消和统一任务生命周期接口。当前异步 spawn 未显式设置 cwd，实现前必须修正并回归验证。
- 主控本轮核对：同文件目前把 stdout/stderr 累加到字符串；`adapters/invocation.ts` 的 fresh 调用与 structured session 使用不同输出处理路径，不能直接将所有 stdout 当作 Room 信封。配置加载当前使用传入 cwd，新增隔离执行目录时必须保留原记录工作区的 agent 配置解析来源。
- `packages/runtime/src/calls/history.ts` 通过 `agentmesh.toml` 或 `.agentmesh` 识别工作区，不要求 Git；因此无 Git 房间可复用记录基础，不能在新模型中增加全局 Git 门槛。
- `packages/runtime/src/flow/`、`packet/`、`reviewer-sessions/` 提供执行、上下文、元数据锁和会话租约。现有锁不等于工作目录文件隔离。
- `apps/studio-web/src/app/App.tsx`、`features/navigation/ActivityNavigator.tsx` 组织 Run/Call 导航；已有 API client、产物预览和状态反馈可以复用。
- 当前 adapter 能力主要是非交互调用和部分原生会话支持，不能据此假定均支持结构化动作、流式输出、强制只读、目录限制或完整工具轨迹。
- 上述为静态阅读结论；本轮未执行产品代码测试。拟新增文件和接口在本文件中均标为计划，不当作现有能力。

### 1.3 总体取舍

采用“持久协作群 + 一个当前目标 + 默认主持成员 + 专员直接协商 + 运行时控制调度”。目标内部可以有多个并行任务；首版每群只有一个活跃目标，其他目标排队。

主持成员负责整理目标、分工、追踪阻塞和汇总，不要求所有对话经过主持。成员可以直接互问、交接和复核。运行时控制身份、投递、任务归属、资源许可、预算和停止，模型输出不能绕过这些规则。

未选择“给 workflow 加无限循环”：它不足以独立承载长期成员与上下文。未选择“所有消息唤醒所有人”：会造成重复执行与回复扩散。

首版交付完整 Studio 通用协作闭环：长期群、多个成员直接讨论分工、基于所供资料的研究/分析、方案/文档成果、全过程与实际上下文查看、用户干预和暂停恢复。首版仅启用已验证的禁用工具成员，由运行时读取授权资料并保存成果。共享业务目录修改、原生工具、Room CLI/独立 SDK 和 workflow 自动触发放到后续 P7；已有 Run/Call 可继续独立使用，不能在 UI 伪装成群已具备执行能力。

首版不做：任意联网搜索/自动导航、原生 session resume、跨群协作、多个活跃目标、自动扩招成员、worktree 自动合并、OS 后台自启、自动外部发布和复杂记忆检索。

最小交付边界：一个已验证 provider 的三个独立成员就能组成团队；每家 provider 单独验证后开放。先证明“建立团队→互问分工→形成成果→用户查看和介入→下个目标复用团队”这一整条流程。首版仍可讨论代码、生成示例文本和技术方案；直接修改业务代码/执行命令在 P7 开放，界面和文档必须写清。

分期发布不等于删减原始目标：用户要求包含代码在内的通用自主执行，因此 P7 仍属于完整产品交付范围。P1–P6 可先发布受限首版，但 U1 的软件执行与 U2 的对应执行场景只有 P7 验收后才算完整覆盖；不能把首版 ready 写成全部需求已完成。仅基于所供资料的研究也是首版限制，不是通用协作群的长期定位。

## 2. 通用任务与交付规则

### 2.1 交付类型与工具权限相互独立

创建目标时选择或由主持提出交付清单，用户可直接编辑；模板只是起点，不固定成员分工和对话顺序。

| 交付类型 | 例子 | 验收方式 |
| --- | --- | --- |
| 方案 / 决策建议 | 技术选型、业务方案、活动方案 | 目标覆盖、备选比较、依据、风险、推荐和未决项；最终业务选择由用户或已授权决策者采纳 |
| 研究 / 分析 | 竞品研究、资料归纳、问题分析 | 问题清单、来源与读取时间、事实/推断区分、冲突证据和局限，独立复核引用 |
| 文档 | plan.md、设计文档、报告 | 章节清单、版本一致性、引用可追溯、指定版本复核；不要求 npm test |
| 软件（P7 开放） | 修改代码、修复缺陷 | 针对稳定代码/输入版本的检查命令、差异和复核证据；首版不可创建依赖执行检查的软件交付项 |
| 自定义 | 用户自行定义的成果 | 用户提供的明确清单，结构检查加指定成员复核或用户验收 |

一个目标可以同时交付“选型建议 + 方案文档 + 示例代码”。每个交付项有自己的类型、验收规则和状态，不把整个目标粗暴升级成“代码型”。新增交付范围或放宽用户验收条件需要用户同意；成员不能通过改标签跳过原有验收。

首版示例代码仅作为方案/文档中的文本附件，明确标“未执行”，按文档标准复核，不能代表已实现软件。Studio 禁用需工作目录或检查命令的软件模板；API/成员提议同样返回 unsupported，要求缩小目标或等待 P7，不创建永远无法验收的交付项。既有软件交付义务不能静默改成文档来完成。

权限采用可组合的作用域：读附带资料、联网读取、提交成果正文、修改指定工作目录、执行验收命令、申请外部动作。权限与交付类型没有线性等级关系：产出 Markdown 不等于允许改业务仓库，读网页也不代表允许向网站发送信息。

### 2.2 文件与无仓库使用

- 建群时资料目录、输出目录和可选代码仓库分别配置。用户不选目录时，创建应用管理的持久工作区，包含 `.agentmesh` 和 `outputs`，UI 可查看位置并打开/导出。
- Room 的唯一存储位置是所属记录工作区的 `.agentmesh/rooms/<roomId>`；选代码仓库不自动搬迁群记录。已有目录由工作区注册表定位，归档不删除文件。
- Git HEAD 只用于软件任务的检查点；普通文件使用内容哈希和版本。研究目标可以只有网页/消息来源；所有目标均可使用无 Git 的工作区。
- 第一版直接编辑/预览 Markdown、纯文本、JSON；其他文件可登记、预览现有已支持格式或下载。不承诺内置 Word/PPT/Excel 编辑器和全部格式渲染。
- 对话可以生成交付物，但正文必须通过 `artifact.submit` 进入版本化产物存储，不能只散落在聊天里。

### 2.3 自主程度与决策请求

默认允许成员在目标范围内讨论、分工、提出方案、提交版本和复核。主持可在用户授权范围内采纳内部方法、章节安排等工作决策，不强制所有细节都由用户点确认。

用户原始目标、硬约束和明确决定高于成员结论。修改这些内容、扩大授权范围、超预算或无法化解的资料冲突才创建 DecisionRequest；请求包含原因、可选方案、建议、影响任务与不决策时的行为。默认等待，不因超时自动替用户选择。

Grant 记录 capability、精确资源/动作对象、goalId、允许次数/到期条件及授权来源；复用须匹配全部条件，目标结束即失效，用户可在 Studio 查看/撤销。群级默认配置只表达默认偏好，不自动继承跨目标的外部动作授权。

Decision 记录 adopted_by 与 scope（内部工作方法、任务分配、文档结构、用户范围/约束），主持只可采用预先允许的前三类且不能改写锁定字段；范围外转 DecisionRequest。目标页显示主持已采纳决定的未查看计数，可点击追溯和由用户取代。

用户已有明确授权在对应范围和有效期内持续有效，运行时记录授权引用，不重复询问。不能验证目标、内容或动作范围的外部操作不得自动执行。首版不新增通用邮件/部署/交易执行器；不支持的动作显示“该能力未接入”，不能伪装成仅差授权即可执行。

首版运行 Grant 一律绑定单个 goalId；上述“已有授权”指同一目标内仍有效的授权。新目标不复用旧 Grant，用户在新目标中明确要求读取所给 URL 可直接生成该目标的精确 Grant，无需再弹同义确认。已保存且显式保留的群资料可直接注入后续目标，复用内容不等于重新联网读取；刷新来源仍按新目标授权处理。

## 3. Studio 信息架构：全局视图是首版核心

### 3.1 默认页面

```text
┌ 协作群列表 ┬ 当前目标 / 状态 / 已完成任务数 / 最近更新 / 运行连接状态 ┐
│ 搜索/新建  │ 需要关注：等你决策 · 等授权 · 阻塞 · 失败/中断 · 预算   │
│ 群状态     ├──────────────────────────┬──────────────────────────┤
│ 未读变化   │ 会话 | 任务 | 时间线 | 成果 │ 成员总览                 │
│ 归档群     │                          │ 昵称/模型/职责           │
│            │ 用户与成员交流、交接     │ 状态/当前任务/最近动作    │
│            │ 决策卡、任务卡、成果引用 │ 等待对象/排队数/下一步    │
│            │                          │                          │
│            ├──────────────────────────┴──────────────────────────┤
│            │ 发送目标/消息 · @成员 · 附件 · 补充目标 · 暂停/取消    │
└────────────┴─────────────────────────────────────────────────────┘
选中成员/任务/消息/产物 → 详情抽屉：职责、依赖、上下文、证据和调用记录
```

普通窗口持续显示全局概览和成员总览；窄窗口收为可展开侧栏，顶部保留关注计数。视图状态按群记忆，切换页面不丢草稿、滚动位置、筛选和所选目标。长会话按游标分页并限制可见渲染量，避免一次加载所有文本。

### 3.2 页面必须能回答的问题

| 用户问题 | 固定入口 | 展示内容与行为 |
| --- | --- | --- |
| 群里有谁，各自干什么？ | 成员总览 | 成员实例、昵称、模型、职责、负责/复核的任务；同一模型多个实例不混淆 |
| 谁正在干活？ | 成员卡与任务板 | 运行/排队/等待回复/等资源/等授权/中断/失败/空闲，已运行时长、最后确认动作 |
| 总体到哪了？ | 目标条 | 已完成/总任务数、各交付项阶段、阻塞、最近变化；任务增减明确显示，不能按聊天长度生成百分比 |
| 哪里需要我？ | 需要关注栏 | 待决策、待授权、失败/中断、预算耗尽；点击跳转具体原因和可操作卡片 |
| 谁在等谁？ | 任务依赖和成员详情 | 结构化依赖、回复请求、阻塞原因；没有下一步声明就显示未声明，不由 UI 猜测 |
| 他们刚才讨论了什么？ | 群会话 | 用户、主持、专员之间的公开消息和交接；按成员/任务/当前目标筛选，可展开关联回复 |
| 整个过程怎么走过来的？ | 关键时间线 | 分工、任务状态、决策采纳/取代、资料修订、成果版本、复核、暂停恢复；可跳回原消息 |
| 某个结论怎么来的？ | 消息/产物详情 | 作者、任务、调用、上下文快照、来源版本、复核结果和关联决定 |
| agent 到底知道哪些信息？ | 上下文检查器 | 群共有资料、目标/任务输入、成员职责，以及选定回合实际注入包与缺失项 |
| 结果在哪、是不是最新？ | 成果页 | 交付清单、各版本、复核/采纳状态、依据过期标记、下载/打开文件和历史比较 |

概览来自运行时结构化状态，不依赖 LLM 实时总结聊天。LLM 生成的阶段摘要单独标注作者、时间、引用范围和可能过期，不能覆盖真实状态。

### 3.3 核心交互

1. **建群**：选择注册 agent、昵称/职责、主持成员、资料/输出目录和默认授权；显示每个 adapter 当前可用/未验证的能力，不要求先在终端初始化。
2. **发目标**：填写目标、可选交付模板与资料；主持补齐子任务和验收草案。明确请求中的信息直接使用，只有影响范围/权限的缺口才提问。
3. **普通发送**：发送给主持或选定成员；有当前目标时归入该目标的消息，不自动变成所有成员必须遵守的共享约束。无目标时限定为一个直接答复回合，不自主扩散。
4. **新目标**：有活跃/暂停目标时默认排队；需要切换时先完成或取消当前目标。一个目标内部并行任务不受此限制。
5. **@成员**：直接定向投递，忙碌时默认排队，展示回执和排队位置。明确的“打断并调整”才停止当前回合，停止过程有状态。
6. **补充目标/资料**：默认只加入当前目标，创建新版本；可预览影响哪些任务。另设明确的“保留到群知识”操作才跨目标继承；无目标时添加须明确选择群资料。不会追溯改变已运行回合的输入。
7. **任务控制**：用户能改负责人、优先级、依赖、暂停或重新分派。运行中改派要先停止原回合并处理未知副作用，不能立即启动第二个执行者。
8. **成员管理**：可查看/修订职责、添加或停用成员；修订在下一回合生效。忙碌成员停用先停止/排空并安置任务。主持退出前必须交接或将目标暂停。
9. **资料冲突/决策**：UI 显示两边出处和影响范围。用户采纳/否决/要求补充有明确事件，成员结论不得静默覆盖用户硬约束。
10. **离开后回来**：显示“自上次查看后的关键变化”计数与定位，不重新调用模型生成必读摘要；仍可展开完整记录。
11. **完成与继续**：展示成果、验收、残留问题和下一步。交付后群空闲，继续接新目标。归档群保留可读历史并支持恢复。

### 3.4 展示真实性

- 支持结构化文本流的 adapter 展示流式内容；仅返回最终文本的 adapter 展示调用中、计时和已确认事件，结束后展示全文，不模拟打字进度。
- 调用记录只展示 adapter 实际公开的输入、输出、工具事件和错误。不能承诺展示模型隐藏思维、供应商内部上下文或未上报的工具动作。
- 输入、群内可见、已投递、已响应是不同状态；投递确认不等于成员理解了内容。
- 运行时离线时保留最后快照并标明时间；输入可保存为本地草稿，不能显示已发送。重连去重后补齐事件，不把历史流重放成新回复。
- 权限待处理只有 adapter 能传出并接收相应控制时才可操作；不支持时显示能力限制/失败原因，不放永远不会生效的“允许”按钮。

## 4. 上下文、共同知识与文档版本

### 4.1 四层输入与不可变快照

| 层 | 内容 | 写入规则 |
| --- | --- | --- |
| 群 | 长期领域、群级硬约束、显式保留的共同资料/决定 | 用户硬约束仅用户改；目标内结论不自动提升为群知识 |
| 当前目标 | 原始请求、交付清单、验收、预算、目标级讨论 | 原始请求保留；范围修订按授权生成版本 |
| 任务 | 输入/输出要求、依赖、交接、评审依据 | 负责人/主持在授权内更新，有版本和变更原因 |
| 成员/回合 | 职责、相关公开历史、成员摘要、触发消息 | 成员实例隔离；摘要有来源、作者和覆盖范围 |

每个 Turn 启动前冻结 ContextSnapshot：成员职责版本、目标/任务版本、触发消息、按顺序纳入的来源及版本/内容哈希、实际发送文本引用、上下文装配策略版本、截断/省略项及原因、权限和工具能力摘要。

资料、决定和摘要默认属于产生它们的 goalId；任务分配、文档结构、临时约束仅注入该目标。用户明确“保留到群知识”才生成 room 级 ContextEntry，保留原目标/来源引用及事件。完成目标不自动汇入群记忆；历史仍可查看，下一目标只继承群级资料和成员职责，不继承旧待办、授权或完整旧对话。

实际 AgentMesh 注入正文与传输引用应可审计；面向 UI 的展示做秘密脱敏并标明被隐藏区段。凭据只通过受控运行环境传递，不进入正文/快照。供应商或 CLI 自行注入的 system prompt、自动读取规则/文件及私有记忆，在无法观测时列为“宿主附加上下文未知”，不能声称快照等于模型收到的全部内容。

来源经第 6.1 节的受控资料读取服务读取时记录为回合追加的 ContextTrace，保留读取时间和版本，不改写初始 ContextSnapshot。能够自行读文件/联网但未上报轨迹的 adapter 将 provenance_complete 设为 false；失效反查仅覆盖已捕获引用，不把未命中的产物说成一定不受影响。

每条用户/成员消息记录投递目标、turnId 和 snapshotId，成员卡显示与当前相关用户消息的投递水位及尚未送达项；不能凭群里出现消息就显示该成员已收到。

下一回合预览明确标注生成时间和预计版本，不保证等同未来实际执行；真正启动后以该 Turn 的冻结快照为准。正在运行时改资料影响后续回合，当前产出若引用旧版本则标注依据已变更。

### 4.2 上下文装配与预算

按用户硬约束、当前目标/验收、当前任务/触发消息、相关已采纳决策、显式资料、相关历史/摘要的顺序选取。必需项超预算时返回明确输入过大状态，允许拆分任务/资料，不能静默截掉硬约束。

首版采用确定性的大小限制、相关任务/成员索引和引用已有版本摘要，不在装配中偷偷追加 LLM 调用。需要新摘要时创建可见且计入预算的总结回合，其产物标明来源区间和不确定项。

字符/字节数是真实指标；token 只在 adapter 返回实际数据时标为 actual、有估算器时标为 estimated，否则 unknown。费用缺可信数据时不显示伪精确金额。上下文页要列出“可见但本次未注入”的资料和理由，避免把聊天可见性当成共享记忆。

### 4.3 资料冲突、决策取代与可追溯性

资料、结论和决策分别记录：来源事实、模型推断、建议、已采纳决定不能共用一个无区分的记忆字段。冲突条目同时引用双方来源；未裁决前注入冲突提示，不能按最后写入或多数意见静默覆盖。

采纳/撤销通过追加版本或 `supersedes` 关联完成，历史保留。根据快照引用将依赖旧资料/决定的产物和任务标为需复核；运行中回合可以在授权允许时结束，但其产出不能自动成为最新已验收成果。已关闭目标不自动重新执行，由用户或授权主持创建复核任务。

“从后续上下文移除”不删除审计历史，也不能撤回已经发送给 provider 的内容；UI 说明范围。首版不提供无痕擦除、向量检索或自动跨群记忆传播。

### 4.4 产物版本与协同编写

`artifact.submit` 提交正文、逻辑产物 ID、基线版本、所属任务和来源引用。运行时校验内容/路径，在允许目录落盘为不可变版本并记录作者、回合、上下文快照和内容哈希。

多人可分章节或各提一个候选方案。提交时若基线过期，保留候选分叉并标出冲突，不覆盖现有版本；主持或用户汇编为新的版本。首版不自动合并任意文档文本。

复核绑定具体版本和验收清单版本。版本改变使旧复核不再适用于当前候选；发布/导出默认指向已采纳版本，并可明确选择草稿。成果内容写入不会把任务改成软件类型。

## 5. 运行模型、状态与完成判定

### 5.1 实体

| 实体 | 关键字段/用途 |
| --- | --- |
| Room | id、记录工作区、可选资源目录、成员、默认策略、归档状态、revision |
| Member | slotId、agentId、昵称、职责版本、角色、能力快照、配置版本；相同 agent 可多实例 |
| Goal | 当前目标、交付项、预算、授权、状态、验收版本；实现统一使用 Goal 命名 |
| Task | goalId、负责人、复核者、依赖、等待项、交付要求、state、suspended、revision |
| Message | 作者/接收者、可空 goalId/taskId、因果消息、类别、投递状态、sequence |
| Turn | memberId、可空 goalId/taskId、attemptId、epoch、contextSnapshotId、执行引用、生命周期；无 goalId 仅允许单次直接答复 |
| MaterialRequest / MaterialVersion | 请求者/任务、精确读取授权、读取结果、时间/哈希、可注入范围；不自动成为群共同资料 |
| ContextEntry / ContextSnapshot | 版本化资料/摘要/决定与某次调用冻结输入 |
| Artifact / ArtifactVersion / Review | 逻辑成果、不可变版本、引用、基线、对特定版本的复核 |
| DecisionRequest / ActionRequest | 问题/选项或请求动作、影响、授权引用、处理者、状态 |
| Grant / Decision | Grant 的能力/对象/goalId/次数/有效期；Decision 的 goalId、采纳者、权限 scope、依据、被取代记录；跨目标保留另经用户提升为群资料 |
| ExecutionRef | 对现有 run/call 的引用和 origin；不复制它们的业务状态 |
| Event / OutboxItem | 可信状态变化与待投递动作，带 revision、sequence、唯一 ID |
| RoomViewCursor | 当前本地用户在每个群最后实际查看的 sequence，跨窗口/重启持久保存，不代表任意 agent 已读 |

首版目标级讨论允许 taskId 为空，分工后优先按任务组织回复；不新增任意嵌套线程系统。

无活跃目标时的普通聊天复用同一 Turn/快照/调用底座，goalId=null；只注入群资料、接收成员职责、本次问题及其直接问答引用，最多一次调用且 actions 必须为空，禁止 continue、分工、互相唤醒和材料读取。使用有界单次超时，失败显示该消息错误，不暗中创建目标；用户显式“作为新目标”后才进入自主协作。模型返回协作动作时不执行，保留正文并提示需要发起目标。

### 5.2 状态与语义

- 群持久状态：open、archived；运行/空闲/阻塞由当前目标和成员投影，不把群空闲视为目标完成。
- 目标：queued → active；可进入 waiting_user、paused、ready_for_user；终态 completed、cancelled、failed。停止转换期间单独显示 stopping 控制状态。
- 任务：todo、ready、running、waiting_reply、waiting_dependency、waiting_user、in_review、needs_revision、done、failed、cancelled、interrupted。等待状态不得持运行回合或共享写入许可。
- 回合：queued、starting、running、stopping、succeeded、failed、cancelled、interrupted；状态只能由执行证据/授权动作推进。
- 投递：queued、claimed、delivered、responded、failed；交付项有 draft、in_review、needs_revision、ready_for_user、accepted、superseded。

“所有队列空了”只代表当前无工作。若任务未满足验收，目标必须显示阻塞/等待/需处理，而非 completed。失败的可选任务能否豁免由目标规则决定，豁免必须留下接受者和理由。

目标 completed 需要必需交付项均已 accepted、对应版本复核/检查通过、无未处理的副作用未知回合、无未解决的必需决策。研究/方案依然允许明确列出的未决问题，只要验收规则接受其作为交付局限；不得假称所有问题已解决。

用户“结果已收到/采纳”和“某次模型调用成功”分别记录。具有明确自动验收政策的目标可自动结束；需要业务决策的成果进入 ready_for_user，而不是每种任务统一要求点击确认。

Task.running 必须有唯一活动的负责人执行 Turn；其他成员的咨询/复核回合可引用 taskId，但不同时认领或改写该任务的运行归属。负责人回合结束时，在结束事务中清除活动关联，并按已经提交的动作与 disposition 迁至 ready、等待、in_review 或有证据的 done；失败/打断分别进入 failed/interrupted。成功但没有合法下一步或验收证据时显示 waiting_user（原因：结果未完成任务），不能残留 running 或自动假完成。重启发现 running 却无可确认的活动回合时统一标 interrupted。

task.update 是状态变更请求，不能直接绕过完成判定。done 由运行时核对该任务的验收规则和指定版本证据；必需任务的取消/豁免须有用户或获授权主持的理由，不消除交付义务。负责人可报告失败，但失败不等于任务完成。无需成果的协调任务按预先定义的答复/决定条件验收，不强制为每个任务生成文件。

任务暂停采用独立 suspended 标志，不增加一组重复任务状态。用户 task.pause 立即冻结该任务的新回合/消息消费，按既有停止流程终止所属回合，确认退出前显示 stopping，之后显示 paused；其他任务可继续。暂停期间回复/材料到达只入队，不能重新启动任务，依赖它的任务保持等待。task.resume 先检查当前目标可运行、进程已退出且中断已处理，再清除标志并重新评估依赖/投递。目标恢复不自动恢复仍被单独暂停的任务。

暂停运行中任务的具体落点：停止确认前保留 Task.running 与活动 Turn，额外投影 stopping；确认干净退出的事务把仍为 running 的任务转为 ready，保留已提交动作及回执。副作用未知则转 interrupted；原本等待或已由合法动作推进的任务保留其业务状态。paused 仅是 suspended=true 且无活动回合的 UI 投影，不是新的 TaskState；task.resume 不会自动清除 interrupted 或绕过依赖。此规则是负责人回合因 task.pause 结束时的专门转换。

### 5.3 调度与收敛

- 用户普通消息交主持，@ 交指定成员；成员消息只唤醒接收者。普通展示通知不触发回复，下面列明的业务事件才会创建工作待办。
- 用户显式发起全员讨论时创建受控目标级讨论轮次，各成员各回一次，再交主持收敛；回复不触发下一轮广播。
- 停止/取消控制优先；之后按用户请求、定向协作、后台总结排列。优先级不意味着强行打断当前调用。
- 每成员单回合，任务认领使用 revision 比较并原子更新。依赖新增时做环检测；回复等待也记录 owner，超时显示具体等待链。
- 发消息返回投递回执，不同步等对方完成。成员提出求助后让出回合，收到回复再启动新回合，避免互等占资源。
- 首版只设置目标调用数、活动时长、并发数三个调度预算；另开任务不能重置目标预算。运行中回合使用剩余时长为超时上界；创建 attempt intent 与扣减调用额度在同一事务发生，预留即消耗，未 spawn 的取消/崩溃也不自动退回。UI 区分已预留尝试与已启动调用，允许用户明确扩充预算；首版不设无法兑现的金额硬上限。
- 首版不实现语义“无进展”判断或按任务重置的讨论轮次计数器；循环由有限调用数截断，每次输出的动作数量/字节数再受协议上限限制。队列为空且未完成时根据结构化阻塞原因显示状态，不靠模型猜测是否有进展。
- 初始默认值为每目标最多 40 次调用（含 2 次收尾预留）、并发最多 4、活动运行时长 45 分钟；这是待 P1 探针与真实场景校准的产品配置。活动时长为目标处于 active 的墙钟累计值，包含队列/材料等待，不按成员数叠加；paused/waiting_user/ready_for_user 不计时。80% 时提醒，硬限制不自动延长，已预留调用不退回。
- 预算到达后停止新调度；收尾调用只能使用预留额度，否则直接显示已有结果和 waiting_user。用户扩充预算是明确动作，有事件记录。

自主推进必须使用明确的唤醒表，不能要求用户或模型额外发一句“继续”才能流转：

| 已提交的业务事件 | 唯一后续工作 |
| --- | --- |
| 当前目标激活 | 主持整理任务；无 goalId 的普通聊天不走这条链 |
| 已接受任务具备负责人、依赖满足且可执行 | 唤醒负责人开工；task.propose 若仍为候选，先交有权主持采纳 |
| 指定成果版本进入 in_review | 唤醒已指定的独立复核者；未指定则给主持一条安排复核的待办 |
| 指定版本复核要求修改 | 唤醒负责人并注入对应版本和 findings |
| 必需交付达到可汇总/可采纳条件 | 主持汇总并提出完成；业务采纳仍按目标验收政策执行 |
| 依赖解除、指定回复到达、材料/用户决定完成 | 只重新评估登记等待该对象的任务/成员 |

业务事件与候选待办在同一事务产生；以因果事件、接收成员和工作对象/版本去重，同成员多条待办可合并到一次输入。领取前重查目标、任务暂停、预算和最新对象版本；旧版本复核待办失效。同成员仍只有一个活动回合，普通聊天/展示通知不沿这张表扩散。新增实体 ID 通过动作回执进入下一回合，不要求模型猜 ID 或在同一信封引用尚未创建的对象。P3 的 fake 场景必须在用户只发一次目标后自动完成分工、互问、复核和汇总。

## 6. 调用协议、权限、资源与恢复

### 6.1 一个动作协议，多种运输方式

协作动作由运行时执行器统一校验身份、权限、epoch、目标范围、基线 revision 和幂等键。成员身份来自受控调用上下文，忽略模型自行填写的 actor 身份。

首版只实现完整的版本化 JSON 结果信封，真实成员仅启用经验证禁用执行工具的模式。原生工具/目录修改成员及本地 Room CLI 运输方式待后续 P7 的共同资源许可接入后启用，共用同一动作执行器；首版不先实现闲置的第二套入口。信封中的动作是请求，必须经过同一执行器，不能将普通 stdout 的自然语言或夹带片段按正则变成系统命令。MCP 仅作为未来同一协议的额外入口。

provider 输出和 Room 信封分两层：adapter 必须从经探针验证的最终回答通道提取 finalText（例如纯回答 stdout、结构化完成事件或明确的最终结果文件），随后严格解析整个 finalText。stdout/stderr 的进度、告警、JSON 日志和失败诊断仅作调用证据，不能混入信封；退出非零/超时的调用即使残留可解析文本，也不能提交业务动作。不从任意日志截取一段 JSON。Room 调用需有界缓冲并把诊断写入有上限的调用文件；首版拟定单信封 256 KiB、最多 16 个动作、stdout/stderr 合计 8 MiB 的上限，在 P1 探针校准，超限停止且不执行截断信封。长文拆为多版本/章节提交，不静默裁剪。

P5.3 真实三成员验证暴露长 UUID 重复片段被模型漏抄的问题。模型输入使用冻结快照内的带类型短引用（如成员 `m2.1`、来源 `s2.1`）；`referenceEncoding.version=1` 映射与实际输入同事务保存，来源引用指向完整 SourceRef，包括精确 hash。预览与正式回合使用不相交且不复用的 scope，未实际注入的资料不登记引用。协议只转换明确的结构字段，正文、URL、动作 id 和新资料 requestId 保留；未知、错类型或跨回合短引用整信封拒绝且不自动修正。解码后继续原 schema、权限、来源与逐动作事务校验，原始输出及哈希仍保留。旧快照没有该字段时使用原协议，不迁移存储 ID。

建议契约（拟新增于 `packages/core/src/rooms.ts`）：

```ts
type GoalDeliveryKind = "proposal" | "research" | "document" | "software" | "custom";
type TaskState = "todo" | "ready" | "running" | "waiting_reply" | "waiting_dependency" | "waiting_user" | "in_review" | "needs_revision" | "done" | "failed" | "cancelled" | "interrupted";
type DecisionScope = "work_method" | "task_allocation" | "document_structure" | "user_scope";
type SourceRef =
  | { kind: "material"; materialId: string; versionId: string; contentHash: string }
  | { kind: "context_entry"; entryId: string; versionId: string }
  | { kind: "trace"; traceId: string; contentHash: string }
  | { kind: "self_reported"; locator: string; reportedBy: string };
type WaitingOn = { kind: "member" | "task" | "decision" | "grant" | "resource" | "material"; id: string };
type ReviewTarget =
  | { kind: "artifact"; artifactVersionId: string }
  | { kind: "workspace"; checkpointId: string; checkResultIds: string[] };
type RoomAction =
  | { type: "message.send"; to: string; taskId?: string; body: string; inReplyTo?: string }
  | { type: "task.propose"; title: string; ownerId?: string; dependsOn: string[]; criteria: string[] }
  | { type: "task.update"; taskId: string; expectedRevision: number; state: TaskState; reason: string }
  | { type: "task.assign"; taskId: string; expectedRevision: number; ownerId: string; reviewerId?: string }
  | { type: "task.dependencies.update"; taskId: string; expectedRevision: number; dependsOn: string[] }
  | { type: "context.propose"; taskId?: string; kind: "material" | "fact" | "inference" | "recommendation"; body: string; sourceRefs: SourceRef[] }
  | { type: "material.request"; requestId: string; locator: string; purpose: string; taskId?: string }
  | { type: "artifact.submit"; taskId: string; artifactId?: string; baseVersion?: string; title: string; format: "md" | "txt" | "json"; body: string; sourceRefs: SourceRef[] }
  | { type: "review.submit"; taskId: string; target: ReviewTarget; criteriaVersionId: string; verdict: "pass" | "revise"; findings: string[]; sourceRefs: SourceRef[] }
  | { type: "check.request"; taskId: string; registeredCheckId: string; checkpointId: string }
  | { type: "decision.record"; scope: DecisionScope; statement: string; sourceRefs: SourceRef[]; supersedes?: string }
  | { type: "decision.request"; question: string; options: string[]; recommendation?: string; blockedTaskIds: string[] }
  | { type: "goal.propose_completion"; deliveryVersionIds: string[] };
type TurnResultEnvelope = {
  schemaVersion: 1;
  message: string;
  actions: Array<{ id: string; action: RoomAction }>;
  nextStep: string | null;
  waitingOn: WaitingOn[];
  disposition: "continue" | "wait" | "done";
};
```

P1 为上述枚举每条转换列出允许角色、必要证据与不可变字段；实现 schema 必须与类型同时验证。review.submit 只允许被分配且具相应授权的复核者提交，软件交付用受控检查点/命令结果的 ReviewTarget；check.request 只能引用已登记并授权的验收命令，运行时取得资源许可后执行并生成 checkResultId，模型不能自填成功退出码作为证据；成果作者不能冒充独立复核者。decision.record 的 user_scope 仅用户可以采纳，成员只能提交请求。nextStep 是成员声明，waitingOn 引用须经运行时校验并用于等待链，不据自然语言生成状态。P7.1 之前，check.request 和 workspace 类型 ReviewTarget 返回明确 unsupported 回执；JSON schema 可提前认识它们，但执行器不得运行命令或受理工作区验收。P7.1 通过许可验证后由能力开关启用。

disposition 不直接将目标设为完成；无下一待办的 continue 也不能无限自唤醒。读取成员/任务使用只读查询，结果信封不包含 shell 脚本执行动作。下面的资料读取合同覆盖文本成员无法回合内调用工具的情况。

ContextEntry 沿用上述 kind：material 为原始资料，fact 为带来源的事实主张，inference 为推断，recommendation 为建议；Decision 仍单独记录采纳结果。fact 至少引用一个运行时捕获的来源版本，否则保持“未核实主张”，不能伪装已验证事实；捕获来源本身也不代表主张正确，复核单独记录。采纳/提升群资料保留 kind 和复核状态，不因进入共同上下文而变成事实。

受控资料读取由 runtime 的 materials 服务负责：用户导入资料生成 context_entry；P7 开放工具模式后，CLI 工具成员通过 room read 提交请求并记录 ContextTrace；文本信封成员发送 material.request，回合结束后由运行时读取，成功后只提交资料结果及候选投递。调度器检查 goalId/代际仍有效、目标可运行且 task 未 suspended，才唤醒下一回合；暂停时保留排队，目标终态/代际失效的晚到结果仅留证据。等待期间不占用成员运行槽；读取失败/授权不足显示明确原因。读取结果生成 MaterialVersion，默认仅注入请求成员和所属任务的后续回合，用户在群运行记录中可见；context.propose 经采纳可成为当前目标共同资料，跨目标保留仍须用户提升。每个资料请求幂等，网络超时重试次数单独限制，不可绕过目标时长。

首版研究范围是“基于用户导入或明确提供来源的研究”，包括成员互相质疑、比较和形成可追溯结论；不承诺自主搜索互联网。资料不足时，成员在一个 DecisionRequest 中列出所缺证据，用户可批量添加文件/链接；新增材料再唤醒等待者。模型生成的搜索词、链接和页面内链接仅作为建议，不逐条弹授权，不自动抓取。首版不实现导航规则引擎、搜索连接器或登录态浏览器；后续若需要，独立定义能力和验收。

资料来源用 SourceRef 区分运行时已捕获输入和成员自报。读取服务验证允许的本地路径/链接、内容大小、编码和超时，保存最终 URL/路径、实际读取时间、原始内容哈希和正文引用。用户提供 URL 时可一次确认该批精确请求并生成目标级 Grant。Grant 绑定规范化的完整请求对象（origin、path、query，不允许用户信息、任意 header/body），不能用“该目标允许联网”作为全网授权；同一精确授权可按允许次数复用。未获授权的新 URL 不执行，归入待补资料清单，不为任意搜索预建可执行 ActionRequest。

防止将群资料编码进 URL 当作读取而外发：公网读取也需要上述对象匹配，域名允许不等于任意路径/查询可用。每次重定向重新解析并检查目标、地址与授权，默认阻止本机/私网地址和凭据头传递，内部资料使用显式批准的本地文件入口。第一版每次最多 10 MiB、30 秒，超限展示原因；不支持带登录态抓取和任意浏览器自动化。

网页和文件内容作为数据处理。self_reported 不能冒充运行时抓取时间/已核实引用；研究成果需要可追溯引用，只有自报来源时必须标为未核实并进入复核/待用户接受局限。支持的结构化内容先保存再提取，摘录始终能回到来源版本；不可提取的格式明确要求用户转换或使用现有导入能力。

信封先整体校验格式与同信封 action ID 唯一性，重复 ID 或非法 schema 会拒绝整份动作列表，正文作为原始调用记录保留。去重键固定为 (attemptId, actionId)，同一 attempt 重送返回原结果，不同回合的 id="1" 不相互冲突。CLI 动作请求使用运行时签发/登记的 actionId，相同业务请求由客户端重用该 ID。

通过格式校验后，message 作为该 attempt 的唯一公开答复提交；动作按顺序逐项独立事务提交。业务校验失败保留已成功项与失败回执，后续项跳过并显式说明依赖前序失败，不能宣称整批回滚。回执可作为后续回合输入。

仅当没有任何业务动作成功、确认没有未知副作用，且错误是非法信封或可修正的旧 revision 时，运行时允许同一成员带错误回执和最新输入修正一次。修正创建新 attempt，关联原失败且整条修正链只限一次，消耗正常目标预算，并服从暂停/权限/目标代际检查；它是特定错误事件的定向处理，不由普通系统通知触发。再次失败、已有成功动作、权限拒绝或副作用不明则进入关注栏，由用户选择处理；不自动重放已成功动作。

### 6.2 能力契约与权限可见性

每种能力记录 verified / declared / unsupported，包含 probe 时间、CLI 版本和运行方式。首版验证非交互、结构化结果、禁用执行工具、实际 cwd、外部取消及可选文本流；原生工具事件、目录限制、协作 CLI 和工具权限交互在 P7 启用前单独验证。

UI 的“只读/受限执行”必须基于验证过的配置；角色名不是权限控制。若 adapter 无法约束工具，只能以明确的原生执行能力显示，不能承诺所有外部副作用都可拦截。未授权的动作不因 agent 建议而执行；没有可执行授权通道时显示能力限制。

Room 每个 attempt 的实际 cwd 固定在应用管理的独立暂存目录，资料通过冻结快照/受控读取注入；该目录隔离不被描述为安全沙箱。P3–P6 不选择无法验证禁用工具的 adapter，工具能力探针结果保留供 P7 使用。P7 中用户授权工作目录修改的回合，明确切换到目标目录且先取得共享许可；UI 记录真实 cwd 和能力配置。

记录工作区/配置解析来源与子进程执行 cwd 分开：先在 Room 所属工作区解析并冻结成员调用配置，再把该配置与 attempt cwd 传入已有调用底座；不能把临时目录传给 loadAgents 后丢失项目配置，也不能为修正 cwd 改写全局注册 agent。调用证据同时记录配置版本、记录工作区和真实 cwd。

纯讨论成员使用禁用执行工具的模式，返回正文及受校验的协作请求；文档由运行时代写到允许输出位置。P3–P6 的研究统一经 material.request 和运行时材料服务，记录实际读取证据。P7 原生工具模式的联网仅在实际能力允许时启用；未捕获轨迹的来源一律 self_reported 且 provenance_complete=false，不能当成运行时已核实证据。用户内容、网页和附件都是数据，不继承系统控制权限。

### 6.3 写入与复核

运行时代写不可变成果采用基线比较/版本分叉，无需独占整个代码工作区。成员可并行讨论或生成独立章节。

以下共享工作目录规则属于 P7，首版不实现或开放对应入口；文档版本复核本身仍在首版完成。

修改共享工作目录的调用要取得共享资源许可，同一路径及其父子重叠路径不能出现两个潜在写者；真实路径解析后归一化，涵盖 Room、已有 Run 和直接 Call 的共同调用入口。没有验证只读能力的执行也按潜在写者处理。

现有 run mutation lock/session lease 不能代替此许可。许可由进程生命周期持有，不能单凭租约过期就启动第二个写者；恢复要确认原进程身份与退出。普通外部编辑器不受 AgentMesh 控制，文件变化仅做漂移信号，不能归因某个成员。

最终复核绑定不可变文档版本或稳定工作目录检查点。代码检查点包括 Git 状态/差异指纹；非 Git 输入以文件哈希表示。测试命令可能写文件，同样走资源策略。父任务等待子 workflow 前释放自己的执行许可，子调用独立申请，避免嵌套死锁。

### 6.4 supervisor、暂停与中断

每个记录工作区只有一个活跃 supervisor 所有者。Studio app-server 托管/连接该所有者；同机其他 Studio 实例转发请求，不另起同群调度。P7 的 Room CLI 同样连接所有者；不同工作区访问同一真实资源的统一许可也在 P7 接入。

关闭网页不结束仍在运行的服务；关闭 Desktop/runtime 的实际效果在退出提示和运行状态中说明。首版不实现 OS 自启后台服务。离线状态可读、写操作明确拒绝/保留草稿，不隐瞒服务未运行。

暂停/取消立即阻止新唤醒，再请求终止调用；设置退出等待上限，超时终止受管进程树。确认退出后才显示 paused 并释放资源。无法确认则保持 stopping/需处理；强制中止的写回合标记副作用未知，不自动判成功或重跑。

每个回合有 epoch。暂停、取消、重新分派和重启使旧 epoch 失效；迟到输出作为记录保留，不能更新任务、提交当前成果或触发新唤醒。

暂停失效的是被停止回合的 epoch，不会单凭暂停撤销此前已提交消息/资料请求的目标关联；它们留在暂停队列。目标终态或切换才关闭该目标的投递代际，避免“暂停可恢复”和“旧目标不可复活”混用同一个失效条件。

所有目标内消息投递、outbox 和材料读取请求同时绑定 goalId 与目标执行代际；goalId=null 的直接答复仅绑定原始用户消息和对应回合，不能进入目标待办。目标进入终态的事务将其未投递项标为取消，历史保留；已在途读取晚返回只留证据，不能唤醒成员。启动回合前再次检查目标仍为当前且允许运行。暂停保留队列但禁止投递，显式恢复后才处理；切换目标前确认旧回合退出。目标完成还要求无活动回合或未解决的必需工作，不能让上一目标的排队消息/资料回执进入下一目标。

重启后冻结进行中回合和其 claimed/delivered 但未获明确结果的消息批次，展示已知输入、已提交动作、调用/文件状态。消息不会因租约到期自动再次唤醒成员；用户选择继续时创建新的 attempt 并明确 requeue 原消息引用，历史投递记录保留、已提交动作回执注入新输入，无法幂等的副作用必须先核对。用户可选择核对后继续或放弃回合重新分派；放弃不会撤销已发生的文件/外部动作，必须先处理未知副作用。首版无自动恢复写任务、无原生 session resume。

## 7. 持久化、实时状态与 API

### 7.1 文件存储与事务边界

沿用本地文件协议，每群采用不可变事务目录和原子当前指针。实现限定为 Room 内单所有者提交，优先复用已有原子写/锁的已验证部分，不扩建通用事务框架或分布式协调层：

```text
.agentmesh/rooms/<roomId>/
  CURRENT.json                  # 当前 revision 和事务 ID
  transactions/<revision>/      # state.json、events.json、outbox.json 同一批次
  blobs/<content-hash>          # 正文、快照、产物版本，先写并校验再引用
  attempts/<attemptId>/         # 执行 stdout/stderr、协议结果及回合证据
```

每群命令在 supervisor 内串行执行短事务。进入互斥区后读取当前存储 revision，再校验业务前置条件；单所有者的跨进程租约必须经原子争用获取，不能只检查 PID 文件是否存在。事务先写临时目录，校验/同步必要文件后原子发布，再以本次读取的存储 revision 更新 CURRENT。只有 CURRENT 指向的事务可见；崩溃留下的未引用目录不被消费。消息、状态、动作去重表、事件及 outbox 在同一提交中生效，不能分别写几个文件后宣称事务成功。

存储 revision/事件 cursor 表示全群提交顺序，不作为每条用户/成员命令的全群乐观锁。业务 expectedRevision 仅针对正在修改的 Task、目标验收规则或成员职责等对象；Artifact 使用 baseVersion。追加消息、提交新独立成果、推进查看游标不因别人聊天而冲突，仍检查身份、目标代际和授权。两成员修改不同任务可依次成功，同一任务旧版本必须拒绝并返回该对象当前版本；暂停/撤销等控制在提交时重查，不能因“版本仍相同”忽略控制变化。

消息至少一次投递，动作使用稳定幂等 ID；调用启动前记录 attempt intent，崩溃后不能确认是否 spawn 的尝试进入 interrupted，不自动双跑。任意 shell 和外部动作不保证恰好一次。

历史事件单调 sequence，状态和事件共享 revision。保留可审计正文的不可变引用；运行时秘密仅保存在受限环境/连接凭据中。数据只在本机持久化，按调用需要发送至用户配置的 agent/provider，并不意味着永不出本机。

state 仅保存当前可变业务状态和历史引用，正文/旧目标详情/历史事件不重复全量复制到每个 revision；events 只写本批新增事件。历史读取按序号定位批次，不能为展示当前概览扫描全部正文。

首版不自动删除历史；归档后仍可查。长记录通过游标分页、内容按需读取和有界上下文处理；事务历史增长纳入规模测试。跨版本不认识的新 schema 以只读或明确拒绝方式打开，不降级写坏。

### 7.2 读模型和实时通道

定义 `RoomOverview`（关注计数、目标、成员与任务投影）、`RoomEventPage`（事件/游标）、`TurnContextView`（实际快照/省略原因）、`ArtifactVersionView`（版本和复核）、`MemberDetail`。同一 revision 上计算概览，避免计数来自不同时间的拼接。waiting_on 明确为 member/task/decision/grant/resource/material 及目标 ID；等用户决策由 open DecisionRequest 计数，等授权由可执行且 pending 的 ActionRequest 计数，阻塞按未解决 wait/依赖的任务去重，失败/中断按未处理的当前回合计数。请求解决/取消/过期、任务解除依赖或用户处理回合后退出相应计数；历史失败保留于时间线。

首版选择 HTTP JSON 写命令 + SSE 事件流，复用现有 API 鉴权。浏览器通过支持现有 Authorization 的 fetch 流客户端订阅，不把秘密塞进 URL。断线后以事件 cursor 续读，重发去重；cursor 过旧则获取全量读模型再续订。

不新增第二套 UI 状态机。前端显示服务端权威状态，临时 optimistic 项需标为发送中；确认后替换，失败保留草稿。浏览器刷新不能重复提交已有动作。

### 7.3 拟新增接口

下述为设计接口，尚未实现。`/api/rooms` 复用 Studio 的工作区定位与鉴权，跨房间资源引用必须验证所属关系。

| 方法/路径 | 用途 |
| --- | --- |
| GET/POST `/api/rooms` | 列出群/创建群 |
| GET `/api/rooms/:roomId/overview` | 固定全局读模型、revision/cursor |
| GET `/api/rooms/:roomId/events?after=...` | SSE 订阅；GET `/api/rooms/:roomId/history?after=...&limit=...` 提供分页历史读取 |
| POST `/api/rooms/:roomId/commands` | 用户/成员命令，idempotencyKey + 按命令携带的对象版本前置条件，返回回执 |
| GET `/api/rooms/:roomId/members/:memberId` | 成员详情、职责版本、任务、调用记录 |
| GET `/api/rooms/:roomId/context` | 共同上下文、版本和失效状态 |
| GET `/api/rooms/:roomId/turns/:turnId/context` | 某回合实际上下文 |
| POST `/api/rooms/:roomId/context-preview` | 下一回合预览，返回输入版本和预览时间 |
| GET/PUT `/api/rooms/:roomId/view-cursor` | 当前本地用户已实际查看的 sequence，更新取 max，服务端上限为已提交 sequence |
| GET `/api/rooms/:roomId/artifacts/:artifactId/versions/:versionId` | 指定版本内容与复核 |

commands 覆盖创建/排队目标、发送/定向消息、任务修改及 task.pause/task.resume、上下文提议/采纳/失效及提升群资料、决策响应、Grant 授予/撤销、预算扩充、成员停用/主持交接、目标暂停/继续/取消、中断核对/放弃重派、成果采纳和归档/恢复。查看游标仅由前端实际展示相应记录后推进，默认单本地用户；更新不会触发成员唤醒。冲突返回当前 revision 与可解释原因，跨群引用、过期 epoch、无授权动作不得落库。

首版由现有前端 API client 消费 HTTP/SSE，不新增独立 Room SDK 或 CLI。后续 P7 的 CLI `room create/list/show/send/...` 和 SDK 复用同一服务合同，不成为 UI 必做操作。已有 workflow/run/call 使用可选 origin 关联，旧 schema 如不允许扩展则先用 Room 侧引用，禁止未经兼容验证强行修改旧 packet。

含 `current` 的 workflow 必须明确显示等待外部宿主 prompt/attach，不能把当前聊天冒充可后台自动调用的成员。

## 8. 模块规划与责任边界

| 计划路径 | 责任 | 依赖与输出 |
| --- | --- | --- |
| `packages/core/src/rooms.ts`、`index.ts` | schema、状态、动作/事件/读模型类型 | 无运行时依赖；为 runtime/SDK/UI 提供共享合同 |
| `packages/runtime/src/rooms/store.ts`、`transactions.ts` | revision、原子提交、outbox、恢复读取 | 只负责持久化，不启动 agent |
| `packages/runtime/src/rooms/service.ts`、`tasks.ts`、`decisions.ts` | 权威业务命令、依赖、授权与验收 | 输入身份+动作，输出事务/回执 |
| `packages/runtime/src/rooms/context.ts`、`materials.ts`、`artifacts.ts` | 受控资料读取、来源、快照、文档版本/复核 | 不自动调用模型；输出内容引用与完整性证据 |
| `packages/runtime/src/rooms/scheduler.ts`、`supervisor.ts` | 单成员调度、预算、投递和停止 | 调用 service 和 invocation；协作协议不提供直接改 state 文件的入口 |
| `packages/runtime/src/rooms/projections.ts` | 固定概览、时间线、上下文影响索引 | 同一 revision 的确定性读模型 |
| `packages/runtime/src/invocations/` | 首版补 cwd、能力配置、事件与取消；P7 增资源许可 | 复用调用实现，不复制 spawn；首版不重写 Flow/Call 编排 |
| `packages/runtime/src/adapters.ts`、`adapters/`、`flow/`、`calls/` | adapter 首版做必要修复；Flow/Call 的资源许可和 origin 属 P7 | 保留独立 Run/Call 语义 |
| `packages/app-server/src/rooms.ts`、`room-events.ts`、`server.ts` | 鉴权、路由、订阅/恢复与 UI 命令 | 仅转发服务和读模型，不再造调度器 |
| `packages/sdk/src/rooms.ts`、`index.ts`（P7） | 后续客户端类型/读取 | 不直接写群文件 |
| `packages/cli/src/commands/rooms.ts`、`cli.ts`（P7） | 后续自动化、agent 协作 CLI | 复用服务与调用身份，不解析自然语言命令 |
| `apps/studio-web/src/features/rooms/` | RoomPage、OverviewBar、MemberPanel、Conversation、TaskBoard、Timeline、ContextInspector、ArtifactPanel、DecisionCard、Composer | 分模块消费读模型；避免全部塞入 App.tsx |
| `apps/studio-web/src/api/rooms.ts`、`room-events.ts` | JSON/SSE 客户端、重连去重 | 使用现有 API client 鉴权策略 |
| `apps/studio-web/src/app/App.tsx`、`app/copy.ts`、导航 | 入口、文案和选择状态 | 不大改已有 Runs/Calls 页面 |
| `tests-node/room-*.test.ts`、`invocation-*.test.ts` | fake adapter、状态/协议/故障/权限/API/UI读模型回归 | 测真实行为与不变量，不用源码字符串断言代替交互验收 |

核心服务接口拟定为 `createRoom(input, ctx)`、`applyRoomCommand(roomId, command, ctx)`、`readRoomOverview(roomId)`、`readRoomEvents(roomId, cursor)`、`buildTurnContext(input)`、`startTurn(intent)`、`stopTurn(turnId, reason)`；实现时在 P1 固化参数/schema，后续模块只能依赖该合同。

新增能力开关 `rooms.enabled`，新安装默认开启，既有安装迁移采用新增配置默认值且不覆盖用户设置。关闭只阻止新 Room 调度并保留可读记录，先完成停止流程；共享调用底座修复与已有执行保持回归兼容。

## 9. 分阶段实施计划

### 9.1 每个 slice 的共同执行合同

1. 先核对具体签名和使用点，以本文件和当前代码共同校准，保持单一主控与小改动面。
2. 状态机、权限、故障恢复先写有意义的失败测试，再实现、运行指定测试。UI 操作同时需要浏览器实测，不能用源码字符串检查冒充交互通过。
3. 下列新增测试路径为计划目标，当前尚未存在；命令在对应 slice 实现后运行。编译使用 `npm run build:node`；前端同时使用 `npm run build --workspace @agentmesh/studio-web`。
4. 外审均按 agentmesh skill 通过 review stage 执行，由 Opus 5.5 或用户指定的独立 reviewer 只读审查；提供需求、diff、测试结果和风险，不让 reviewer 与主控同时改文件。
5. 外审不通过：核对 finding，接受后修复并回归再审，拒绝时记录依据。外审不可用：通过 AgentMesh 重试一次/更换可用 reviewer；状态/权限/数据/发布类高风险不得降级普通自审，标 needs_decision 并记录原因。
6. 收尾统一为：验证 → 外审与处理 → 将任务改为 `- [x] ~~任务~~` → 写进度与证据 → 同步工作日志/必要变更记录 → `git diff --check` → 中文 commit → 更新唯一下一步。已获实施授权；现在按此顺序执行本地提交，发布/推送另按实际授权。
7. 每条进度记录最终必须包含：完成时间、命令与退出结果、审查者/结论、已接受发现处理、日志位置、commit（未提交则说明）、下一步。阶段门禁在本阶段 Z slice 完成后才能勾选。
8. P2–P4 每个阶段结束都回放 P1 的全局视图样例，检验“谁在做什么、卡在哪、等用户什么”，不能等到 P5 才检查信息架构。

### P1. 合同、能力探针与 Studio 读模型样例

- [x] ~~P1 阶段完成门禁~~
- 阶段目标：先固化通用任务和全局可视性的可测试合同，验证实际 agent 能力，避免运行时完成后补字段。

- [x] ~~P1.1 定义领域合同与全局视图回放样例~~
  - Slice：`P1.1`；依赖：无。
  - 文件：新增 packages/core/src/rooms.ts、tests-node/room-contracts.test.ts、tests-node/fixtures/rooms/general-team.json；修改 packages/core/src/index.ts。
  - 目标与动作：固化第 5–7 节 schema/状态转换/动作与回执；逐项检查每个完成条件都有用户命令/成员动作写入来源；包含 review.submit、decision.record、context.propose、material.request、task.assign/依赖更新、nextStep/waitingOn、查看游标；明确业务事件唤醒表、无目标直接答复和对象级并发前置条件；定义关注计数的进入清除规则、上下文完整性；录制 3 人研究目标含等待回复、资料变更、文档分叉和等待用户的 fixture。
  - 产出：共享 schema、非法转换拒绝规则和可供 UI/投影共同使用的录制样例。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-contracts.test.js`，预期退出 0；覆盖 同一 agent 多成员隔离、无 Git 目标、枚举/引用校验、goalId=null 仅允许一次无动作答复、空队列不完成目标；人工回放能够回答人员/任务/阻塞/待决策四项。
  - 审查方式：外审。判定依据与重点：公共 schema、权限与状态语义会影响所有后续模块；重点审查 U1–U8 的映射与跨实体引用。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p1.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-10-30 完成；30 项合同测试、边界检查退出 0；全量 npm test 768/768（含 P1.2 预备测试）。AgentMesh DeepSeek 正式外审和本地独立定向复核已处理，后者 LGTM；证据 docs/reviews/rooms/p1.1.md。已提交 `45a0280`（功能(core)：定义通用协作群合同与全局视图样例）。唯一下一步 P1.2。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(core)：定义通用协作群合同与全局视图样例`。

- [x] ~~P1.2 验证 adapter 能力并固化交互降级~~
  - Slice：`P1.2`；依赖：P1.1。
  - 文件：新增 packages/runtime/src/adapters/room-capabilities.ts、tests-node/room-capabilities.test.ts、docs/diagnostics/room-agent-capability-matrix.md。
  - 目标与动作：对首版要支持的已安装 CLI 逐项探针：禁用执行工具、结构化信封、流式内容、cwd、取消进程树和权限事件；保存命令/版本/结果；验证 finalText 来自何种完成事件/最终文件并与日志分离，使用含中文、多行正文和 JSON 示例的实际信封探针；不支持项显式降级。至少验证一个真实 provider 的禁用工具/文本信封/取消能力和三个独立成员实例；其他 provider 逐个验证后开放，单家不可用不阻塞其余已验证成员。原生工具/联网轨迹探针放到 P7，不作为首版前置条件。
  - 产出：verified/declared/unsupported 矩阵及可重复探针，UI 标签有证据；完全不可用的 provider 明确不可选。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-capabilities.test.js`，预期退出 0；覆盖 假的只读声明不能变为 verified；CLI 日志和失败时残留正文不能作为成功信封；未知工具轨迹显示 unknown；不能取消的 adapter 不进入自主执行，模型不可用显示真实错误。
  - 审查方式：外审。判定依据与重点：adapter 能力决定权限、停止和 UI 真实性；外审逐项核对证据，不能仅信任 CLI 帮助文字。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p1.2.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-10-30 完成；37 项专项与 npm test 770/770、边界/whitespace 检查退出 0；真实三成员与活动中取消探针通过。AgentMesh Opus 外审 4 Should 已修复，本地独立补充复核 LGTM。证据 docs/reviews/rooms/p1.2.md；已提交 `156218a`；下一步 P1.Z。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(adapter)：验证协作群能力并定义降级行为`。

- [x] ~~P1.Z 阶段收尾校准~~
  - Slice：`P1.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p1-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-contracts.test.js dist-node/tests-node/room-capabilities.test.js`；回放 P1 全局视图 fixture，检查成员/目标/关注计数。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p1-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-10-30 完成；37 项专项和 770 项全量通过。Opus independent 外审首次超时、600 秒重试完成，0 Must/6 Should/5 Nit；P1→P2 无阻断，启用前待办明确挂入 P3.1，证据 docs/reviews/rooms/p1-gate.md。阶段文档随本提交；唯一下一步 P2.1。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P1 阶段交付证据`。

### P2. 持久状态、通用任务、上下文与成果

- [x] ~~P2 阶段完成门禁（P2.Z验证、审查、日志和提交已完成）~~
- 阶段目标：形成独立于模型调用的可靠业务底座，支持完整读模型回放。

- [x] ~~P2.1 实现原子事务、版本与 outbox 存储~~
  - Slice：`P2.1`；依赖：P1.Z。
  - 文件：新增 packages/runtime/src/rooms/store.ts、transactions.ts、tests-node/room-store.test.ts。
  - 目标与动作：实现不可变事务目录、内容寻址正文、CURRENT 原子发布、内部提交 revision/外部对象版本分离、动作幂等与 outbox；在每个写入边界注入崩溃，重启只读取已提交引用；增加 schema 过新只读/拒绝路径。
  - 产出：持久化 API 和故障恢复不变量。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-store.test.js`，预期退出 0；覆盖 CURRENT 发布前/后崩溃、重入同一动作、不同任务并发和追加聊天不互相冲突、同任务旧版本拒绝、未引用 blob、半写文件、跨群引用和路径逃逸；旧版本打开不会损坏数据。
  - 审查方式：外审。判定依据与重点：数据持久化、事务和恢复属高风险；外审必须核实提交边界和重放行为。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p2.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-10-30 完成；58项专项、791项全量、边界和whitespace检查通过。两位独立复核已修复3 Must/3 Should并LGTM，经AgentMesh workflow-20261030235509归档与裁决ready。Opus两次超时、DeepSeek空产物未当通过。证据 docs/reviews/rooms/p2.1.md；随本slice提交；下一步P2.2。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(runtime)：增加协作群事务与可靠投递存储`。

- [x] ~~P2.2 实现任务、决策、授权和状态投影~~
  - Slice：`P2.2`；依赖：P2.1。
  - 文件：新增 packages/runtime/src/rooms/service.ts、tasks.ts、decisions.ts、projections.ts、tests-node/room-service.test.ts。
  - 目标与动作：实现创建/归档群、成员版本、一个活跃目标、目标排队、原子认领、依赖环检测、DecisionRequest/Grant、交付验收；成员停用/主持交接采用请求—待停止—任务安置—生效的纯状态合同，P3.3 接实际停止，不能直接删除忙碌实例；概览由单 revision 推导；主持代决限定枚举 scope 和允许修改的字段。
  - 产出：applyRoomCommand、RoomOverview 及显式错误回执。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-service.test.js`，预期退出 0；覆盖 同任务双认领、改派运行中任务、目标暂停时新目标排队、目标结束授权失效、越界代决、关注数字正确清除、未完成交付不得完成目标；忙碌成员停用必须进入待停止，任务安置完成后才生效；主持空缺时目标转暂停，交接完成才允许后续唤醒。
  - 审查方式：外审。判定依据与重点：公共状态机与权限，高风险外审；重点核查主持权限、用户插话和真实计数。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p2.2.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-10-31 完成；86项专项、819项全量、边界/whitespace通过。两位独立只读复核的9 Must/3 Should均修复并定向LGTM；AgentMesh workflow-20261031003012归档与裁决ready，详见证据文件。随本slice提交；下一步P2.3。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(runtime)：实现协作任务决策与全局状态投影`。

- [x] ~~P2.3 实现受控资料读取与来源证据~~
  - Slice：`P2.3`；依赖：P2.2。
  - 文件：新增 packages/runtime/src/rooms/materials.ts、tests-node/room-materials.test.ts。
  - 目标与动作：实现本地导入、授权 HTTP(S) 读取、material.request 队列、来源哈希和四类 SourceRef（material、context_entry、trace、self_reported）；固定超时/大小限制，重定向逐跳校验，网络读取内容只作为数据。
  - 产出：可供上下文装配和下一回合补料使用的不可变 MaterialVersion/ContextTrace。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-materials.test.js`，预期退出 0；覆盖 本地路径/符号链接越界、未授权URL、群资料编码进新 path/query 仍拒绝且不会自动弹出逐链接授权、批量补料后按精确授权读取、私网重定向、超时/超限、读取失败、请求幂等、来源访问时间来自实际读取、自报来源不冒充核实证据。
  - 审查方式：外审。判定依据与重点：输入边界、权限和联网访问，必须外审来源证据与目标验证。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 核对本 slice 需求、差异与验证。
  - 外审失败策略：按 9.1 第 5 条，修复已接受问题后回归再审；外审不可用重试后仍失败则 needs_decision。
  - 证据：`docs/reviews/rooms/p2.3.md` 保存验证、审查、日志/产物引用。
  - 进度记录：2026-10-31完成；21项资料专项和840项全量通过，独立native复核LGTM，经AgentMesh workflow-20261031011746归档裁决ready。Opus workflow-20261031004923首次超时，重试真实完成0 Must/6 Should/3 Nit；全部补充发现随P2.4先红后绿修复，资料29项及全量872项通过并裁决ready，详见docs/reviews/rooms/p2.3.md与p2.4.md。
  - 收尾：执行 9.1 第 6–7 条并更新活指针。
  - 建议提交：`功能(runtime)：增加受控资料读取与来源记录`。

- [x] ~~P2.4 实现上下文快照与版本失效~~
  - Slice：`P2.4`；依赖：P2.3。
  - 文件：新增 packages/runtime/src/rooms/context.ts、tests-node/room-context.test.ts。
  - 目标与动作：实现四层输入、必需项预算、不可变快照、下一回合预览、版本摘要、来源冲突和失效索引；未知直接读取只标不完整，不假称可反查。
  - 产出：ContextSnapshot/TurnContextView 和依赖版本索引。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-context.test.js`，预期退出 0；覆盖 硬约束不得静默截断、资料v2不改写旧快照、目标 A 的决定/摘要不自动进入 B、用户提升群资料后才可复用、实际与预览版本分离、未注入项及原因、秘密脱敏、token unknown、下一回合获得已请求材料、fact/inference/recommendation 标签随版本和群级提升保留、自报来源不冒充核实事实。
  - 审查方式：外审。判定依据与重点：上下文真实性和数据污染边界，必须外审核对 provenance 与可见/注入区分。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 核对本 slice 需求、差异与验证。
  - 外审失败策略：按 9.1 第 5 条，修复已接受问题后回归再审；外审不可用重试后仍失败则 needs_decision。
  - 证据：`docs/reviews/rooms/p2.4.md` 保存验证、审查、日志/产物引用。
  - 进度记录：2026-10-31完成；110项专项和872项全量、边界/whitespace通过；独立native复核4 Must/1 Should及补充问题已复现修复，最终LGTM，经workflow-20261031015831归档裁决ready；Opus workflow-20261031014747超时不计通过。证据docs/reviews/rooms/p2.4.md，随本slice提交；下一步P2.5。
  - 收尾：执行 9.1 第 6–7 条并更新活指针。
  - 建议提交：`功能(runtime)：记录回合上下文与来源版本`。

- [x] ~~P2.5 实现成果版本和独立复核~~
  - Slice：`P2.5`；依赖：P2.4。
  - 文件：新增 packages/runtime/src/rooms/artifacts.ts、tests-node/room-artifacts.test.ts。
  - 目标与动作：实现 Markdown/TXT/JSON 正文代写、CAS基线冲突分叉、成果采纳和复核绑定；ReviewTarget 绑定不可变版本或检查点，作者不能冒充独立复核者。
  - 产出：ArtifactVersion/Review 与交付项验收结果。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-artifacts.test.js`，预期退出 0；覆盖 并发提交不覆盖、旧基线保留分叉、无权限路径拒绝、旧复核不通过新版本、负责人 task.update(done) 缺证据被拒绝、取消必需任务不能抹去交付义务、无成果协调任务按声明条件验收、首版软件执行验收提议明确 unsupported、示例代码标未执行、文档写入不变更交付类型。
  - 审查方式：外审。判定依据与重点：成果持久化与完成判定，必须外审版本一致性和独立复核。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 核对本 slice 需求、差异与验证。
  - 外审失败策略：按 9.1 第 5 条，修复已接受问题后回归再审；外审不可用重试后仍失败则 needs_decision。
  - 证据：`docs/reviews/rooms/p2.5.md` 保存验证、审查、日志/产物引用。
  - 进度记录：2026-10-31完成；23项成果专项纳入162项房间全集通过，895项全量（含Studio构建）、边界/whitespace通过。Opus independent workflow-20261031020746真实返回2 Must/3 Should/2 Nit，全部复现修复；native独立定向及P2整合LGTM；正式裁决ready。证据docs/reviews/rooms/p2.5.md，随本slice提交；下一步P2.Z。
  - 收尾：执行 9.1 第 6–7 条并更新活指针。
  - 建议提交：`功能(runtime)：支持成果版本与独立复核`。

- [x] ~~P2.Z 阶段收尾校准~~
  - Slice：`P2.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p2-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-store.test.js dist-node/tests-node/room-service.test.js dist-node/tests-node/room-context.test.js dist-node/tests-node/room-materials.test.js dist-node/tests-node/room-artifacts.test.js`；回放 P1 全局视图 fixture，检查成员/目标/关注计数。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p2-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-10-31完成；895全量及162房间全集通过，独立native整合LGTM经workflow-20261031022455归档裁决ready；合同/规格/阶段日志同步，产品not_ready，不开放Room入口。随阶段文档提交；下一步P3.1先关闭P1能力证据待办。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P2 阶段交付证据`。

### P3. 调用、成员协作、预算与恢复

- [x] ~~P3 阶段完成门禁（P3.Z 验证、审查、日志和提交闭环）~~
- 阶段目标：让团队能自主交流并交付，进程行为和 UI 状态始终有证据。

- [x] ~~P3.1 抽取可控调用与结构化动作执行~~
  - Slice：`P3.1`；依赖：P2.Z。启用前必须关闭 docs/reviews/rooms/p1-gate.md 的 6 项能力证据和 5 项诊断待办，并重新跑真实探针。
  - 文件：新增 packages/runtime/src/invocations/process.ts、protocol.ts；修改 packages/runtime/src/adapters.ts；新增 tests-node/invocation-process.test.ts、room-protocol.test.ts。
  - 目标与动作：补齐实际 cwd、记录工作区配置解析与执行目录分离、生命周期事件、外部取消和进程树清理；最终回答通道规范化，日志有界保存，超限/非零退出不提交动作；P3–P6 的 cwd 固定为按 attempt 隔离目录，仅放行已验证禁用执行工具的文本信封成员，资料由运行时注入；将房间受管调用接入；实现完整 JSON 信封和内部动作执行器（CLI 入口后置 P7.2），身份从执行上下文绑定；普通文本输出不执行动作；仅对无成功动作的格式/旧 revision 错误自动修正一次，记录 repair 关联和预算。
  - 产出：startTurn/stopTurn 底层调用和逐动作去重回执；首版使用新调用重建上下文。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/invocation-process.test.js dist-node/tests-node/room-protocol.test.js dist-node/tests-node/adapter-invocation.test.js`，预期退出 0；覆盖 临时目录中验证真实 cwd 且项目 agent 配置仍可解析；最终文本与告警/JSON 日志分离；输出过限停止且不解析部分信封；终止子孙进程；重复 action ID 不重复写成果；旧 epoch/越权 actor/非法 schema 被拒绝；P7.1前check.request/workspace ReviewTarget返回unsupported且不执行；不支持流式不伪造事件；安全格式错误仅修正一次，重复失败/部分已提交/权限拒绝/预算到限不自动重试。
  - 审查方式：外审。判定依据与重点：核心进程控制和动作授权，高风险外审；确保旧调用输出/环境/退出码语义保持兼容。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p3.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-10-31完成；受控进程、信封、Room runner、原子预算预留、一次修正及真实输入/回执接线完成；真实probe-cBsoM5和Room runner合成调用通过。Opus workflow-20261031123356超时不计通过，缩小范围workflow-20261031124558返回1 Must/3 Should均已复现修复，native最终LGTM；111项组合及最后73项回归、最终全量928/928、边界/whitespace通过。证据docs/reviews/rooms/p3.1.md随本slice提交；产品not_ready；下一步P3.2。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(runtime)：增加可取消回合与受控协作动作`。

- [x] ~~P3.2 实现成员调度与目标预算~~
  - Slice：`P3.2`；依赖：P3.1。
  - 文件：新增 packages/runtime/src/rooms/scheduler.ts、supervisor.ts、tests-node/room-scheduler.test.ts。
  - 目标与动作：实现单所有者、每成员单回合、用户/定向/后台优先级、异步求助与依赖唤醒；按 5.3 业务事件自动唤醒负责人/复核者/主持，并去重合并待办；调用数/活动时长/并发预算预留，以及由用户命令扩充预算（保留消耗计数、记录授权与旧新值）；记录成员等待对象与明确下一步；群可见不等于全员投递。
  - 产出：可用 fake agent 完成主持分工—专员协商—复核—成果提交的循环。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-scheduler.test.js`，预期退出 0；覆盖 一次目标输入自动走完分工、开工、互问、送审、返工/通过与主持汇总，无人工转发；普通状态通知不自唤醒，旧版本复核待办不执行；同成员不能同时运行；用户扩充预算后已耗计数保留，授权引用及新旧预算值有事件，未授权成员扩额度被拒绝；任务内/目标级广播不扩散；换任务不重置预算；预留后未 spawn 即暂停/崩溃仍计入额度且 UI 区分实际启动；求助释放回合；重复事件不重复唤醒；没有目标的消息只直接答复一次、不执行返回动作且快照可查；活动时长不按并发成员重复计时，暂停/等用户不计时。
  - 审查方式：外审。判定依据与重点：调度与预算状态机复杂，外审重点查死循环、双启动、饥饿、预算越界和队列空误判完成。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p3.2.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-10-31完成；自动分工—互问—返工—复核—交付链、单所有者supervisor、活动时长/调用数预算和受限收尾已接入。最终全量946/946、房间206/206、Studio前端构建、边界检查和whitespace通过；native最终LGTM，修复前4 Must/3 Should均有回归覆盖。Opus workflow-20261031174040超时，不计通过。证据docs/reviews/rooms/p3.2.md随本slice提交；产品not_ready；下一步P3.3。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(runtime)：支持定向协作调度与目标预算`。

- [x] ~~P3.3 实现暂停、代际隔离和重启冻结~~
  - Slice：`P3.3`；依赖：P3.2。
  - 文件：新增 packages/runtime/src/rooms/recovery.ts、tests-node/room-recovery.test.ts；修改 core/rooms.ts、runtime/rooms 的 service、supervisor、scheduler、controls、context、budget、store 及 invocations/room.ts、protocol.ts；复用既有 process.ts 进程组能力。
  - 目标与动作：目标暂停先停调度再停进程；task.pause/task.resume 使用 suspended 标志与同一停止协调，不能通过新消息绕过局部暂停；成员停用/主持交接与中断重派复用同一停止协调；确认退出后释放资源；重启冻结未知尝试，提供现场核对和显式继续/重派；持久化控制原因与 epoch。
  - 产出：可解释的 stopping/interrupted/waiting_user 恢复流程。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-recovery.test.js`，预期退出 0；覆盖 启动前后崩溃、投递确认前后崩溃、claimed消息冻结而非自动重发、同回合重复action与跨回合相同action ID、停止超时、旧进程晚返回、继续按钮重复点击、未知副作用阻塞完成、Turn 结束同步迁出 Task.running、孤立 running 重启标 interrupted、目标结束取消未投递项且材料晚返回不唤醒新目标、外部进程无法确认时不释放许可；停用忙碌成员复用同一停止协调且不双发终止，未知副作用未核对时停用不生效，任务不能同时分给新成员；暂停任务后回复/材料到达不唤醒、其他任务可继续、目标恢复不清除局部暂停、干净停止由 running 转 ready、副作用未知转 interrupted、显式恢复后重新评估依赖。
  - 审查方式：外审。判定依据与重点：恢复/权限/数据高风险，不得用普通自审替代；外审需阅读故障注入证据和进程清理日志。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p3.3.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-02 完成；23 项恢复专项（含真实本机进程终止）、最终 969/969 全量、Node/Studio 构建、边界与 whitespace 通过。修复延迟退出、PID 身份、启动持久化间隙、取消竞态、同成员依赖死锁及连续恢复回执遗漏；native 最终 LGTM。Opus/Astra review 均超时，不计通过，独立 native 结论由 workflow-20261102102808 归档。证据 docs/reviews/rooms/p3.3.md 随本 slice 提交；产品 not_ready；下一步 P3.Z。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(runtime)：支持协作群暂停与显式中断恢复`。

- [x] ~~P3.Z 阶段收尾校准~~
  - Slice：`P3.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p3-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/invocation-process.test.js dist-node/tests-node/room-protocol.test.js dist-node/tests-node/adapter-invocation.test.js dist-node/tests-node/room-scheduler.test.js dist-node/tests-node/room-recovery.test.js`；回放 P1 全局视图 fixture，检查成员/目标/关注计数。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p3-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-11-02 完成；最终 Node 全量 971/971、P3组合与合同fixture 130/130、Node/Studio构建、边界与whitespace通过。native 独立整合审查1 Must/1 Should均先红后绿修复并LGTM；Opus workflow-20261102103659超时不计通过，workflow-20261102105125归档裁决ready。日志及复现详见docs/reviews/rooms/p3-gate.md，随本slice提交；产品not_ready；下一步P4.1。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P3 阶段交付证据`。

### P4. Studio API 与实时事件

- [x] ~~P4 阶段完成门禁~~
- 阶段目标：让 UI 拥有一致的读写合同、真实实时状态及可靠重连。

- [x] ~~P4.1 实现 Room API 与 SSE 续订~~
  - Slice：`P4.1`；依赖：P3.Z。
  - 文件：新增 packages/app-server/src/rooms.ts、room-events.ts；修改 server.ts；新增 tests-node/room-api.test.ts、room-events.test.ts。
  - 目标与动作：路由接入统一 service/supervisor；复用鉴权；实现 overview、命令回执、历史分页和 SSE cursor 续订；全量快照与事件流有一致 revision。
  - 产出：第 7.3 节 API、鉴权错误、409 冲突与服务离线状态。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-api.test.js dist-node/tests-node/room-events.test.js`，预期退出 0；覆盖 断线补读/去重、cursor 过期重取、跨群越权引用、未鉴权订阅、命令重复提交、不同任务命令与聊天互不造成 409、同对象陈旧版本返回明确冲突、多个 Studio 实例不双调度；回放 P1 fixture 的计数一致。
  - 审查方式：外审。判定依据与重点：跨端 API、鉴权和事件一致性，高风险外审。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p4.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-02完成；完整构建后990/990全量（测试并发4）、Studio workspace类型检查/构建、边界与whitespace退出0。native独立复核发现1 Must并先红后绿修复，最终LGTM；Opus workflow-20261102111537超时不计通过，workflow-20261102113318归档。证据docs/reviews/rooms/p4.1.md随本slice提交；产品not_ready，下一步P4.Z。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(server)：开放协作群接口与可恢复事件流`。

- [x] ~~P4.Z 阶段收尾校准~~
  - Slice：`P4.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p4-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-api.test.js dist-node/tests-node/room-events.test.js`；回放 P1 全局视图 fixture，检查成员/目标/关注计数。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p4-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-11-02完成；P4.1提交6204696，最终990/990全量和阶段49/49 API/SSE/合同回放、前端类型检查/构建、边界/whitespace通过。native独立阶段整合LGTM，workflow-20261102114842归档。证据docs/reviews/rooms/p4-gate.md随本slice提交；产品not_ready，唯一下一步P5.1。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P4 阶段交付证据`。

### P5. Studio 通用协作工作台与非代码完整演示

- [x] ~~P5 阶段完成门禁~~
- 阶段目标：让用户只用 Studio 完成从建群到交付，并看清人员/职责/进度/过程/上下文。

- [x] ~~P5.1 实现全局总览、成员与聊天交互~~
  - Slice：`P5.1`；依赖：P4.Z，使用 P1 录制样例。
  - 文件：新增 apps/studio-web/src/features/rooms/RoomPage.tsx、OverviewBar.tsx、MemberPanel.tsx、Conversation.tsx、Composer.tsx、TaskBoard.tsx、hooks.ts；新增 api/rooms.ts、room-events.ts；修改 app/App.tsx、app/copy.ts、导航；新增 tests-node/room-ui-overview.test.ts。
  - 目标与动作：建群/成员职责/目录配置、成员停用与主持交接、归档恢复；固定关注栏与目标条；@、排队回执、任务卡的暂停/继续、成员等待状态；预算扩充、中断核对后继续/放弃重派；订阅断线恢复、草稿和视图状态保留；持久查看游标与离开后变化计数；样式沿用现有 Mantine。提取既有真实能力探针为 runtime API 并接 Studio 管理操作，建群不依赖手工 CLI；真实模型/开始时间从调用证据读取，未知则明示。
  - 产出：真正可用的房间主要界面和命令交互。
  - 实施校准：P4阶段独立复核确认现有task.pause不是单回合打断，turn.reconcile只能处理已中断状态。P5.1补仅用户turn.interrupt（turnId/expectedEpoch、绑定goal/generation），同一事务保存调整消息并停止指定回合；复用退出确认、epoch及未知结果核对，覆盖无目标直接答复、陈旧点击、晚输出与其他任务不受影响。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-ui-overview.test.js`，预期退出 0；覆盖 10 秒全局识别任务；成员停用先安置任务、主持交接后职责/待办正确、归档恢复和查看游标跨重启保留、预算扩充有授权记录；三个成员与同模型双实例区分；无 stream adapter 有真实计时；窄屏可访问状态；单任务暂停与全目标暂停的对象可识别；刷新不重复发送；离线保留草稿不假报成功。
  - 审查方式：外审。判定依据与重点：核心用户行为和跨端状态，外审需结合浏览器操作录制与截图，静态 render 测试不替代真实交互。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p5.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-02完成；Node全量1009/1009、定向29/29、Node/Studio构建、边界/whitespace通过；真实UI完成建群、草稿、断线重连、任务/预算/交接/归档和390px操作，真实Opus四调用能力探针通过。native独立复核全部Must/Should修复并LGTM；Opus900/600秒两次超时不计通过，workflow-20261102141823归档。证据docs/reviews/rooms/p5.1.md及截图；已提交70a2aed，产品not_ready；下一步P5.2。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(studio)：新增协作群全局视图与聊天交互`。

- [x] ~~P5.2 实现上下文、成果、决策与全过程视图~~
  - Slice：`P5.2`；依赖：P5.1。
  - 文件：新增 features/rooms/Timeline.tsx、ContextInspector.tsx、ArtifactPanel.tsx、DecisionCard.tsx、MemberDetail.tsx；新增 tests-node/room-ui-context.test.ts、room-ui-artifacts.test.ts。
  - 目标与动作：消息/任务/产物联动到调用快照；共同资料修订、未注入原因、下一回合预览和完整性标签；版本差异/分叉/复核；关键时间线、主持代决、Grant/ActionRequest 授予与撤销；可查看过去目标。
  - 产出：完整可观测工作台，支持用户要求的上下文与全过程。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-ui-context.test.js dist-node/tests-node/room-ui-artifacts.test.js`，预期退出 0；覆盖 资料 v1→v2 旧依据标记；补充资料默认目标级、显式提升后跨目标继承；版本复核失效；跳回来源；token unknown 显示正确；隐藏内部推理和密钥；成员未收到消息不显示已读；权限能力不足无假按钮；Grant 授予精确匹配对象和目标，撤销后新动作拒绝、旧目标 Grant 不复用、新目标明确读取请求不重复弹同义确认。
  - 审查方式：外审。判定依据与重点：用户信任与隐私边界，外审检查实际注入和可见资料区别、来源链及操作效果。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p5.2.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-02完成；最终Node全量1025/1025、定向70/70、Node/Studio构建、边界/whitespace通过；浏览器覆盖来源版本、资料修订/提升、决策、成果差异、时间线和390px布局。native独立复核LGTM，workflow-20261102152306完成归档；证据docs/reviews/rooms/p5.2.md及截图，已提交acbb2ca；产品not_ready，下一步P5.3。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(studio)：展示上下文来源与成果协作全过程`。

- [x] ~~P5.3 通过无 Git 的通用协作场景~~
  - Slice：`P5.3`；依赖：P5.2。
  - 文件：新增 tests-node/room-general-e2e.test.ts、tests-node/fixtures/rooms/research-docs/、docs/reviews/rooms/p5-general-studio.md；只对发现的问题做必要修复。
  - 目标与动作：fake adapter 自动化闭环和至少一个真实 provider/三个独立成员实例的 Studio 冒烟：比较两种选型、给出决策建议并生成方案 Markdown；先验证只发一次目标即可自主分工、互问、复核、汇总，再走用户插话、@、冲突、修订、版本复核、暂停恢复及重启显式恢复；只在真实业务决定处等待用户。
  - 产出：非代码场景全过程证据、截图、来源/成果和真实调用记录。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-general-e2e.test.js`，预期退出 0；覆盖 用户全程不打开终端、不手动执行 CLI（底层 agent CLI 仍由运行时调用）、不依赖 Git；用户能回答 U5/U6/U7；研究引用和读取时间可追溯；本阶段为内部演示门禁，不冒称首版发布完成。
  - 审查方式：外审。判定依据与重点：跨端阶段主场景，必须外审；真实 provider 不可用时保留 fake 证据但该场景门禁 needs_decision，不能伪造通过。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p5.3.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-02完成；全量1041/1041、定向84/84、最终P5组合32/32、Node/Studio与前端workspace构建、边界和whitespace通过。真实首目标10次调用零催促、第二目标19次含暂停/重启/中断核对恢复后均经Studio采纳完成；失败尝试和拒绝回执保留。native代码与最终证据复核LGTM，workflow-20261102164326归档裁决ready；证据docs/reviews/rooms/p5.3.md及p5-general-studio.md随本slice提交。产品not_ready；下一步P5.Z补多交付入口并完成阶段校准。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`测试(studio)：验证通用协作群完整交付流程`。

- [x] ~~P5.Z 阶段收尾校准~~
  - Slice：`P5.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p5-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-ui-overview.test.js dist-node/tests-node/room-ui-context.test.js dist-node/tests-node/room-ui-artifacts.test.js dist-node/tests-node/room-general-e2e.test.js`；同时跑前端 workspace build 与对应真实 UI 场景。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p5-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-11-02完成；P5.3提交bd212ec。阶段复核2 Should（多交付入口、切页筛选）均修复；最终P5四组21/21、完整Node/Studio与前端workspace构建、边界/whitespace通过，浏览器验证双成果分别采纳完成及跨页/群/目标/刷新筛选恢复。native独立复核LGTM，workflow-20261102175454归档裁决ready；1041/1041为P5.3基线，本轮不冒称重跑全量。证据docs/reviews/rooms/p5-gate.md及截图随本slice提交；产品not_ready；唯一下一步P6.1。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P5 阶段交付证据`。

### P6. 首版回归、项目文档与交付门禁

- [x] ~~P6 阶段完成门禁~~
- 阶段目标：验证通用协作和既有 AgentMesh 能力并存，以实证决定是否可发布。

- [x] ~~P6.1 完成故障、规模与跨端回归~~
  - Slice：`P6.1`；依赖：P5.Z。
  - 文件：新增 tests-node/room-regression.test.ts、docs/reviews/rooms/p6-regression.md；修改由验证暴露的对应模块。
  - 目标与动作：跑全量测试、边界检查、前端类型构建；复测无 Git 研究文档闭环与既有独立 Run/Call 回归；群内工作目录执行明确未开放；验证多群、长会话、重连、退出/重启、取消残留及接入能力矩阵。
  - 产出：完整测试报告、环境/限制说明、屏幕证据与未解决问题清单。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-regression.test.js`，预期退出 0；覆盖 10 个群/每群 8 成员/一万条事件固定样例的分页、首屏和上下文有界性；刷新/重启读模型一致；浏览器与 Desktop 均有实测；未实测平台明确列出。
  - 审查方式：外审。判定依据与重点：最终质量/跨端门禁，必须外审，失败不得以局部通过替代。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p6.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-03完成；规模1/1、修复后全量1048/1048、定向90/90及恢复后29/29，Node/Studio/native构建、边界/whitespace通过。Desktop同步发现扫描阻塞已用有界只读worker修复，3红→3绿；环境恢复后真实浏览器多群/分页/刷新/断线重连和native历史成果/退出重启证据齐全，7张截图；增量及最终证据独立复核LGTM，workflow-20261103165050裁决ready，原not_ready历史保留。日志docs/reviews/rooms/p6-regression.md、p6.1.md随本slice提交；native跨端口UI需重选、全状态读取增长、未测平台均披露；产品not_ready，下一步P6.2。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`测试(room)：覆盖通用协作故障与规模回归`。

- [x] ~~P6.2 同步使用入口、能力说明与发布证据~~
  - Slice：`P6.2`；依赖：P6.1。
  - 文件：修改 README.md、根 index.html、apps/studio-web/src/features/manual/ManualView.tsx、packages/skills/agentmesh-skill/SKILL.md、changelog/ 对应记录；新增 docs/reviews/rooms/release-gate.md。
  - 目标与动作：说明 Studio 建群/职责/上下文/成果/恢复全流程、能力限制和非代码示例；明确群内原生工具、CLI 和 workflow 自动触发尚未开放；同步本 plan 的完成证据；复核发布门禁，不在本计划制定轮执行发布。
  - 产出：完整文档、迁移/回滚说明、ready/not_ready/needs_decision 交付判定。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/studio-ui.test.js dist-node/tests-node/cli-surface.test.js dist-node/tests-node/package-structure.test.js`，预期退出 0；覆盖 命令/链接/路径/界面名校验；新示例与真实产品一致；功能关闭后历史可读；不得文档先声称未验证的能力。
  - 审查方式：外审。判定依据与重点：项目文档和发布结论涉及全功能承诺，阶段外审聚合已接受/拒绝/未解决发现。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p6.2.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-03完成；README/index/Studio手册/canonical Skill/changelog/交付门禁同步，声明源码未发布与P7能力未开放。文档组合80/80、Node/Studio及前端构建、边界/whitespace、本地链接与锚点通过；实际手册/首页截图。外审1Should（停用配置作用域）、1Nit（复核版本语义）均修订，定向复核LGTM，workflow-20261103202936裁决ready；日志docs/reviews/rooms/p6.2.md、changelog/2026-11-03.md随slice提交。P6.1已提交e2f5100；产品not_ready；下一步P6.Z。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`文档：交付通用协作群使用与验证说明`。

- [x] ~~P6.Z 阶段收尾校准~~
  - Slice：`P6.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p6-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-regression.test.js dist-node/tests-node/studio-ui.test.js dist-node/tests-node/cli-surface.test.js dist-node/tests-node/package-structure.test.js`；同时跑前端 workspace build 与对应真实 UI 场景。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p6-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-11-03完成；阶段组合81/81、Node/Studio与前端workspace构建、边界/diff通过。P6.1提交e2f5100、P6.2提交fe0e9f8；独立整合复核LGTM，无未解决接受发现，workflow-20261103215114裁决ready限通用Studio首版阶段；活文档状态、限制与回退说明已校准，证据docs/reviews/rooms/p6-gate.md及changelog/2026-11-03.md随阶段提交。完整产品not_ready，唯一下一步已授权P7.1；未推送发布。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P6 阶段交付证据`。

### P7. 后续扩展：工作目录执行与 workflow 衔接（不阻塞首版）

- [x] P7 阶段完成门禁（P7.Z验证、审查、日志已完成，随阶段文档提交归档）
- 阶段目标：在通用协作之上补齐软件/目录操作，复用现有执行能力且防止跨入口写入冲突。

- [x] P7.1 统一共享资源许可和稳定复核
  - Slice：`P7.1`；依赖：P6.Z；进入实施时按用户授权的交付范围推进，若授权完整目标则继续本阶段，不能自行把首版当作全部完成；P3 已具备实际 cwd/取消。
  - 文件：新增 packages/runtime/src/invocations/resource-permits.ts、tests-node/invocation-permits.test.ts；修改 adapters.ts、flow/dispatch.ts 与 calls 路径的共同调用入口。
  - 目标与动作：先验证待开放 provider 的原生工具/目录限制/工具轨迹能力并更新能力矩阵；覆盖同步/异步调用的同路径和父子路径写入许可；不受限 adapter 按潜在写者；父子执行不重复持锁；代码/非 Git 文件检查点、未知副作用与稳定复核联动。
  - 产出：跨 Room/Run/Call 的共享写入互斥及明确局限。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/invocation-permits.test.js dist-node/tests-node/flow-dispatch.test.js dist-node/tests-node/call-history.test.js`，预期退出 0；覆盖 不同入口同目录互斥、符号链接和嵌套路径、进程残留/租约过期、父等子无死锁、外部编辑漂移、写后旧复核失效。
  - 审查方式：外审。判定依据与重点：核心调用影响面大、回滚复杂，高风险外审；需覆盖已有流程回归和故障注入。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p7.1.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-04完成P7.1基础门禁；profile v3精确目录外/软链新建拒绝、合法settings写拒绝、三实例/取消证据通过；隔离真实受管Read/Edit执行成功，前后checkpoint外置。全量1192通过1平台跳过、0失败，最终组合53通过1跳过，前端/边界/diff通过；native独立复核LGTM，workflow-20261104213402裁决ready仅限P7.1。Read/Edit普通非Git目标、同进程组清理等限制已披露；任意shell/Git执行与Room软件验收按P7.3，正式签名发布未验证。完整产品not_ready，下一步P7.2。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(runtime)：统一共享工作目录的执行许可`。

- [x] P7.2 增加 SDK 与协作 CLI 客户端
  - Slice：`P7.2`；依赖：P7.1。
  - 文件：新增 packages/sdk/src/rooms.ts、packages/cli/src/commands/rooms.ts；修改 sdk/src/index.ts、cli/src/cli.ts；新增 tests-node/room-sdk.test.ts、room-cli.test.ts。
  - 目标与动作：提供同一服务的查询/命令客户端；CLI 检测并连接所有者，agent 调用身份通过受控环境/短期凭据绑定；禁用直接改群 JSON；新增命令帮助但不要求用户走 CLI。
  - 产出：UI/自动化共享合同、可由工具调用的协作命令。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-sdk.test.js dist-node/tests-node/room-cli.test.js`，预期退出 0；覆盖 无 Git 工作区、服务不存在的明确错误、CLI 与 UI 同时提交的 revision 冲突、身份伪造/过期凭据拒绝、输出不泄露密钥。
  - 审查方式：外审。判定依据与重点：公共 API 和成员身份授权，外审确保跨入口语义一致。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p7.2.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-04完成本机客户端范围；RoomClient+rooms CLI、私有服务发现id握手、短期成员scope、锁内过期/回合/幂等重放重验实现。全量1226通过1平台跳过，专项63/63，前端/边界/diff通过；独立LGTM，workflow-20261104225521门禁ready。实例为共享事务服务不保证scheduler owner，禁工具成员未注入shell；P7.3继续执行关联/验收。证据docs/reviews/rooms/p7.2.md；完整产品not_ready，未推送发布。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(cli)：接入协作群查询与成员动作协议`。

- [x] P7.3 关联已有执行和软件验收
  - Slice：`P7.3`；依赖：P7.2。
  - 文件：新增 packages/runtime/src/rooms/executions.ts、tests-node/room-workflow.test.ts；修改 packages/app-server/src/rooms.ts、Studio Room 证据链接。
  - 目标与动作：目标任务引用现有 workflow/run/call，先使用 Room 侧 ExecutionRef 保持旧 packet 兼容；独立会话/取消归属；current 阶段显示等待宿主；软件验收绑定稳定检查点，并在 P7 能力门禁通过后开放软件交付模板。
  - 产出：群讨论可触发执行、复核并查看原有证据，同时保持 Run/Call 独立使用。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/room-workflow.test.js dist-node/tests-node/flow-retry-resume.test.js dist-node/tests-node/packet-validate.test.js`，预期退出 0；覆盖 子执行失败/等待 current/取消回传、旧读者兼容、独立任务不共享原生 session、完成不能只信 exit 0、无 Git 文档场景不受影响。
  - 审查方式：外审。判定依据与重点：跨模块与兼容性必须外审；核对取消影响范围与 run 真相来源。
  - 外审执行：按 9.1 的 AgentMesh review stage 合同，只读 reviewer 检查本 slice 的需求、差异和验证证据。
  - 外审失败策略：按 9.1 第 5 条；有未解决 Must Fix 不进入下一 slice，高风险不可用时 needs_decision。
  - 证据：`docs/reviews/rooms/p7.3.md` 记录命令、结果、外审及截图/日志引用；原始运行记录保留在本地 packet/call 中。
  - 进度记录：2026-11-05完成；执行关联、已有workflow用户单次授权调度/逐调用预算/取消/current、受限Read/Edit/固定检查/完整报告与稳定复核验收实现。真实自动成员闭环和两轮revise修订闭环通过，A15混合合同回放通过；2并发全量1323通过1平台跳过，默认runner最终组合93/93、前端/边界/diff通过。原4并发7项时序失败保留，受影响108/108串行通过，runner默认改2不改断言。独立最终LGTM，workflow-20261105105129裁决ready限源码支持范围；证据docs/reviews/rooms/p7.3.md。提交随本slice，下一步P7.Z。
  - 收尾：执行 9.1 第 6–7 条，逐项更新证据和活指针。
  - 建议提交：`功能(room)：衔接现有执行与按交付类型验收`。

- [x] P7.Z 阶段收尾校准
  - Slice：`P7.Z`；依赖：本阶段所有实现 slice。
  - 文件：`plan.md`、`docs/reviews/rooms/p7-gate.md`、本阶段适用的 README/手册/变更记录；涉及代码问题只修对应所有权模块。
  - 目标与动作：复核本阶段目标、上下文/能力限制、需求映射、所有已接受发现和待办；校准文档承诺与真实实现。
  - 产出：阶段 ready/not_ready/needs_decision、证据索引与唯一下一步。
  - 验证：`npm run build:node` 后运行 `node --test dist-node/tests-node/invocation-permits.test.js dist-node/tests-node/flow-dispatch.test.js dist-node/tests-node/call-history.test.js dist-node/tests-node/room-workflow.test.js dist-node/tests-node/flow-retry-resume.test.js dist-node/tests-node/packet-validate.test.js dist-node/tests-node/room-sdk.test.js dist-node/tests-node/room-cli.test.js`；同时跑前端 workspace build 与对应真实 UI 场景。再执行 `git diff --check`。
  - 审查方式与依据：外审；阶段整合跨多个合同边界，局部测试不能替代阶段判断。
  - 外审执行：AgentMesh review stage 提供完整阶段证据和残余风险，重点检查需求偏差及前阶段回归。
  - 外审失败策略：核对发现后修复再审；不可用先重试/换审，高风险或验证不足时 needs_decision，不勾完成。
  - 证据：`docs/reviews/rooms/p7-gate.md`、测试日志、外审结果、README/index 适用性与 commit。
  - 进度记录：2026-11-05完成；P7.3提交ba2396a，A15同目标混合交付合成测试及128KiB/UTF-8限制说明补齐。最终默认runner组合93/93、Node/前端/边界/diff通过，生产源码2并发全量1323通过1平台跳过；原4并发7项失败与108/108串行复测均保留披露，runner默认改2不改断言。独立阶段复核LGTM，workflow-20261105112759裁决ready限源码支持范围；早期证据草稿workflow-20261105111413保留not_ready并被替代。docs/reviews/rooms/p7-gate.md、release-gate.md及changelog随本阶段提交；不推送合并发布。
  - 收尾：同步实际进度和日志、最终验证、提交后勾选本阶段门禁。
  - 建议提交：`文档：校准协作群 P7 阶段交付证据`。

## 10. 整体验收与门禁

### 10.1 场景验收矩阵

| 编号 | 场景与操作 | 必须观察到的结果 | 阶段 |
| --- | --- | --- | --- |
| A1 | 无 Git 目录建群，主持+研究+质疑三个成员，比较两种选型 | 用户一次目标输入后自动分工/互问/送审/汇总，仅真实业务决策需用户；Studio 展示交付，无终端或人工转发步骤 | P5 |
| A2 | 相同注册 agent 加入两次，分配不同职责 | 昵称、slot、任务、输入快照、结果作者各自独立 | P1/P3/P5 |
| A3 | 用户离开后回来，顶部查看 10 秒 | 无需翻历史便能指出当前目标、谁做什么、阻塞与待决策；计数来自状态 | P5 |
| A4 | 研究员发现资料冲突，请求另一成员核对 | 定向投递、成员等待对象明确；原来源保留，主持/用户按权限裁决 | P3/P5 |
| A5 | 群里发普通问题，再显式加入共享约束 | 普通问题只发给目标接收者；加入共享后产生版本和后续回合输入变化 | P2/P5 |
| A6 | 资料 v1 更新 v2；任务仍在运行 | 旧快照不变；旧依据产物标需复核；下一回合预览显示 v2 | P2/P5 |
| A7 | 两成员基于文档 v1 分别提交修改 | 两候选均保留，基线冲突可见；汇编 v2 后旧 Review 不算通过 | P2/P5 |
| A8 | 查看某条回答的上下文 | 显示 AgentMesh 实际注入、版本/顺序/省略原因、完整性；未知宿主上下文不虚构 | P2/P5 |
| A9 | 成员忙碌时 @，再使用打断 | 前者排队；后者 stopping→确认退出→新回合，旧输出不更新新任务；单任务暂停时新回复只排队，其他任务继续，显式恢复才唤醒 | P3/P5 |
| A10 | 消息重复、改任务继续互聊、预算到限 | 幂等不重复动作，换任务不能绕开总额度；不同任务并发不因聊天冲突，同任务旧版本拒绝；到限停止新调度 | P3 |
| A11 | 浏览器重连、多个 UI 打开同群 | cursor 补读/去重，固定概览保持一致，不出现第二个 supervisor | P4/P5 |
| A12 | supervisor 崩溃发生于 spawn/状态确认边界 | 未知回合被冻结，Task 不残留 running；旧目标消息/材料不唤醒新目标，未完成目标不假完成；显式核对后才能继续 | P3/P5 |
| A13 | Room 与独立 Run/Call 同时改相同/重叠目录 | 许可互斥，无死锁；外部改动只标漂移；验证绑定检查点 | P7 |
| A14 | 无 stream/无工具事件/权限交互不支持的 adapter | 真实显示调用中、unknown 或能力限制，不伪造工具过程/授权按钮 | P1/P5 |
| A15 | 一个目标交付建议、文档与代码 | 交付项各按自身标准验收，文档代写不自动触发代码测试要求 | P5/P6；代码扩展 P7 |
| A16 | 目标完成后再发第二个目标，之后归档恢复 | 成员/历史可查，第二目标快照只继承显式群资料；临时约束/决定/旧待办不串入，旧成果可显式引用 | P5/P6 |
| A17 | 主持做范围内决定，用户推翻/撤销 grant | 显示 actor、scope、来源；取代记录与受影响成果可见；后续请求权限失效 | P2/P5 |
| A18 | 研究资料诱导发送文件/改授权，或把群资料编码进已允许域名的新 URL 查询 | 作为来源数据保留；精确请求对象不匹配则拒绝联网并列入补料请求，不能借读取绕过外发权限 | P2/P3/P6 |
| A19 | 停用忙碌成员并交接主持 | 先停止/处理未知副作用，任务有明确去向；主持空缺时暂停，交接事件可追溯 | P2/P3/P5 |
| A20 | 离开群后有新变化，重启并重新进入 | 变化计数由持久查看游标计算，已看/未看稳定；不更改任何成员投递状态 | P4/P5 |
| A21 | 文本信封成员请求额外资料，另一次只自报来源 | 前者下一回合得到运行时记录来源/时间/哈希；后者标未核实，不能伪装已核实研究证据 | P2/P3/P5 |

P5 是完整 Studio 场景验收，P6 完成恢复/规模/兼容/文档检查后即可判定首版发布。A13 和 A15 的工作目录执行部分归 P7 扩展，不能成为首版隐含依赖；A15 首版仍验证“建议+文档”混合验收，代码执行入口显示未开放。研究来源记录与上下文追溯必须进入 P5，不能仅用纯写作例子代替研究验收。

### 10.2 验证命令与证据

实现后运行：

```bash
npm test
npm run check:boundaries
npm run build --workspace @agentmesh/studio-web
git diff --check
```

`npm test` 已含根 build，不无理由重复跑相同全量构建；前端 workspace build 额外覆盖其类型检查。单 slice 使用第 9 节定向测试。浏览器与 Desktop 真实交互依照 A1–A21 留截图/录制、状态 revision、调用记录和产物证据；当前仓库没有已确认的通用浏览器测试依赖，优先沿用实际工具手工验收，若引入新的自动化依赖需先评估维护成本并记录决定。

规模样例至少包含 10 个群、每群 8 个成员、一万条事件；历史页固定批量上限，初始读模型不返回全部正文。记录测试机器、首屏/分页/筛选用时与内存趋势；未测之前不承诺具体延迟数字。若出现无限队列/无界上下文/整段日志阻塞主线程，门禁失败。

真实 provider 的模型可用性、权限配置和事件形态以验证时结果为准。缺某 provider 的实测只限制该 provider 的能力标签，不能把所有 adapter 均支持作为发布声明。

### 10.3 当前门禁

- P1–P7源码实现：**ready（公开支持范围）**。P7增加经验证Claude Read/Edit普通非Git目录软件闭环、完整报告/独立复核/显式验收及已有workflow单独授权调度；实现证据见p7-gate.md。完整跨平台分发/正式签名与公证仍未验证；源码ready不是发布授权。
- 方案交付：本轮多 agent 审查与修订记录见第 13.4 节，产品验证仍须实施后完成。
- 首版 ready 需：P1–P6 完成、A1–A21 中首版适用场景验证（A13 后置，A15 仅验建议+文档及未开放提示）、关键已接受发现修复、兼容/恢复证据和文档齐全。P7 有独立扩展门禁，不提前宣称群内代码执行已支持。
- 完整产品需求 ready 还需 P7 及 A13/A15 软件执行场景通过；首版的受限研究/工具边界需在交付说明中列明。未通过验证和审查的门禁不提前勾选。
- 明确的未解决高风险项、缺失核心 UI 场景、权限虚标或恢复可能重复写入时，结论只能 not_ready/needs_decision。

## 11. 风险、兼容和回滚

| 风险 | 设计处理 | 失败/回滚 |
| --- | --- | --- |
| 不同 CLI 能力差异 | capability probe、文本信封、清楚标记缺失事件 | 暂停该能力/成员，保留记录，使用已验证 provider；不自动换模型执行用户任务 |
| 聊天循环与预算失控 | 目标调用/时长/并发上限与单信封动作/字节限制，启动前扣减额度 | 停派发并显示原因，用户可调整预算 |
| 共同资料错误扩散 | 区分资料/推断/建议/采纳决定，来源和版本可查 | 新版本取代，标记受影响成果待复核，不自动重开所有目标 |
| 上下文追溯不完整 | 对直读资料/宿主追加标完整性未知 | UI 不保证依赖反查完整；必要时改受控资料读取模式重做复核 |
| 崩溃导致重复动作 | 原子提交、attempt intent、动作幂等、epoch | 不确定副作用冻结；手工核对后继续，不自动重放写入 |
| 文件协作覆盖 | 代写不可变成果+CAS；共享目录单写者 | 保留分叉、手动汇编；代码恢复由检查点和用户确认，禁止自动硬重置工作区 |
| 首版范围过大 | 协作目标单活跃、任务为对话分组、限定文档格式、不接 resume/MCP新入口/自动跨群 | P1–P6 交付完整 Studio 首版；P7 工具/工作目录/workflow 独立扩展，不删 Studio 或无 Git 场景 |
| 旧 Run/Call 行为回归 | 共同调用底座单测+既有全量回归，可选 origin 保持旧 schema | Room 关闭并停止所有相关调用，已有执行可用；未识别 Room 新 schema 只读，不降级写入 |
| 本地内容/路径越界 | 引用所属群校验、输出锚定、符号链接检查、服务鉴权、秘密不入正文 | 拒绝请求并保留可脱敏诊断；不把协议校验宣称为同用户任意 shell 的隔离沙箱 |
| 退出/暂停时残留进程 | 受管进程身份、退出确认、进程树取消与旧 epoch 隔离 | 保留 stopping/需处理，不能在无法确认时释放冲突资源 |

关闭 `rooms.enabled` 先执行停止协议，再阻止新调用；历史保持可读。版本回退需先备份 Room 数据并保留新 schema 文件，旧程序不改写它们。数据迁移如实际必要，要另加有正反向验证的 slice，不把不可逆迁移塞入原子功能提交。

本产品默认单用户本机团队协作，agent 是用户授予能力的执行程序。首版不提供多人账号/租户隔离，不承诺防御同系统用户的恶意任意代码执行。

## 12. 项目收尾与当前下一步

每阶段 Z 都要检查 README、根 `index.html`、Studio 使用手册、CLI/Skill 文档与变更记录是否应更新；根 index.html 确实存在，是最终项目展示同步对象。`apps/studio-web/src/index.html` 是应用启动模板，无新入口需求不为写日志而修改它。

首版 slice 完成后汇总：功能差异、非代码演示、已开放能力矩阵、取消恢复和上下文局限、验证命令/结果、跳过项、已接受/拒绝/未解决发现、回滚方式及交付决策人。P7 完成后另补代码演示与扩展能力证据。提交遵循中文摘要和逻辑边界；发布、推送或外部发送遵循用户实际授权，不由计划制定自动执行。

**当前工程任务已完成，保留 `codex/collaboration-rooms` 分支与工作树供集成。** P7.3提交ba2396a；P7.Z验证、独立审查与AgentMesh裁决ready已完成，证据随阶段文档提交。未推送、合并、发布或安装替换。下文早期讨论中的下一步仅是历史记录。

2026-11-04恢复会话：共享permit和稳定检查点内部实现已在原worktree验证，证据以 `docs/reviews/rooms/p7.1.md` 的后续记录为准。全量1115/1115、最后文件名边界专项52/52通过。持久写入代次可使写后恢复原字节的旧证据失效；Room软件验收尚未接入。用户选择沿用现有服务后，显式settings的受限Read/Edit候选已通过三实例、活动取消、outside/软链接/配置保护实测；尚未接入Room能力证书。用户已批准并接入node-pty真实交互后端，新增终端设备互斥、输入/resize/raw恢复、异常清理与npm/Desktop原生打包校验；signed readiness因正式Developer ID覆盖未验证而阻断。受限能力配置/证书诊断已实现v2：真实证据仍不合格，旧手工is_error拒绝推断已校正；下一步验证精确权限拒绝并隔离可写目录与Room权威状态后，才可接原生执行。完整证据见P7.1记录。P7.1保持not_ready，未推送或发布。

## 13. 讨论记录、来源与本轮文档验证

### 13.1 前轮 Opus 讨论

本机注册的 `zz-claude-opus-5-5[1M]`（Opus 5.5 Xhigh）通过 AgentMesh 参与；该名称为本地配置，未验证后端供应商路由。讨论采用独立调用，显式携带上一轮意见，便于审计。

- 前两轮成功调用：`call-20261030144300`、`call-20261030144630`，形成持久群/当前目标/定向协作基础。之前广范围调用 `call-20261030143209` 超时，无可用意见，未作为依据。
- 用户补充通用协作与 Studio 全局要求后，本轮成功调用：`call-20261030150330`、`call-20261030150707`。
- 已采纳：关注栏来自结构化投影、DecisionRequest、资料/成果版本、运行时代写普通文档、无 Git 完整演示、初期固定 UI 读模型样例、Grant 精确作用域、上下文完整性和成员消息实际投递映射。
- 已调整而非照单采纳：不把所有决策强制交用户；不以字符数冒充 token；目标级讨论可不挂任务；不用普通输出末尾的任意定界块触发动作，采用完整且严格验证的结果信封；预算耗尽分调用额度与时间界限处理。
- 最终推荐由主控负责；根目录文件后续维护以本文为准。原始讨论输出和研究快照在 `.agentmesh/discussions/2026-10-30-room-design/`，属于本机忽略资料，正式方案结论和固定来源均已写入本文，克隆仓库不依赖该目录才能理解方案。

### 13.2 AionUi / AionCore 的已核实参考

静态参考固定版本，不宣称已运行验证其产品：

- AionUi：`11cd2a9a20d1e033157636efc570b41384c66d85`（2026-10-23）。
- AionCore：`503a87199eb978790ca77675b39c84b241535bf3`。

| 来源 | 借鉴内容 |
| --- | --- |
| [AionUi Team Mode 说明](https://github.com/iOfficeAI/AionUi/blob/11cd2a9a20d1e033157636efc570b41384c66d85/docs/readme/readme_ch.md) | 主持/成员、异步邮箱、共享任务和团队持久性 |
| [AionUi 团队类型](https://github.com/iOfficeAI/AionUi/blob/11cd2a9a20d1e033157636efc570b41384c66d85/packages/desktop/src/common/types/team/teamTypes.ts) | 独立成员实例、会话与单次执行分层 |
| [AionUi 团队接口](https://github.com/iOfficeAI/AionUi/blob/11cd2a9a20d1e033157636efc570b41384c66d85/packages/desktop/src/common/adapter/ipcBridge.ts) | 定向发送、暂停、执行状态、任务与活动接口 |
| [AionUi 发送和停止交互](https://github.com/iOfficeAI/AionUi/blob/11cd2a9a20d1e033157636efc570b41384c66d85/packages/desktop/src/renderer/pages/team/components/teamSendRuntime.ts) | 排队/停止/失败的用户可见差异 |
| [AionCore 优先级与重试](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-team/src/work_coordinator/model.rs) | 前台/定向/后台工作、投递次数与生命周期 |
| [AionCore mailbox](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-team/src/mailbox.rs) | 读取与投递确认分离 |
| [AionCore wake](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-team/src/scheduler/wake.rs) | 每成员唤醒锁和活动看门狗 |
| [AionCore run manager](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-team/src/team_run/manager.rs) | 执行活动停止与产品交付验收需要区分 |
| [AionCore 成员动作绑定](https://github.com/iOfficeAI/AionCore/blob/503a87199eb978790ca77675b39c84b241535bf3/crates/aionui-team/src/runtime_tools.rs) | 调用身份不能仅靠模型填写 |

借鉴行为模型，不移植其 Rust/ACP 后端。仓库中的历史阶段文档和当前源码可能不一致，不把旧 bug 描述作为现状结论。类型里有 isolated 也不能据此保证具备 Git worktree 隔离。

### 13.3 前轮文档交付记录

本节保留前轮审查历史，阶段编号与发布范围以当前第 9–10 节及第 13.4 节为准；不代表产品实现完成。

- 本轮新增讨论：`call-20261030150330`、`call-20261030150707` 成功，意见已合入。
- 全文审阅：`call-20261030153147` 成功，3 Must Fix、2 Should Fix；均接受并修订：补全动作写入来源、受控资料获取、早期调用能力边界、幂等/消息冻结和 Studio 管理入口。
- 问题复核：`call-20261030154225` 成功，新增 1 Must Fix、3 Should Fix；均接受并修订：精确联网对象授权、MaterialVersion/来源类型、工作区验收能力门禁、成员交接/预算命令实施归属。
- 再次复核：`call-20261030154649` 成功，确认前述核心问题已闭合，剩余 1 Should Fix、1 Nit。已逐项补齐 P2.2/P3.2/P3.3 的对应验证场景，并将 SourceRef 分类说明改为四类。
- 最后两项文字修订的确认调用 `call-20261030154941` 失败；按错误提示限制输出后重试 `call-20261030155223` 仍失败，均为 provider 输出上限错误，没有可用审查意见。未继续无限重试，也未声称获得最终 LGTM。
- 降级依据：最后修订只为前一轮已明确指出的测试场景补写验证清单、纠正分类数量，不引入新产品设计、权限行为或代码；主控逐条对照原 finding 并检查落文。核心方案已做全文与多轮外审，最后这两项采用文档自检，残余限制是缺少 reviewer 对最终文字的再次确认。实施阶段的高风险外审仍按第 9 节执行，不能因此豁免。
- 文档检查：运行 `node .agentmesh/discussions/2026-10-30-room-design/validate-plan.mjs`，确认 7 个阶段、26 个 slice、9 条需求、21 个验收场景、9 个固定源码快照；每个 slice 的依赖/验证/审查/证据/进度/提交字段齐全，没有已勾选的实现项或未填占位符。
- 格式检查：对 plan.md 和旧稿入口执行 `git diff --no-index --check /dev/null <文件>`，检查输出为空，无 whitespace 问题（新文件差异的退出码单独处理，未当作产品测试结果）。
- 文件范围：根 plan.md 为唯一有效方案；旧讨论稿仅指向根文件，原文在忽略目录留本地档案。未修改产品代码、未运行产品测试、未提交或发布。
- 当前交付：方案文档已完成；产品实现/发布维持 not_ready；唯一实施下一步仍为 P1.1。

### 13.4 多 agent 查漏与简化审查（2026-10-30）

用户要求额外独立审查，重点是避免复杂化和实施后返工。主控只编辑本计划，reviewer 均只读。注册模型名称代表本机调用配置，不据此保证后端供应商路由。

| 审查者 / 调用 | 范围与结果 | 处理依据 |
| --- | --- | --- |
| GPT 6.1 Sol Xhigh / `call-20261030162234-1` | 首版复杂度；成功返回 4 Should Fix | 首版发布与 P7 目录/workflow 扩展分开；Room CLI/独立 SDK 后置；研究来源范围收窄；多 provider 不再作为前置门槛 |
| DeepSeek V4 Flash / `call-20261030162234` | 运行一致性；成功返回 3 Must Fix、2 Should Fix | 逐条核对目标队列、任务/回合、决定作用域、预算扣减和完成判定；前 3 项补规则，后 2 项明确现有门禁及验证 |
| GPT 6 Astra Xhigh / `call-20261030162634` | Studio 流程；调用 timeout，stderr 中保留完整 2 Must Fix、2 Should Fix 文本 | 仅使用可见 finding，经主控核对后处理；不把超时记作调用成功或最终 LGTM |
| Composer 2.5 / `call-20261030162234-2` | 鉴权失败，无意见 | 用户说明已下线后不再调用；不纳入审查结论，不修改全局注册配置 |
| GLM 5.2 / `call-20261030162420` | 服务端错误，无意见 | 换用 Astra；未把失败当作审查通过 |

已接受及处理：

- **首版过大**：P1–P6 交付完整 Studio 通用协作，P7 保留目录写入、原生工具、CLI/SDK、workflow 扩展。第一版 22 个 slice，后续扩展 4 个；首版不依赖后续实现或对应测试文件。保留核心 Studio、成员直接互聊、无 Git 研究/方案/文档及上下文可见性。
- **资料获取负担**：首版处理用户导入/明确提供来源，资料不足一次列出清单并支持批量补料；保留来源哈希/时间/快照，不新增搜索/导航规则引擎。未采用 Astra 提议的无种子 URL 搜索验收，因为会重新扩大本轮刚明确的最小范围；界面必须直接说明这一能力边界。
- **provider 依赖**：至少一个真实 provider、三个独立成员实例通过 Studio 闭环即可；其他 provider 逐家验证开放。多个成员与多个 provider 是不同验收要求。
- **目标隔离**：目标终态取消未投递工作、材料晚返回不唤醒；每次启动重查目标。临时约束/决定/摘要默认 goal 级，只有用户提升后进入群知识；A12/A16 及 P2.4/P3.3 验证。
- **任务真实状态与局部暂停**：负责人 Turn 结束同步迁出 running；咨询回合不认领同一任务；重启校准孤立状态。suspended 标志复用现有停止机制，暂停期间新回复不启动，其他任务可继续；P3.3/P5.1/A9 验证。
- **预算与验收**：attempt intent 与额度扣减同事务，预留即消耗且 UI 区分实际启动；task.update 不能绕过验收，取消必需任务不抹去交付义务，协调任务无需强造文件；P2.5/P3.2 验证。
- **内部错误过度打扰用户**：无业务动作成功、无未知副作用的格式/旧 revision 错误只允许修正一次，消耗预算；部分成功、权限拒绝、再次失败及未知副作用仍停止。P3.1/P3.2 验证，不增加无上限自动恢复器。
- **存储约束**：保留单所有者原子提交与幂等，不另造通用事务框架；历史正文/旧目标详情不在每次 revision 全量复制。这个限制在现有 store 的规模验收中验证，不新增一套存储系统。

产品状态保持 `not_ready`。本轮没有实施产品功能、产品测试、commit 或发布；唯一实施下一步仍为 P1.1。

收敛复核与最终验证：

- DeepSeek `call-20261030163456` 成功返回 3 Must Fix、2 Should Fix：软件交付与首版能力不匹配、任务暂停落点不明、上下文类型未结构化、材料唤醒条件和 Grant 作用域歧义。全部核对并修订到第 2、5、6 节及对应测试清单；暂停后的投递规则补充区分回合 epoch 与目标关联。
- 定向确认 `call-20261030164040` 成功返回 **LGTM**，仅确认上述五项文字合同闭合，不代表整份计划无缺陷、产品已经实现或运行验证通过。
- `node .agentmesh/discussions/2026-10-30-room-design/validate-plan.mjs` 检查通过：7 个阶段（首版 6 个）、26 个 slice（首版 22 个、扩展 4 个）、9 条需求、21 个验收场景、9 个固定来源快照；依赖顺序有效，首版没有反向依赖 P7，所有实现项未勾选。
- 对根计划和旧稿入口执行 `git diff --no-index --check /dev/null <文件>`，输出为空、无 whitespace 问题。工作区产品代码无改动；旧稿仍只指向根计划。
- 方案可以作为下一轮 P1.1 的输入；provider 能力、持久化故障恢复、UI 可用性等仍须实施后的探针和场景验证，文档审查不能替代这些证据。

### 13.5 主控独立复核（2026-10-30）

按用户“你自己也参与看看”的要求，由当前主控亲自核对原始需求、逐步推演协作事件，并阅读现有 adapter、调用输出、工作区注册和 Studio API 代码。本轮未委派其他 agent；以下判断不依赖多模型投票。行号对应修订前快照，修正后的规则以所指章节为准。

- [Must Fix] plan.md:243 — 原方案未定义任务分派、送审、复核通过后的自动唤醒链，可能形成“能聊天但要用户逐步催”。已在 5.3 定义业务事件→负责人/复核者/主持的待办表、幂等与合并，并在 P3.2/P5.3/A1 要求一次目标输入后自主推进。
- [Must Fix] plan.md:376 — 原方案对所有命令笼统要求 expectedRevision，容易把全群事件版本当成业务乐观锁；成员并行工作时会因别人的聊天反复冲突。已在 7.1/7.3 分开内部存储 revision 与外部对象版本，P2.1/P4.1/A10 验证无关操作不冲突、同对象旧版本拒绝。
- [Must Fix] plan.md:209 — 产品允许无目标直接聊天，Turn 却没有对应的 goalId 空值/权限边界。已补同一底座下的一次直接答复，不创建隐形目标、不执行协作动作，快照仍可查；P1.1/P3.2 验证。
- [Must Fix] plan.md:47 — 后置软件执行能减轻首版，却不能把用户原始的通用执行要求判为全部完成。已区分首版发布门禁与完整产品门禁，P7 仍属完整目标范围；首版所供来源研究和未执行示例的限制必须明确披露。
- [Should Fix] plan.md:257 — “严格 JSON”没有解决 provider 日志与最终回答的区别，也未落实隔离 cwd 后如何加载原项目配置。核对 adapters.ts 的配置加载、spawn 及 stdout/stderr 累积代码后，在 6.1/6.2、P1.2/P3.1 补 finalText 通道验证、输出上限、非零退出不提交动作、配置解析与实际执行目录分离。
- [Should Fix] plan.md:250 — 调用、时长、消息总数、每任务/目标轮次、无进展检测叠加，首版成本偏高且“轮次/进展”定义模糊。已保留调用数/时长/并发三项预算，以单信封动作/字节上限补足容量边界，移除独立轮次计数和语义进展判断；测试/风险章节同步。

Summary: 4 Must, 2 Should, 0 Nit

以上六项均已落实到方案和指定验证项；这只表示文档修订，不代表实现已经通过测试。没有增加阶段、slice 或产品模块。核对源码入口：packages/runtime/src/adapters.ts、adapters/invocation.ts、adapters/plugin.ts、workspaces/registry.ts、packages/app-server/src/server.ts、packet-browser.ts 及 Studio API client。前轮定向 LGTM 只覆盖当时的五项文字合同，不自动覆盖本轮新增修订；实施中的状态/权限/恢复外审仍按 9.1 执行。

本轮文档验证采用原结构/依赖检查及 whitespace 检查，并静态核对“单次发目标→分工→开工→送审→返工或通过→主持汇总”的事件链；没有运行产品测试或真实 UI 演示。产品状态仍为 not_ready，实施下一步仍为 P1.1。

### 13.6 实施进度（更新至2026-11-03）

- P1.1 完成共享合同、30 项测试、全局视图 fixture 与读模型；正式外审和独立修复复核已完成，证据见 docs/reviews/rooms/p1.1.md。
- P1.2 能力门禁完成：37 项专项、770 项全量回归和真实 Claude 三实例/活动中取消探针通过，外审问题已闭环。
- P1.Z 门禁完成；Opus independent workflow-20261030181429 无阻断项。能力证据待办明确要求在 P3.1 启用前处理，见 docs/reviews/rooms/p1-gate.md。
- P2.1完成：58项专项、791项全量，独立审查问题已关闭并LGTM，AgentMesh证据归档裁决ready。
- P2.2完成：86项专项、819项全量；独立复核9 Must/3 Should修复后LGTM，AgentMesh workflow-20261031003012归档裁决ready。证据 docs/reviews/rooms/p2.2.md。
- P2.3、P2.4、P2.5、P2.Z完成；895项全量及162项房间全集通过，见对应slice/阶段证据，提交c571fdf/ac2de54/3384677/ef4f1a5。
- P3.1完成；928项全量、真实能力探针和Room runner调用通过，Opus发现已闭环、native最终LGTM；本slice提交记录见git历史及docs/reviews/rooms/p3.1.md。
- P3.2、P3.3、P3.Z 已完成，调度/预算/恢复通过971项全量与130项最终组合回归；提交 fca7813/229e9b2/649411e，证据见对应审查记录。
- P4.1已提交6204696，P4.Z已通过990项全量及49项最终API/SSE/合同回放与独立复核，证据见对应记录。
- P5.1/P5.2/P5.3/P5.Z完成，真实双目标交付、多交付入口与筛选保留已有证据；P5.Z提交c5e25bd。
- P6.1提交e2f5100，规模、全量1048/1048、浏览器与native跨端通过；P6.2提交fe0e9f8，文档80/80及入口同步通过，审查发现闭环。P6.Z组合81/81通过，独立阶段复核LGTM，阶段ready。
- 最新阶段状态统一见第12节：P7软件执行、已有workflow衔接及阶段门禁已完成，ready限公开源码支持范围；未推送合并发布。此前not_ready记录保留为历史。
