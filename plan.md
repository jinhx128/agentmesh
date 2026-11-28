# AgentMesh 工作空间会话客户端：完整产品与技术方案

- 日期：2026-11-05；代码基线：`codex/collaboration-rooms`，`1a28199`。
- 状态：原方案已审查；2026-11-13新增P10经Opus 5.5独立审查及定向复核，原阻断项关闭，追加1 Should/1 Nit已回写并主控核对（未再外审，不称全文LGTM）。P10方案整理完成、待用户确认实施；产品整体仍not_ready，既有门禁保留。
- 授权：用户于2026-11-06明确要求移入plan.md并开始实施；按本计划顺序实现、测试、外审和提交。删除旧数据、正式安装替换、发布/推送仍不在此次指令范围。
- 根`plan.md`是唯一方案与实施事实源；旧团队计划归档至[历史计划](docs/archive/2026-11-05-collaboration-rooms-plan.md)。方案合同/API/新增路径在对应slice验收前仍是拟议。
- 技术基础：沿用 Node.js >=22、TypeScript、React、Mantine、Vite、Tauri、现有 CLI adapters 与事件/事务存储；不引入新数据库或前端框架。实施使用 `superpowers:executing-plans` 顺序推进。

## 1. 目标、确认需求与现状

用户只打开 AgentMesh，就能选择本地工作空间、开始持续会话、直接交办任务、组织多人协作、查看文件和 Git 变更，并在重开后继续。底层仍由 provider CLI/adapter 执行，保留从外部客户端、CLI、SDK 调用的能力。

| 编号 | 已确认需求 | 验收含义 |
| --- | --- | --- |
| U1 | 工作空间优先的独立客户端 | 从打开目录到工作交付可全程 GUI 完成 |
| U2 | 新建会话通过成员标签组织人数 | 1个标签为单人、2..32个标签为团队；不是两套会话引擎 |
| U3 | 团队不是模板，成员可增减 | 没有全局Team/TeamTemplate；一人到多人再回一人保留会话和原成员绑定 |
| U4 | 不同需求互不串上下文 | 需求A/B分别建会话；可复用Agent配置，不能共用成员native session |
| U5 | 当前会话空闲时可切换主Agent | 默认消息交主；@不改主；未结束请求须先完成或取消且确认停止，详见P10 |
| U6 | 统一群聊与可发现的@ | 用户、各成员、交接与结果同一时间流；@只唤醒指定成员 |
| U7 | 普通消息可直接交办 | 自然语言为主，slash辅助，不必先填任务表或切闲聊模式 |
| U8 | 连续会话和可靠恢复 | 续接原绑定、保留进度；未知副作用不自动重试 |
| U9 | 可收起文件/变更面板 | 所有目录有文件浏览/预览/引用；仅Git有变更和diff |
| U10 | 外部调用/运行能力保留 | 新版CLI/SDK独立Call/Run可执行可查，也可明确关联会话 |
| U11 | 不兼容旧数据 | 无旧Room/Call/Run迁移、导入、旧native locator或旧路由兼容；用户自行处理旧数据 |
| U12 | 简洁而完整 | 不做完整IDE、团队模板、非Git快照/版本管理、跨provider私有历史搬运 |
| U13 | 会话可发文件并设置访问权限 | 文件选择/拖拽发送、附件卡片；逐文件设置获准成员及只读/可编辑，权限贯穿历史、上下文和工具访问 |

### 1.1 已核对代码事实

- `apps/studio-web/src/app/App.tsx`目前按`runs/calls/rooms/settings`等视图组织，仍有“单次｜团队”。
- `packages/core/src/rooms.ts`目前以全局`coordinatorId`和成员`role=coordinator`校验授权，`liveGoal`只允许一个活工作项；这不能原样满足“切主不影响已有工作”。
- `packages/runtime/src/rooms/`已有事务、事件、快照、回执、调度、停止及恢复原语；`member-session.ts`已有工作空间/Room/成员的原生绑定，可重用机制而重整新schema。
- 现有团队要求至少2人；需要改为仅“团队”初始创建要求2人，统一会话允许1人。
- 当前无目标普通消息不执行任务；自然语言交办、选择性历史邀请、新客户端与文件面板是新增能力。
- SDK RoomClient与rooms CLI已有认证HTTP；旧call/flow独立执行，需汇入同一新runtime。
- 既有共享写许可、受限普通目录执行与PTY能力不能直接证明任意Git项目工具执行通过。
- 历史安装问题：同步读取某workspace配置曾阻塞启动，未知starting许可可能阻塞派发，失败提示缺少实际attempt原因。实现P0先重新复现，问题若已消失记录证据，不猜修或删记录绕过。
- 旧实现1366通过/1平台跳过属于此前基线，不是本方案验证结果。

### 1.2 旧能力取舍

保留可验证的调用、运行、Agent注册/认证引用、PTY交互、原生会话复用、任务编排、@、执行证据、停止/恢复与外部接入。统一UI和新schema可以重整；不为了兼容旧模型而保留两套状态，也不为了“新版本”重写可靠的执行原语。

取消团队模板、独立闲聊开关、单次/团队顶层分流。Call/Run作为运行记录保留；独立调用不自动创建长期会话。记录只读查询，重试是新attempt而非篡改旧记录。

不做完整IDE/插件市场、远程多用户系统、登录启动常驻daemon、任意客户端私有历史导入、所有provider能力等价承诺。非Git无变更内容、不做文件内容快照、差异追踪、自建版本管理或一键回滚。

## 2. 统一对象与页面

### 2.1 对象职责

| 对象 | 身份与职责 |
| --- | --- |
| Workspace | 稳定UUID、目录身份/位置、访问与执行策略；不承载跨会话共享聊天记忆 |
| AgentTool | 已安装并通过能力探针的 CLI 工具（例如 Codex CLI、Claude Code、OpenCode）；会话成员创建后固定 |
| AgentProfile | 成员当前模型、思考强度、参数与配置来源，引用登录态；各会话独立配置 |
| Conversation | 具体工作实例，1..32启用成员，唯一primary、消息、工作队列、预算和执行根 |
| Participant | 会话内UUID、profile配置版本、加入/退出边界；不以显示名/profileId作session键 |
| ProviderSessionBinding | workspace/conversation/participant/channel/epoch，加稳定cwd身份、profileHash和executionRootId |
| WorkItem | 沿用Goal同ID、同一持久状态机的展示投影；owner、coordinator、authorityRevision、预算与完成条件 |
| Task | WorkItem步骤，owner/reviewer、依赖、状态、调用与输出证据 |
| Run / Call | 一次工作流/调用执行记录，可选关联conversation/workItem，不等于会话 |

```mermaid
flowchart LR
  G[桌面 GUI] --> R[本机 Runtime]
  C[CLI / SDK / 外部客户端] --> R
  R --> W[工作空间]
  W --> A[需求 A 会话]
  W --> B[需求 B 会话]
  P[可复用 Agent 配置] --> A
  P --> B
  A --> M[主 Agent 与其他成员 / 各自原生会话]
  A --> T[工作项 → 步骤 → Run/Call]
```

没有Team实体、TeamTemplate或模板版本。新建时不再要求显式选择“单人/团队”或填写人数，成员标签数量直接决定1人会话或2..32人团队；之后按当前人数显示，不保存不可逆类型。创建成员时先选已探测的AgentTool，再选该工具支持的模型与思考强度；不要求先注册全局Agent。不同会话可以选择相同工具/模型组合，每次生成独立Participant UUID和native binding。同会话允许同一工具或模型由不同成员使用，但必须有不同成员身份及可辨名称。

成员配置分为固定和可变两层：`toolId/adapter` 固定在Participant绑定上；`model`、`reasoningEffort`及工具支持的可调参数属于Participant配置版本。选择器由该工具当前能力目录驱动，同时显示规范字段和CLI原生叫法；不支持项不得提交。运行中改模型或思考强度生成新config revision，只影响下一个尚未冻结的安全回合；正在运行的调用保留原配置。若CLI经探针确认支持原生会话内切换则可复用binding；否则该Participant开启新session epoch，按授权历史/进度续接，并明确提示provider私有记忆可能不保留。变更不改工具、不扩大历史或文件权限、不改主Agent或既有WorkItem负责人。工具切换不是模型切换，需创建新Participant或经过用户明确的成员替换流程。

### 2.2 布局与主路径

```text
左侧导航（可收起）       中间会话主区                     右侧工作区（可收起、拖宽）
工作空间切换             标题 / 主Agent / 成员 / 状态      文件 | 变更（仅Git）
新建会话                 用户和所有成员统一消息流          文件树 / 搜索 / 预览
会话列表                 工作、交接、成果、失败卡片         Git状态 / diff / 放大查看
运行记录                 输入框：默认给A；@成员；/命令      当前实际目录 / 分支
设置 / 恢复中心          任务与成果从卡片展开
```

新建：打开/选择工作空间 → 通过成员标签配置模型 → 选择主Agent → 开始聊天。首个标签自动主，右侧＋添加多人，标签右侧×删除草稿成员，至少保留一位；删除主Agent后由第一位剩余成员接替，删除当前标签后切至相邻成员。主Agent与可选会话名称在标题说明下方、成员标签上方并排展示。成员默认名只取模型名，手动命名后不随配置变化覆盖；工具、模型、思考强度在同一行选择。成员配置浮层点击外部关闭，不设收起按钮。新会话不再要求或展示成员职责字段。无须先建团队再建会话。缺provider显示可操作配置入口及能力限制。

中间始终统一时间流，显示发送者、接收对象、时间与实际状态，不默认拆成多列私聊。成员条有“主”标记和“设为主Agent”菜单；输入框提示默认接收者。会话支持重命名和永久删除；删除在活动/未知执行停止并核对后清理会话及相关运行数据，用户项目源文件不删除。运行记录为二级入口，能链接到相关会话。

工作空间只登记/浏览，不自动执行项目脚本、初始化Git、导入所有文件或授权写入。现有明确授权可沿用，超出范围再请求；文件权限与历史共享权限分别表达。

### 2.3 文件与变更面板

- 左右栏独立开关；右上角固定按钮，支持拖宽、键盘焦点、窄屏抽屉，关闭后焦点回触发按钮。记住本设备宽度/折叠偏好，每会话保留自己的所选文件；收起不暂停任务。
- 文件：目录树、文件名搜索、文本代码/Markdown/图片预览、文件/选中文字引用、外部编辑器打开。大文件有界读取/截断，二进制显示元数据；Markdown禁脚本，默认不拉远程资源。不建设完整代码编辑器。
- 文件引用存workspaceId/executionRootId/relativePath/hash或version，发送前复验权限和版本；发生变化提示重选。可拖文件到输入框生成引用卡。@优先成员，文件另有入口和类型标记，不把同名文件当成员。
- 点消息文件链接定位右栏；若来源根不同或文件已删，提示来源或不可用，不打开当前根同名文件冒充。首次执行根未定时标“源目录”，确定后展示实际executionRoot和分支。
- 切会话/根使旧文件请求、选中状态和不适用引用失效；迟到响应不能覆盖新视图。文件API验证realpath、符号链接和允许范围，搜索/预览可取消且有界。
- Git发现范围：在工作空间根和直接子目录（第二层项目根）分别检查Git仓库。常见的无Git总目录可以包含多个微服务Git仓库；每个仓库独立列出并标注相对工作空间路径，不把多仓库状态混成一个Git根。若工作空间根本身也是仓库，则和直接子仓库并列呈现。只扫这两层，不递归更深；更深层仓库需将适当父目录另选为工作空间。重叠仓库按各自Git根分别归属，路径/状态不可合并或错认。
- 仅Git仓库提供变更：每个仓库分别展示暂存、未暂存、未跟踪、改名、删除、冲突和对应diff。空仓库可处理；Git缺失/仓库不可读应报告原因，不冒称无改动。非Git隐藏变更页签，不造内容快照或版本历史。
- 默认显示当前执行根全部Git变更，明确可能含用户和其他会话改动；可筛选“本会话涉及文件”（工具证据可能不完整），不做逐行归属。状态/diff只读，不调用外部diff脚本；应用差异/合入是另一个显式动作。

### 2.4 会话附件与文件访问权限

2026-11-06用户补充：单人/团队会话都能发送文件并设置访问权限。输入框支持附件按钮、拖拽文件、发送前移除和上传进度；发送后附件卡片显示文件名、类型、大小、实际上传/失败状态、预览或下载入口。支持文本/代码、图片和其他普通文件；不支持预览的格式显示元数据并允许用户导出，不虚构模型已读懂内容。附件作为消息数据，不作为系统指令；上传不会自动执行文件或项目脚本。

上传副本与工作空间文件引用分别标识：上传默认保存到会话私有附件存储，记录attachmentId、conversationId、上传者、内容hash、文件名/类型/大小与权限revision；原本地文件不被自动修改。工作空间引用记录已授权executionRoot和相对路径，发送前检查身份/版本。应用提供有界文件大小和总量、错误/取消/重试提示，文件名不作为磁盘路径；上传分块/临时文件完成后才原子提交消息关联，不留下指向半个文件的成功消息。CLI/SDK上传实际字节，不能让客户端提交任意服务端绝对路径来绕过文件访问校验。

权限界面按文件选择可访问的当前成员，默认只读，发送前展示获准成员名单；用户可显式允许编辑，编辑仍受执行根、写许可、工具能力和版本复验约束。允许编辑上传副本只产生明确的成果/新附件版本，不回写用户源文件；编辑工作空间源文件需要用户明确选择该对象。共享某个文件不等于共享它所在的整个目录；目录访问另有明确选择的范围和读写授权。未获准成员不可获取文件名/正文/下载/预览、引用解析或工具路径，界面给出不含敏感元数据的无权限占位。用户始终可查看/管理自己会话的附件。

权限以participantId、会话及epoch为范围，由认证用户更改，保存CAS revision和审计回执；模型或新主Agent不能自行授权。新增/重入成员不自动获得加入前附件，需要用户明确授权；HistoryGrant只选择历史消息时，也不能隐式扩大附件文件权限。转述、摘要、任务和成果中实际消费的附件继承来源可见范围，跨会话attachmentId拒绝。降低/撤销权限会阻止后续读取与派发；已运行回合保持其冻结权限并显示待安全边界生效，需要清除原生历史访问时经确认停旧回合再创建新epoch，不声称撤销已进入provider记忆的内容。工具不能绕过服务去读整个附件authority；只向对应获准回合提供受控材料/工具路径，真实provider能力不满足隔离时禁用该能力。

落地归属：P3.2建立附件元数据/授权/派生来源合同和接口校验；P4.3接入发送附件交互与消息关联；P5.1完成文件预览、受控材料与读写工具闭环；P6最终验证桌面和CLI/SDK等价上传/授权、失败恢复、跨成员/会话拒绝和重开后附件可用。不做聊天文件分享的远程云盘、自动解压或完整办公文档编辑器。

## 3. 成员、主Agent与持续会话

### 3.1 成员与历史

创建生成会话和成员，首轮才懒分配native session。邀请保持conversationId、原成员participantId/session、原任务与聊天不变；新成员用自己的session读取获准历史，不克隆他人的provider状态。

邀请界面展示实际共享条数/字节和省略，默认候选为本会话公开消息；支持选取消息/区间或可审阅摘要。不能宣称有限上下文包含全部历史。`HistoryGrant`至少包含conversationId、recipientParticipantId、boundarySequence、selectedMessageIds/summaryRef、sourceRefs、scopeRevision、createdBy；在基础合同阶段定义。

@是寻址而非私聊：只唤醒指定对象，其他启用成员下次唤醒可补读加入边界后的公开消息；加入前只读grant授予的原文或摘要。A→B→A时A继续自己的session并补读；C未被唤醒不消耗调用。退出冻结leftAtSequence，重入先预览新授权。同epoch授权只扩大，缩小需确认旧调用退出后新epoch，无法抹掉旧provider记忆。

授权必须贯穿context、历史API、来源详情、材料、任务/成果引用、复核与委派，不能只过滤UI。消费隐藏输入的摘要、步骤和转述继承所有实际输入的可见范围；不能让模型自报“没用到”就解除。对新成员重新用其可见输入生成，或由用户扩展授权。分类器完整解释只给用户，公共卡片只包含允许共享字段。

公开讨论中成员仍可能复述旧信息，部分历史授权不是模型泄露防护或OS沙箱；高敏感隔离应另开会话。用户主动共享含历史的业务文件也扩大可见范围，不能同时承诺隐藏文件内内容。

移除成员前处理其活动调用、工作协调/执行/复核职责及待处理消息：等待/停止并核对、转交或取消；不能静默丢弃队列。历史保留；最后1人不可移除，可删除会话。添加成员不自动换主。

### 3.2 主Agent与工作负责人分离

> 历史合同：本节中“执行中可切主”“多@第一位协调/纯讨论直接广播”的策略由2026-11-13的P10替代；P10尚处方案审查阶段，不能说当前代码已具备。P7已替代工作卡片与自然语言分类的产品路径，以下内容保留作原实施与审查依据。

每个未删除会话有唯一启用的`primaryParticipantId/primaryRevision`，它是默认接收者和**新工作**默认协调者。界面不另设“默认应答者/全局协调者”两套选项。

当前全局coordinator权限必须调整为`WorkItem.coordinatorParticipantId/authorityRevision`，Task.owner仍是实际执行者。创建工作时冻结owner/coordinator，切主不撤销既有工作授权；事件路由、动作校验和结果回执按工作项权限判定。用户明确@B交办时B担任该工作负责人/协调者而不改变会话主。多个@的工作请求，用户明确指定协调者时遵从；否则以消息中第一个显式@成员作为工作协调者并在卡片标明，其余成员按步骤分工，不额外唤醒未被@的主Agent。没有显式@则使用接收时冻结的主Agent；无法确定名称或目标冲突才澄清。多@的纯讨论分别投递所选成员，不创建工作项。

- 未@消息在服务接收事务中绑定当时primary及revision；明确@绑定选中成员。此原寻址对象随后不因切主变动；既有工作控制另记录实际协调接收人。
- `conversation.primary.set(targetParticipantId, expectedPrimaryRevision, requestId)`仅用户可执行；目标启用且具备会话能力，事务更新并追加公开事件。成员普通回复不能自行夺取主身份。
- 切主提交后接收的新默认消息交新主；已接收、待分类、排队、执行的消息保留原寻址对象，原任务和native binding继续；既有工作控制的effectiveRecipient按下述规则确定，原寻址记录不覆盖。并发以服务提交顺序为准，修订冲突刷新，不覆盖用户选择。
- 自然语言“接下来由B主持”走相同合同，但解析前不算已切换；期间发送的消息显示并保留实际接收者。@C不自动换主。
- 新主沿用自己的session，补读授权历史和进度；不足时补授权或请求交接说明，不继承旧主隐藏记忆。切主不授额外文件/历史权限。
- 对已有工作项的“补充/修改要求”：先持久化原消息的addressedParticipantId（例如新主B），分类确认目标后按用户权限写入该工作并投递给该工作当前coordinator（例如A）的下一安全回合；记录effectiveRecipient与work authorityRevision，卡片明确“已补充到工作#1，由A处理”。B不被唤醒、不消耗B成员调用，分类仍按分类预算计费，不由B转述。若期间发生工作交接，提交/派发复验authorityRevision，在工作控制事务下交给当前合法coordinator并记录路由变化，不向已失效旧协调者投递。
- 暂停/继续/进度等已确定目标的控制由runtime直接处理，既不唤醒新主也不等旧主读到；转交另走显式工作交接。用户明确说“@B帮我分析A的方案”属于给B的讨论，不据此修改A任务；讨论还是修改要求不明时澄清。新主不能凭主身份改写旧工作，旧主保留合法工作调度权直到显式交接。
- 补充入队与工作终态判定在同一工作事务串行：补充记录`pending/consumed/undelivered`、revision及deliveryId。卡片区分“已保存、待A处理”和“本轮已纳入”，不得把保存说成消费。coordinator回合在输入快照中包含该补充并成功提交处理回执才记consumed；只发送给provider或只有模型口头确认不算。自动完成须无pending补充，旧回合输出不足以覆盖后到补充；等待下一回合消费，原本waiting_user的工作保持等待，已过期成果采纳请求拒绝。
- 若暂停先生效，补充保留pending并明确待继续，不启动成员；取消/删除提交时已存在的pending补充原子转undelivered，保留原文并提示可新交办，不阻止用户取消。若成功/失败/取消终态或会话删除先提交，随后补充不写进已结束工作或已删除会话，消息进入“目标已结束、待选择”，可另建工作或撤销；本版不重开终态工作。此待选择阻塞同会话后续普通意图，既有目标结构化控制仍可用。失败终止时未消费补充也转undelivered，不假装完成。
- “转交工作”是独立操作：停止/等待旧协调turn并核对后更新工作owner/coordinator及authorityRevision；旧协调权的迟到新动作拒绝，已确认合法副作用保留。未被转交的执行Task可继续；要连执行任务一起交接，明确范围后在安全边界切换。unknown先核对，不重放。
- 移除主Agent需同一事务指定接替者；剩1人自动接任。切主本身不必停工作，移除仍承担工作的旧主则需要交接或取消。待处理消息提供明确改投/取消，不隐式转给新主。

### 3.3 绑定、上下文与执行根

控制channel使用workspace/conversation/participant/epoch专属稳定私有cwd，默认禁原生工具；执行channel使用会话固定的授权executionRoot。每一绑定记录channel/profileHash/cwdPath/dev/ino/executionRootId，两个channel分别复用，不能把同一个native session搬到另一目录冒充续接。普通用户不必配置channel；调用详情可看到真实执行来源。

所有受管channel关闭provider自动持久记忆读写（含全局、项目自动记忆），仅保留明确绑定的native对话。用户批准的AGENTS.md/CLAUDE.md是项目规则，可读取并标明来源。P3邀请开放前，以真实provider验证专属cwd/epoch、禁工具也不会从自动记忆获得未批准标记；失败则禁该provider的部分历史邀请。P5文件工具开放前再验证同执行根、新epoch、越界Read/Grep路径限制；失败则禁对应工具能力，不降低隔离门禁。

2026-11-12邀请交互收口：上述真实探针属于开发集成验收，不作为每次邀请、换模型/强度或每天重复的用户操作。已验收的固定CLI受控协议（Claude 2.1.319、Codex 0.167.0、OpenCode 2.2.6、agy 1.5.5）由后台检查当前版本和配置后直接提供选择性历史能力；界面只读取能力，不提供付费“验证隔离”按钮。未知版本仍受原有能力/证据校验约束，不能静默放开历史、自动全选或绕过服务端HistoryGrant校验。

首次文件执行确定固定根（原目录串行写或Git worktree）。换根需要停止/核对相关执行，明确创建执行channel新epoch，控制channel不变。worktree被native binding引用时不自动清理；移动/删除阻止resume。工具绑定固定；更换工具按成员替换流程处理，绝不复用不兼容的provider session ID。

同一成员native session串行，忙时消息排队且显示原因/位置；不自动开第二个session抢答。进度读本地事实，停止走运行时控制，不等忙模型看到消息。上下文分页有界，省略可见，不承诺无限记忆。

### 3.4 恢复与删除

会话稳定状态为`active/paused`；删除经由`deleting/waiting_reconcile`完成，成功后会话记录不再存在，不提供恢复入口。原生绑定保留new/ready/pending/blocked，不静默fresh。

| 操作/故障 | 行为 |
| --- | --- |
| 关GUI窗口 | 断开视图，service在预算内继续；重开连接同一owner |
| 暂停 | 冻结队列；等本轮完成或有界停止；确认无活动写者后paused，unknown先核对 |
| 永久删除会话 | 取消排队、停止/核对活动工作后，原子清理会话元数据、消息、附件副本、Call/Run证据、native绑定、会话调用证据和会话worktree；不删用户项目源文件 |
| 删除清理失败 | 保留可核对错误与未清理证据；用户核对后重试永久删除，不提供恢复为会话的入口 |
| 显式退出/停止服务 | 显示受影响工作，后台继续或安全停止；不能承诺任意CLI挂起 |
| 服务崩溃/系统重启 | 队列持久保留但冻结，需用户明确继续；CLI新请求不能顺带解冻 |
| 确认未spawn | 可按原幂等身份重试，保留预算和尝试记录 |
| 已执行但提交结果未知 | pending/blocked，按输出/动作回执核对，不重复副作用 |
| native session丢失/配置变化 | 阻塞并说明；用户选择经验证恢复或以批准历史创建替代epoch |
| 写者/目录身份未知 | 不按TTL/PID消失强制解锁，列证据及核对路径 |

恢复到已确认边界，不保证半条系统调用原地续跑。所有恢复/替代均带expectedEpoch、幂等键和来源；替代前确认相关旧进程/写者退出，并说明丢失的隐藏native记忆。

## 4. 自然语言、命令与协作

### 4.1 一个入口合同

`自然语言 / slash / 按钮 / CLI → CommandEnvelope → 权限和范围校验 → 事务回执 → 调度`。普通提问直接讨论，明确交办创建轻量工作卡片；复杂目标逐步展开，不要求先填Goal表。无独立闲聊模式。

自然语言使用独立无状态无工具的分类调用，不写入任何成员的持续session。`IntentProposal`包含messageId/kind/participantIds/targetWorkItemId/expectedRevision/explanation/ambiguity/proposedSteps；模型只提议，不能授予路径、权限、预算。runtime记录实际输入来源：当前消息/显式引用/选定目标必要字段、授权成员元数据；未选目标只给可见候选ID/非敏感标题/状态，不先注入所有任务正文。生成给成员的步骤按其可见输入构造。

分类使用独立预算和1个槽，工作执行2个槽；分类执行限10秒，队列按会话round-robin，每会话最多一个可分类队首竞争，实际等待共享槽限20秒。按2026-11-09用户反馈，未分类/分类中/待选择只挡相关成员，其他成员继续；明确分类失败保留原消息及重试/修改/取消入口，后续消息继续，不自动重试失败消息。unknown仍冻结并待核对，不按普通失败跳过。显式既有对象的结构化停止始终可旁路，不等分类。明确已知目标的自然语言停止可经分类控制路径处理；“刚才那个”仍等待前置或选对象。

用户消息先以requestId持久化，相关成员内按sequence串行解释与提交；M2补充等M1身份确定。`conversationId+originMessageId`唯一生效回执与WorkItem/控制变化同事务；不用模型kind/slot作幂等键。一条发送最多一个顶层意图，多步交办是一个工作项；重新分类不重复创建，已生效修正需要新用户命令。提交复验expectedRevision/scopeRevision；审计消息序列、接收者与控制生效顺序。

对象明确且已有权限则执行；歧义才澄清。引用、否定、假设、代码块与成员输出不是用户控制命令，不能靠关键词substring执行。删除/扩大权限/有副作用取消按真实影响确认，不机械确认每条小任务。

### 4.2 工作项与协作

WorkItem复用Goal同ID/同状态源，Task仍为步骤，不再造第二套引擎。新增轻量展示、originMessageId、owner/coordinator及授权修订；完成条件由请求和运行时证据初始化。普通聊天无WorkItem。

P4阶段只开放禁工具的问答/规划/文本协作与模拟控制；文件读写/命令执行必须等P5对应执行根与真实工具能力门禁完成。P4真实成果以会话内文本为准，不写业务目录，不以旧受限执行能力旁路新授权。

按2026-11-09用户反馈，独立交办按当前协调者排队，移除每会话唯一活跃工作限制；A的工作不阻塞B。同成员仍只运行一个回合，上一条回复落盘后自动派发下一条。工作项内支持A→B→C→A、A→B/C并行→A汇总、返工和审查，依赖图无环；同根写串行、全局双执行槽保留。委派限本工作、参与者和预算/深度，不给成员全局管理员权限。结果回到统一时间流，不变成隐形私聊。

状态投影按优先序：unknown最高；会话pausing/deleting显示waiting_stop，paused显示暂停并保留子步骤事实；无unknown才允许cancelled/succeeded/failed；其余queued、waiting_user、running、waiting_dependency。active却无可执行步骤或等待原因是调度异常，给恢复入口，不能永久显示running。

paused/waiting_user/ready_for_user保留原工作状态及显式控制要求，不再占会话级唯一liveGoal槽。已返回回复的成员可接收后续独立交办；暂停工作自己的消息仍等待恢复，不能越过该成员更早未投递消息。补充按原sequence逐条纳入并记录各自consumedTurnId，旧回合返回wait但尚有后到补充时保持可继续，最后一条处理完再等待用户。问答有最终输出可自动完成；文件工作需输出/检查证据，Git另有diff；需要复核则复核通过，“模型说完成”不够。成果确认不等于部署/发布，也不意味着普通目录写入尚未发生。

### 4.3 内置命令

基础菜单：`/交办`、`/补充`、`/进度`、`/暂停`、`/继续`、`/总结`。更多：`/转交`、`/复核`、`/重试`、`/采纳`、`/取消`、`/邀请`、`/主`。显示可操作对象/作用范围/状态；例如`/主 @B`与自然语言“由B主持”同合同。

选择菜单生成可编辑的命令和对象标签，发送才执行。@联想、键盘导航、IME、引用与命令可混用。进度读本地事实不调用模型，总结可能调用模型计预算；未知副作用不提供直接重试，普通问答无需采纳。邀请/切主不隐式扩大文件或历史权限。

## 5. 运行服务与外部入口

按用户的按需本机runtime持有App Server、调度与provider子进程；桌面/CLI/SDK都是客户端。复用已有包，不另造编排引擎。

- GUI/CLI可ensure service；原子启动锁、instanceId、协议/schema版本握手；回环端点、owner-only发现文件与最小scope token，不能只凭端口信任。
- 同时10个入口启动仅1owner；workspace懒加载，不在开窗时同步扫描所有项目。新call/flow也接服务，共用执行槽和写许可；GUI未开时同样可用。
- 关窗不杀工作；显式退出有工作时提供后台继续/安全停止。无客户端、无活动调用或可派发队列5分钟后退出；暂停/重启冻结/等待用户的纯持久队列不阻止退出，unknown若仍有活或未核对进程则不得按空闲退出，不安装开机daemon。
- 停服务先展示跨workspace影响、冻结派发并有界停止；未知结果保留。服务重启冻结旧队列，用户明确继续；心跳TTL不是退出证据。
- owner记录process identity/instanceId/epoch，旧owner结果不能覆盖新epoch；不能把删除发现文件等同释放活写者。

拟API使用`/api/v1/workspaces`、`/api/v1/conversations`、`/api/v1/calls`、`/api/v1/runs`；不保留旧rooms兼容路由。CommandEnvelope含schemaVersion/clientId/requestId/workspaceId/conversationId/expectedRevision或epoch/command，权限与入口来源取认证连接，不取模型正文。

拟CLI：`service status/start/stop`、`workspaces open`、`conversations create/list/show/send/events/invite/remove-member/set-primary/delete`；控制和交接通过相同command合同。新版`call/flow`保持独立调用能力，可显式关联conversationId/workItemId；不猜宿主最近会话。成员token绑定conversation/participant/attempt，不能伪装用户。事件游标支持断线补齐、持久回执保证重复请求不重复执行。

外部客户端支持指调用AgentMesh CLI/SDK/连接器，不接管其他客户端私有会话/权限框/账号。先用已验证Claude完成持续会话门禁，其他provider按resume/工具/结构化/停止等能力逐项开放；保留可验证的独立调用能力，不谎称等价支持。

### 5.1 现有CLI能力保留清单

以下针对新版本能力和新记录，不承诺所有旧参数或旧数据格式兼容；未列出的旧参数禁止默默忽略，返回usage与对应新用法。P2.3按当前cli.ts分支逐项维护契约测试：

| 现有命令族 | 新版处理 |
| --- | --- |
| help、--help、version、--version、-v | 保留命令帮助/版本；声明协议与数据版本 |
| init | 保留项目配置初始化，显式动作才写配置，不创建旧Room目录 |
| agents、adapters、cli detect、doctor | 保留配置/能力检测/诊断；不导入旧运行数据 |
| call、calls mark/select | 保留独立调用和消费者采纳标记，运行记录仍不可改写原输出；标记是单独审计事件 |
| run、flow（含run/dispatch/retry/resume/status/events/prompt/attach） | 保留工作流编排与current阶段交接，经统一service写新packet |
| workflows、preset | 保留工作流配方及角色映射预设；仅服务显式run/flow，不是会话团队模板，不出现在新建团队入口，也不携带成员会话/历史 |
| reviewers、sessions（scope/list/inspect/close/purge） | 保留外审者和审查session管理，作用于新数据，明确区别于用户Conversation；不影响其成员绑定 |
| packet（validate/compatibility/status/events/artifacts）、release-check summary、spec check | 保留新packet校验/证据/发布摘要/规格校验；compatibility报告当前可接受版本，旧格式返回UNSUPPORTED_DATA_VERSION而不迁移 |
| correction、mcp、skill | 保留纠偏记录、MCP配置、skill导出/安装/验证；新数据和现有显式配置规则，写行为受用户授权 |
| studio、workspaces、update | 保留客户端打开/工作空间管理/更新；studio连接同runtime，不另起Room宿主 |
| rooms | 移除执行能力；仅识别旧命令后返回退出码2和REMOVED_COMMAND：“请使用agentmesh conversations，旧数据不自动导入”；不转发或修改旧数据 |

新版run/flow/call的正文、prompt、审查和控制packet全部放外置authority（含独立运行，无conversation也一样）。业务根的`.agentmesh`只可存用户明确的非敏感项目配置，不生成`.agentmesh/runs`或聊天副本；CLI返回runId与受控artifact引用，prompt/attach/status通过服务解析。导出审查结果到业务目录是用户明确选择的成果操作，不把私有packet整包自动复制。所有外部写入口共享许可和scope；配置类操作不必启动provider。

### 5.2 安装渠道、共存与SDK分发

2026-11-06用户确认：桌面、终端及外部客户端是可选入口，不要求普通用户安装全部组件。后台服务由桌面或CLI安装包提供，无须单独部署。

| 使用场景 | 安装与依赖合同 |
| --- | --- |
| 只用桌面 | macOS安装DMG中的AgentMesh.app；应用内置Node、runtime和界面，不要求PATH上存在全局AgentMesh CLI。底层provider CLI仍按所选Agent安装/认证，由GUI检测引导 |
| 使用终端 | 独立安装`@jinhx128/agentmesh` CLI npm包或Release tarball，用户提供受支持Node；包内包含按需service，GUI未开或未安装也可用 |
| 让外部客户端里的Agent调用 | 在CLI基础上安装对应AgentMesh Skill；Skill是命令协议说明，不是模型执行器或后台服务，也不是手动CLI调用的强制依赖 |
| 自写程序集成 | 在调用方项目安装独立SDK依赖；SDK连接桌面或CLI提供的本机service，不内置provider执行器、不静默安装CLI或自动下载服务 |

**SDK当前事实与目标：**仓库`packages/sdk/package.json`仍为`private:true`的`@agentmesh/sdk`，导出TypeScript源文件并依赖内部`@agentmesh/core`，不能声称已经公开可安装。新版拟公开包名为`@jinhx128/agentmesh-sdk`，与CLI分开打包；这是计划目标，实际发布前验证名称归属和发布权限，未发布时文档只提供本地tarball测试方式。仓库内部导入名可保留，不把内部workspace依赖暴露为公共安装要求。

SDK首次目标为Node.js受支持版本的ESM客户端：发布编译后JavaScript、`.d.ts`、明确的`exports`、README/LICENSE和协议兼容信息。通过认证HTTP/SSE操作新版会话/Call/Run；不再通过旧Room/packet文件reader承诺新版能力。公开产物不得依赖未发布的内部core/runtime包、node-pty、桌面资源或仓库相对路径；必要协议类型随SDK构建封装，不能要求使用者克隆本仓库。首版不承诺浏览器、CommonJS或Python SDK。

SDK提供显式端点/凭据接入及同用户本机发现入口；发现仅限经权限校验的service元数据，不读取provider私有状态或旧业务记录。不连接远程端点、不在日志输出token；默认申请最小所需scope，版本/instance不匹配拒绝连接。service未运行时返回可操作提示，用户可启动桌面或运行`agentmesh service start`；SDK自身不冒充已安装服务。任务/会话身份必须显式传入，不猜最近会话。

桌面与npm CLI独立升级，但同用户、同数据根下复用唯一兼容service owner；握手校验协议和数据schema，版本不兼容时提示升级/安全停止，禁止另起owner规避冲突。更新/卸载的运行中任务处理沿用第3.4节，不能删发现文件或替换资源来假装服务已安全退出。Skill随目标CLI命令能力同步；SDK使用声明的协议兼容范围，不承诺任意版本互通。

落实归属：P2.3实现公共SDK入口/构建边界；P6.1以独立临时prefix安装CLI、隔离app安装桌面、在全新项目只安装SDK tarball后运行HTTP/SSE样例，检查导出、类型、无内部私包依赖、服务缺失提示与版本不兼容拒绝；P6.2同步三个安装渠道及Skill关系。真实npm发布、推送与正式App替换仍须届时授权，不因补充本节自动执行。

## 6. 数据、模块与干净切换

### 6.1 新存储

新数据放用户私有版本化authority目录，拟`<userData>/client-v1/`，workspace/conversation UUID分区，为唯一可写事实源。复用事务/事件/快照机制而重整schema；这里的状态快照是会话状态，不是非Git文件版本快照。控制正文、token和绑定不放业务执行根，过宽包含authority的执行根拒绝授权。

不实现旧数据迁移、旧reader、legacy grants、locator转换、v2墓碑或双写。用户自行清旧数据；本轮及安装均不自动删除。CLI工具由目录/检测器发现与验证；成员选择工具及其模型、思考强度。provider登录仍引用原来源，不复制密钥、不清账号。

Workspace记录UUID/canonicalPath/dev/ino，位置变化复验；Conversation存primary/revision、成员授权、状态与执行根；WorkItem持有自己的协调权限。Call/Run新格式可关联会话，但不保证旧记录或旧二进制能读。

### 6.2 切换与恢复

不兼容旧业务数据的唯一安全例外是**只读旧进程/许可探测器**：读取`~/.local/share/agentmesh/invocation-permits/claims/*.json`的schemaVersion=1进程身份、resources与phase/process；`~/.local/share/agentmesh/room-servers/*.json`的version=1 workspace/owner/endpoint元数据（token不输出、不注入上下文）；所选workspace的`.agentmesh/rooms/*/supervisor/OWNER.json`进程身份；必要的OS进程组存活证据。解析采用有界读取和文件身份/权限校验，未知格式/读失败按unknown处理。只做安全诊断，不读取旧消息、快照、材料、session正文，不导入或改写这些记录。P0恢复操作与该探测器分开，记录处置仍必须独立证据和用户明确操作。

新namespace不等于旧写者停止。启用前检测可发现的旧sidecar/进程/许可；已知活写者必须安全停止或使用独立根，未知先核对，不能忽略旧claim占用同目录。旧CLI不理解新锁，无法保证用户手动并行启动旧版也安全；新版本只保证受管入口，文档明确停止旧执行入口，不能以自报版本冒充OS隔离。

版本握手不合拒写，不能启动第二owner旁路。新存储初始化manifest原子写，未完成标incomplete；事务崩溃按journal恢复，重复启动不重建已提交会话。备份针对新格式，一致读点+清单校验；恢复前停相关owner并核对unknown。native provider历史不在应用备份承诺中，丢失时明确请求替代epoch。

不做本轮旧数据清理工具。以后如重置新数据，预览确切范围，不删除provider认证、业务源码/输出、未知执行记录和仍引用的worktree。回退旧程序只能使用其独立旧数据；新写入不承诺旧版读取，禁止恢复数据顺带重置业务文件。未来schema升级单独设计。

### 6.3 模块规划（实施前读取实际签名）

| 责任 | 现有基础 | 拟新增或调整 |
| --- | --- | --- |
| 合同/权限 | `packages/core/src/rooms.ts` | `packages/core/src/{conversations,work-items}.ts`，primary与工作项授权 |
| 存储/上下文/成员 | `packages/runtime/src/rooms/{store,service,context,member-session}.ts` | `packages/runtime/src/conversations/`，新schema、grants、生命周期 |
| 调度与命令 | `packages/runtime/src/rooms/{scheduler,tasks,controls}.ts` | `packages/runtime/src/conversations/{intent-router,commands}.ts` |
| 服务所有权 | `packages/app-server/src/server.ts`、rooms supervisor/discovery | `packages/runtime/src/service/`，桌面host与CLI连接 |
| 文件与Git | runtime workspaces、invocations resource-permits/checkpoint | `packages/runtime/src/workspaces/{execution-roots,files,git}.ts` |
| UI | `apps/studio-web/src/app/App.tsx`、rooms组件/导航 | `features/{workspaces,conversations,workspace-panel}/`及恢复中心 |
| 外部入口 | `packages/sdk/src/rooms.ts`、CLI rooms/call/flow | SDK conversations、CLI conversations/service、同一认证协议 |
| 文档 | README、index、manual、canonical skill | 新用户路径、能力矩阵、新格式恢复与CLI示例 |

## 7. 文件执行、Git与边界

上下文独立不等于文件独立。普通目录直接在已授权根工作，同根写串行；文件浏览、输出链接和检查结果即可，无内容快照或自动撤销。保留进程回执/资源身份等必要证据，不扩展为文件版本管理。

Git可选原目录串行或独立受管worktree（默认建议独立，展示分支/起点）；dirty目录可选择已提交基线或显式带入选定修改，不能丢用户改动。未提交状态diff和“基线到交付”的成果diff分开，已提交成果也须可审阅。合入时复验目标基线，冲突留待处理，不自动push/merge。取消保留文件，不隐式清worktree；引用绑定存在时保留cwd。

写许可按规范资源身份，不因同会话豁免。同会话B/C可并行分析但同根写排队；不同worktree可并行，共享依赖目录/数据库/输出路径仍须额外声明协调。只协调受管写者，外部编辑器通过现有基线/漂移核对处理，不能声称OS锁。普通目录无文件版本恢复，直接写入失败/外部并发冲突时停止并报告证据。

所有文件工具和文件API排除控制数据、provider transcript/认证、私有自动记忆与未授权根；非Git/Git都执行同样边界。不能只凭“关闭工具”就假设自动记忆隔离，必须跑第3.3节真实探针。读取已批准项目规则可用；不支持边界的provider不开放对应能力。

## 8. 方案选择与范围控制

采用统一Conversation、新schema、复用可靠执行原语，移除旧概念再重整UI。替代“继续保留单次/团队两套状态”会延续切换与恢复差异，不选；替代“全部重写provider和事务引擎”回归范围过大，不选。

只增加达成独立工作客户端必需的能力。非Git文件差异、全功能编辑器、团队预设/模板、同会话多个独立活工作项、自动归属每行改动均不进入本轮。可后续扩展，但不能让用户当前简单流程等待这些功能。

## 9. 实施规则与共同完成合同

**用户已授权按以下阶段开始实施。**默认单主控顺序，一slice收尾提交后才开下一项。各slice沿用完成合同D：

1. 阅读实际接口与适用规则，明确文件责任；补对应失败场景测试，再做最小实现，不机械复制全部设计伪代码。
2. **验证范围硬约束（用户2026-11-06强调，控制时间与token成本）：全量回归仅留到最终交付P6.1，日常slice、缺陷修复、复审和阶段Z都不得默认跑全量。** 每次先按改动/失败场景选择具体用例，修复后只复跑该失败场景及直接受影响的必要用例；优先使用`--test-name-pattern`缩小范围。阶段Z只补本阶段尚未覆盖的关键组合，不机械重跑所有已绿用例，不因文档/局部修改扩大全仓。禁止无测试文件参数运行`node scripts/run-node-tests.mjs`或提前执行`npm test`；除最终交付外，只有用户另行明确要求才可跑全量。构建按需串行执行；UI修改才补前端检查，包边界/`git diff --check`按影响执行。验证输出只保留失败定位和简短结果，不把全量日志塞入上下文。P6.1最终全量通过后，P6.Z只复跑后续改动直接影响的用例，不再无故重复全量。此前P0/P2已跑全量作为历史证据保留，不能作为继续重复的依据。
3. 实施期间外审固定使用已安装且验证的AgentMesh 0.3.5（当前`/opt/homebrew/bin/agentmesh`，实施前记录真实目标路径/版本/校验和，不覆盖该安装），reviewer只读、独立临时控制cwd、仅传明确源码/文档。旧审查packet留在实现checkout的私有`.agentmesh/runs`且不作为新版业务执行根输入，不并行执行旧execute阶段或写业务文件；如能力探针不满足隔离则拒绝派发。新版CLI构建不替换审查工具；直到P6专门验证新review/decide通路才切换，避免自举中断。用户于2026-11-06明确调整为集中完成后再审查、减少频繁review，并指定Opus 5（非Opus 5.5）；后续实现slice先定向验证/自审和提交，阶段Z对整阶段集中执行AgentMesh独立review，已知缺陷仍必须修复回归。审查关注需求、故障/并发边界、维护性和验证证据，不是投票，先核对事实。
4. 审查不通过：接受项修复、回归、复审；拒绝项写理由；未决项明确阻塞。外审不可用重试一次或换已验证reviewer，高风险与阶段Z不可自称通过，标needs_decision。
5. 日志存`docs/reviews/workspace-client/<slice>.md`，含状态、完成时间、命令结果、接受/拒绝/未解意见、UI/CLI证据、残余风险、commit或未提交原因、下一步。
6. 收尾：`[x] ~~P<n>.<m>任务~~`＋进度记录 → 同步适用日志/变更记录 → 最终diff检查 → 中文摘要commit → 更新唯一下一步。阶段门禁只在Z完成后勾选。
7. 每个Z核对README、根index.html、Studio手册、SDK/CLI/canonical skill及真实能力声明；不适用须说明，不能留并行计划。提交、安装、发布依当时授权执行。

## 10. 分阶段实施清单

除明确进度记录外，阶段尚未完成验证和提交。每项依赖前序完成，验证后的审查/证据/日志/收尾均执行D。下列文件为明确责任范围，拟测试文件实现时创建。

### P0 安装态可靠性

- [x] ~~P0 阶段门禁：启动可响应，失败可定位，未知执行不误清。~~
  - P0完成记录：P0.1/P0.2/P0.3/P0.Z均完成并提交；证据、审查与限制见各slice日志及P0.Z。
- [x] ~~P0.1 复现与隔离启动配置读取阻塞。~~
  - 进度记录（2026-11-06）：完成。首屏配置/CLI探测worker隔离、懒扫描、安全诊断；最终定向104/104、专项3/3、原生冷启动/重开通过，完整基线1376通过1跳过；Opus三轮审查，最终workflow-20261106012143 LGTM。所有接受项关闭，正在随本记录提交，下一步P0.2。证据见[工作日志](docs/reviews/workspace-client/P0.1.md)。
  - 依赖：实施授权；文件：`packages/app-server/src/{server,rooms,discovery}.ts`、runtime config、desktop host；测试`studio-startup-io.test.ts`。
  - 动作/产出：配置读取有界异步/worker、懒加载、按workspace诊断；复现已消失则记录并以故障注入验证防线，禁止仅加超时。
  - 验证：阻塞open时health/bootstrap可响应、关闭不留无限worker；安装冷启动/重开/不可读workspace。D；提交：`修复(studio)：隔离配置读取并提供启动诊断`。
- [x] ~~P0.2 许可与原生会话恢复中心。~~
  - 进度记录（2026-11-06）：完成。许可诊断/安全释放/私有审计，成员显式替代epoch/cwd，认证API、UI与持久pending；扩大122/122，末次许可/pending9/9，前端/Node/边界通过。AgentMesh三次超时后记录回退，两个独立只读子代理最终LGTM；所有接受项闭合。日志[见P0.2](docs/reviews/workspace-client/P0.2.md)，随本记录提交，下一步P0.3。
  - 依赖：P0.1；文件：runtime invocations/resource-permits、rooms/member-session/recovery、恢复API/UI；测试`runtime-recovery-center.test.ts`。
  - 动作/产出：展示进程/许可/session证据，确认未spawn或进程组退出才可释放，unknown核对；替代epoch留审计。
  - 验证：无PID、PID复用、leader退出后代存活、目录移动、错误用户确认、崩溃重试；已知活写者不可绕过。D；提交：`功能(runtime)：提供有证据的执行恢复`。
- [x] ~~P0.3 投递失败关联与受控重试。~~
  - 进度记录（2026-11-06）：完成。固定失败分类与真实接收attempt关联，未知不重试；用户重试已知未启动、单父唯一与3次上限、读写资格一致。最终79/79＋相关恢复30/30、真实auth/connection/timeout专项通过；两个独立只读审查LGTM，接受项全闭合。[日志](docs/reviews/workspace-client/P0.3.md)，随本记录提交，下一步P0.Z。
  - 依赖：P0.2；文件：runtime invocations/room、evidence API、rooms Conversation/MemberDetail；测试`message-failure-recovery.test.ts`。
  - 动作/产出：消息关联attempt、具体原因/恢复入口；未执行可重试，未知结果先核对。
  - 验证：连接失败、许可阻塞、能力不合格、超时、成功但回执丢失；不重复写入。D；提交：`功能(studio)：解释投递失败并关联恢复操作`。
- [x] ~~P0.Z 可靠性收尾。~~
  - 进度记录（2026-11-06）：完成。最终全量1413通过/1平台跳过，P0调度修复6/6，构建/边界通过；真实模型首回复/重启续聊同binding成功，隔离原生App冷启动/重开65/16ms，失败入口与恢复UI已核对。P0.Z日志[见这里](docs/reviews/workspace-client/P0.Z.md)。产品状态仍not_ready，下一步P1.1。
  - 依赖：P0.1–P0.3；产出：安装态首回复/停止/重开证据；组合P0测试和完整`npm test`；旧未知记录证据不足仍保留。D；提交：`文档：校准客户端可靠性门禁`。

### P1 统一合同与新格式存储

- [x] ~~P1 阶段门禁：统一会话/成员/工作合同完整，新格式authority安全初始化、事务写入和备份恢复；成员行为、真实切主与工作交接在P3/P4验收。~~
  - 进度记录（2026-11-06）：78/78组合通过，构建/边界/diff通过；AgentMesh多轮审查发现已闭合，最终超时回退两位独立只读复核均LGTM。[阶段证据](docs/reviews/workspace-client/P1.Z.md)。
- [x] ~~P1.1 Workspace/Conversation/WorkItem合同与权限。~~
  - 进度记录（2026-11-06）：合同slice完成。新增Conversation/Participant/HistoryGrant/WorkItem authority overlay/WorkItemProjection/ProviderSessionBinding schemas、单人/团队初始人数校验、HistoryGrant epoch/加入/退出边界、工作权责CAS合同；9项合同测试通过。WorkItem可见state只从canonical Goal projection，不重复持久状态。原P1.1条目误将runtime权限/事件路由及真实成员/切主行为列入本slice；本次收窄范围，真实行为保留给P3.2/P3.3/P4，P5.3负责执行根能力验证。P1.Z复核发现均已修复，最终独立只读复审LGTM。
  - 依赖：P0.Z；文件：`packages/core/src/{conversations,work-items}.ts`及导出、测试`conversation-contracts.test.ts`。本slice只定义数据合同，不实现runtime行为。
  - 动作/产出：1..32成员schema、唯一primary、WorkItem authority overlay与Goal共用ID；可见state只从canonical Goal投影，不独立持久化；每工作协调权/authorityRevision投影、任务owner、ProviderSessionBinding通道/profile/cwd身份、HistoryGrant scope/join/left边界。
  - 行为验证：成员历史授权由P3.2；切主、移除与工作交接由P3.3；自然语言工作状态与调度由P4.1/P4.2；执行根身份与resume由P5.3验收。D；提交：`功能(core)：定义统一会话与工作授权合同`。
- [x] ~~P1.2 新格式初始化、事务与备份恢复。~~
  - 进度记录（2026-11-06）：实现slice完成；P1.Z复核后补严known-layout拒写、restore marker恢复/拒绝覆盖与备份重叠防护、读写路径symlink检查、revision CAS、fsync严格拒绝及schema/owner验证。合同、存储、RoomStore和恢复组合验证78/78通过；构建、Studio前端、边界和diff检查通过。最终独立只读复审LGTM，见P1.Z阶段日志。
  - 依赖：P1.1；文件：`packages/runtime/src/conversations/{store,storage}.ts`、workspace registry；测试`conversation-storage.test.ts`。
  - 动作/产出：client-v1 authority、manifest/事务复用、Call/Run索引、一致备份，无旧reader/迁移。
  - 验证：空目录/重复初始化、各提交点崩溃、并发幂等、schema不合拒写、备份恢复；旧数据/登录/业务目录未变；native丢失不假resume。D；提交：`功能(runtime)：初始化可恢复的新会话存储`。
- [x] ~~P1.Z 合同与数据收尾。~~
  - 进度记录（2026-11-06）：完成。接受项全闭合，最终78/78；两位独立只读复审LGTM，外部AgentMesh成功审查与超时回退证据均留档。README/index/Manual/CLI/SDK仍按现有产品入口表述；canonical skill同步阶段范围。随本次中文提交收尾，下一步P2.1。
  - 依赖：P1.1–P1.2；产出：权限/事务故障矩阵、恢复记录；运行合同/存储与既有RoomStore/恢复组合测试；核对无模板/旧数据迁移路径；外审检查数据不覆盖、marker恢复和稳定绑定合同。日志：`docs/reviews/workspace-client/P1.Z.md`。D；提交：`文档：校准会话合同与新存储门禁`。

### P2 共享运行服务与外部调用

- [x] ~~P2 阶段门禁：不开GUI也可用，多入口只有一个owner。~~
  - 阶段完成记录（2026-11-06）：P2.1/P2.2/P2.3/P2.Z完成；认证owner/版本与scope矩阵、持久回执/SSE/冻结、独立调用和原生生命周期已验证。Opus5集中审查接受项全闭合，最后定向复核workflow-20261106231838为fresh/hermetic、exit0、LGTM；产品仍not_ready，下一步P3.1。详见[P2.Z](docs/reviews/workspace-client/P2.Z.md)。
- [x] ~~P2.1 按需service、认证与版本握手。~~
  - 进度记录（2026-11-06）：实现完成。runtime-v1 owner/writer围栏、递增epoch、scope/版本握手、租约/空闲退出、旧writer只读检查、service CLI及受管call/flow执行；真实provider祖先PID及停止进程组验证通过，组合123/123，前端/边界通过。按用户最新指令外审集中P2.Z用Opus 5；[日志](docs/reviews/workspace-client/P2.1.md)。正文外置/新版协议在P2.3，桌面接入在P2.2，阶段门禁保持未关闭。
  - 依赖：P1.Z；文件：runtime/service、app-server/server、CLI service；测试`runtime-service.test.ts`。
  - 动作/产出：ensure/status/start/stop、原子启动、instance/scope认证、懒加载、5分钟空闲退出、call/flow统一执行入口。
  - 验证：10入口启动仅1owner、端口复用/过期发现拒绝误连、scope伪造拒绝、版本偏斜拒绝另启owner、旧writer冲突阻断、旧未知permit不被忽略。D；提交：`功能(runtime)：统一按需服务与执行所有权`。
- [x] ~~P2.2 桌面连接与生命周期。~~
  - 进度记录（2026-11-06）：桌面传输/生命周期实现完成；组合65/65、分发7/7、Rust10/10、前端/边界通过。隔离native实测活动provider跨关窗、界面重启、后台退出继续；重开同runtime owner，安全停止后provider/界面退出、owner消失。Opus 5独立审查2 Must/1 Should/3 Nit已核对，生命周期缺陷修复回归；定向复审超时不算通过，P2.Z复核最终树。原生provider binding续聊与业务队列恢复不冒充已验收；[日志](docs/reviews/workspace-client/P2.2.md)、[交接](docs/reviews/workspace-client/HANDOFF.md)。本次随中文commit保存后按用户要求停止；下一步P2.3，P2门禁保持未完成。
  - 依赖：P2.1；文件：desktop host/main、Tauri host、settings；测试`desktop-runtime-lifecycle.test.ts`。
  - 动作/产出：关窗继续、显式退出选择、服务异常重连；仅重建连接/租约，不重放业务请求。
  - 验证：实际native关窗继续、Cmd+Q选择、重开同runtime owner、service重启/GUI进程退出、停止失败仍可重连。实施校准：新会话发送/持久队列尚依赖P2.3/P3.2；原定重开同binding、重启冻结/恢复与CLI启动不解冻的业务验收保留在P2.3/P3.2并由P2.Z/P3.Z闭合，不用传输测试代替。D；提交：`功能(desktop)：分离窗口与工作生命周期`。
- [x] ~~P2.3 新版API/SDK/CLI能力。~~
  - 进度记录（2026-11-06）：实现与自审完成。新版认证Conversation API/持久回执/SSE游标、重启冻结/显式恢复、CLI启动不解冻、独立Call/Run请求日志与外置packet、current/artifact读取、rooms退出2、真实404和结构化取消回执已落地。公共SDK单独JS/类型构建及干净tarball安装/HTTP/SSE通过，未发布。完整1494通过/1平台跳过；自审参数/凭据修正后151/151组合、前端/边界/diff通过。[日志](docs/reviews/workspace-client/P2.3.md)。按用户要求阶段外审集中P2.Z，本点随中文commit保存；唯一下一步P2.Z，P2门禁未关闭。有效WorkItem关联随P4对象建立接入，当前不存在的工作项拒绝关联；真实成员投递/绑定续聊仍在P3/P4验证。
  - 依赖：P2.2；文件：SDK conversations、CLI conversations/call/flow、认证HTTP；测试`conversation-client.test.ts`。
  - 动作/产出：create/send/status/events/delete标准命令、独立Call/Run与显式关联、第5.1节命令族清单和外置packet；第5.2节独立SDK公共入口/JS与类型构建、私有依赖封装、协议版本声明；invite随P3.2授权完成再开放。
  - 验证：GUI/CLI同request只执行1次、断流补齐、跨会话token拒绝、不猜最近会话、GUI未开可调用、记录查询不修改历史；保留命令族及current prompt/attach实际可用，rooms退出2/REMOVED_COMMAND、旧格式拒读，业务根无新packet正文。D；提交：`功能(client)：统一会话与独立调用协议`。
  - P2.2接续项：接入新会话持久请求/队列时落实服务重启冻结、显式恢复与CLI启动不解冻，成员实际投递/同binding续聊在P3.2联合验证；移除代理对所有404的过渡503改写；校准安全停止时CLI的结构化取消回执。P2.Z前必须给出对应证据。
- [x] ~~P2.Z 服务与入口收尾。~~
  - 验证策略纠正（2026-11-06用户明确指令）：本阶段多次全量/扩大回归属执行过度，不再重复。后续审查修复仅验证对应失败场景和直接依赖；下一次全量严格保留给P6.1最终交付。时间与token成本是执行约束，不以“保险”为由扩大测试范围。
  - 进度记录（2026-11-06）：完成。Opus5集中审查及复审发现全闭合，最后23KB定向复核workflow-20261106231838为LGTM，3个成功review/decide流程均已完成；首轮超时明确不计通过。原生+CLI/Rust10项、阶段188项及后续3个定向场景通过，provider环境实际进程断言通过；此前全量1500通过/1平台跳过仅保留历史证据，不再重复。满容量恢复、drain超时/刷新后重试、NOT_SPAWNED、CSP与内部环境边界均闭合；跨会话排队性能留P6.1。README/index/手册/SDK/CLI与canonical skill已校准，随中文提交保存。唯一下一步P3.1，产品仍not_ready。[日志](docs/reviews/workspace-client/P2.Z.md)。
  - 依赖：P2.1–P2.3；产出：真实native＋CLI演练、owner/fencing/版本偏斜矩阵；组合service/lifecycle/client/call/flow。D；提交：`文档：校准多入口运行服务门禁`。

### P3 会话、成员与主Agent体验

- [x] ~~P3 阶段门禁：单人/团队创建、动态成员、切主与多会话隔离可用。~~
- [x] ~~P3.1 工作空间与统一会话导航。~~
  - 进度记录（2026-11-07）：工作空间优先导航、CLI/SDK UUID统一、直接成员profile选择/模型发现、消息证据/分类/受控重试、P0.3失败语义、运行记录和恢复入口完成；旧Room历史attempt明确保持只读，不导入新版authority。补齐消息证据接口、恢复中心入口、工具发现、失效目录诊断和历史失败语义；定向10/10、前端构建、边界/diff通过；提交`a11f123`、`be02a51`及本次收口提交。产品仍not_ready，下一步P3.2。[日志](docs/reviews/workspace-client/P3.1.md)。
  - 依赖：P2.Z；文件：App、features/workspaces/conversations、workspace API；测试`workspace-conversation-ui.test.ts`。
  - 动作/产出：最近/打开目录、新建单人/团队，统一现有CLI workspaces配置注册入口到新版workspace UUID/authority；成员直接选择已安装CLI工具→模型→思考强度，无预注册Agent前置；主Agent选择、统一消息流/工作卡片、运行记录二级入口；将P0.3失败attempt/原因/恢复入口接入新时间流，复用诊断服务，不丢旧组件已验证能力。
  - 验证：普通/Git/中文路径/失效目录、单人及团队人数校验、provider缺失、跨workspace草稿不串、打开不执行脚本；P0.3五类失败在新消息流仍可定位与受控重试。D；提交：`功能(studio)：以工作空间组织统一会话`。
- [x] ~~P3.2 邀请与可验证历史共享。~~
  - 进度记录（2026-11-07）：完成 HistoryGrant 邀请与附件 metadata/source/permissionRevision/CAS 合同及接口校验。新成员独立participant/sessionEpoch，授权只包含选定公开消息；重复成员名、越界sequence、未知消息、不支持profile、未知附件成员和权限revision冲突均拒绝；附件可见性按participant read/edit权限隔离。定向4/4通过，边界/构建/diff通过；实际字节上传、附件卡片和受控文件读取归P4.3/P5.1。[日志](docs/reviews/workspace-client/P3.2.md)。提交`3c6ff4d`、`4b12b94`及本次收口提交。下一步P3.3。
  - 事实校准（2026-11-07）：撤销提前完成的勾选。前述4项测试只证明基础合同，尚未证明实际上下文过滤、派生来源权限交集、真实provider自动记忆隔离、UI选择及profile提交正确；这些是本slice原要求，不能以归入后续阶段代替。已提交基础实现保留，完成状态待实际验证后更新。
  - 补齐记录（2026-11-07）：历史API/context同源过滤、输入来源继承、history.grant只扩展、附件来源/路径/epoch与派生权限求交、权限缩小显式换epoch、邀请UI选择及profile已修复；8项定向通过，后续只复跑4个变更相关用例通过，前端/边界通过。真实claude-sonnet-5的5次禁工具调用完成续聊/跨成员/新epoch/自动记忆正反对照，合成memory文件未变；Opus5探针被provider拒绝，不启用其部分历史能力，不用Opus5.5代替。剩实际队列投递与原绑定1→多人→1联合演练，继续本slice；[证据](docs/reviews/workspace-client/P3.2.md)。
  - 完成记录（2026-11-07）：接入真实队列、独立native registry、配置/输入来源冻结与逐接收者delivery；HTTP/SDK到真实Sonnet5的1→多人→1演练完成，B未获准历史回复UNKNOWN，A原cwd/epoch、fresh→resume成立且续聊正确。修复适配层把当前请求当历史数据的问题；末次调用仅大小写断言不符，用已保存的真实facts复核通过，未重跑模型。阶段真实UI和集中Opus5外审仍在P3.Z。安全基础提交`12514a5`，授权/隔离提交`d42ad2f`；本次收尾源码commit见P3.2日志对应git记录。下一步P3.3，产品not_ready。
  - 依赖：P3.1；文件：runtime context/grants/participants、邀请UI/API/SDK/CLI；测试`participant-history-grant.test.ts`。
  - 动作/产出：预览原文/摘要/省略、scopeRevision、join/left边界、只扩展授权、新成员独立绑定；附件元数据、会话/成员文件权限revision与认证接口、来源可见范围传递，邀请不隐式授予旧附件。
  - 验证：1→多人→1原A不换binding，未授权正文/任务/材料/派生摘要不间接泄露；真实provider专属cwd/epoch关闭自动记忆探针（无工具也要测）；@公开可见与退出重入规则。D；提交：`功能(conversation)：邀请成员并授予会话历史`。
- [x] ~~P3.3 主Agent切换、移除与删除。~~
  - 进度记录（2026-11-07，安全边界补齐）：新增冻结turn配置快照、待生效配置及显式替代epoch、固定工具、unknown/活动调用保护、待处理消息显式改投/取消（保留原寻址）、主成员接替选择、canonical Goal上的工作权责原子交接与迟到协调权拒绝；SDK/CLI command及GUI管理接入；删除行为后续在P6收紧为永久删除。定向7/7、前端构建、边界检查通过，未跑全量。当前完成安全原语，真实provider续聊/隔离及P3.Z仍未完成；不将fixture视为真实native证据。此条历史中的恢复交互已由2026-11-08用户决策取代为永久删除。详见[P3.3记录](docs/reviews/workspace-client/P3.3.md)。先修复P3.2被提前勾选的缺口，再完成本slice联合验收。
  - 进度记录（2026-11-07，进行中）：已实现 primary.set、member.remove、member.config 的 CAS/启用成员校验与旧消息寻址保留；最后成员拒绝移除，移除主自动接任。定向1/1、构建/边界通过；删除基础命令已由P2覆盖，后续在P6按用户决策收紧为永久删除；工作责任交接和真实Provider配置下一安全回合仍待本slice补齐。
  - 补齐记录（2026-11-07）：`ConversationExecutor`、独立native runner、活动控制pendingControl、队列冻结/公平轮转、活动回合取消后暂停/删除、unknown核对、配置冻结与工作authority fencing已实现；真实Sonnet5 A→B→A续聊证据见P3.2。P3.3相关10/10定向测试、TypeScript、前端构建、边界/diff通过，未跑全量。下一步先做P3.Z真实UI/组合验收与集中Opus5 review，不把本记录直接标为阶段完成。
  - 补齐完成（2026-11-07）：真实Sonnet5四调用完成拒绝未授权读取、修改、新建和两次检查，Goal完成，cwd固定实际根。受控文件动作、正文材料、上传派生成果、来源权限继承和检查hash完成门禁已接通；绑定/文件直接关联31项、前端/TypeScript/边界通过。日志P5.1追加真实证据，提交后唯一下一步P5.2，阶段集中外审仍P5.Z。
  - 状态校准（2026-11-07，历史）：P3.Z当时已完成真实原生创建/邀请/切主/移除/暂停与删除交互，补齐本项最终勾选；后续已由2026-11-08用户决策收紧为永久删除；行为证据与剩余产品限制见P3.Z记录。
  - 依赖：P3.2；文件：runtime conversations/primary/participants/controls、GUI成员条、SDK/CLI；测试`conversation-primary.test.ts`、`conversation-member-lifecycle.test.ts`。
  - 动作/产出：primary.set、接收者冻结、切主公开事件、成员model/reasoning配置revision与下个安全回合生效（工具固定；验证过的原生切换或明确新epoch续接）、工作责任交接原语（原子owner/coordinator/authorityRevision变更与安全边界校验）、待处理消息改投/取消、永久删除。本阶段通过runtime结构化测试入口/fixture建立WorkItem与活动turn测试，尚不交付自然语言建工作；自然语言在P4接同合同。工作责任迁移只在此实现一次，P4复用。
  - 验证：A执行时切B不打断A，旧消息仍A、新消息B，@C不改主；并发切主/发送/修订冲突；改成员模型/强度时当前turn配置不变、下一turn取新revision、不支持选项/工具变更拒绝、原生切换能力未验证不得假resume；新主不继承隐藏历史；移除主同步接替/最后成员拒移除、unknown不伪删、恢复不重放。D；提交：`功能(conversation)：切换主Agent并管理成员生命周期`。
- [x] ~~P3.Z 会话体验收尾。~~
  - 依赖：P3.1–P3.3；产出：真实UI创建/切主/邀请/删除录像和同profile双会话隔离证据；组合P3测试。D；提交：`文档：校准统一会话与主Agent体验`。
  - 完成记录（2026-11-07）：隔离 `AgentMesh P3Z Test.app` 实际完成创建单人会话、零历史邀请B、切主、移除A、暂停和应用内删除确认；该历史恢复交互已由2026-11-08用户决策取代为永久删除；持久事件序列和最终状态已保存，证据见[P3.Z.md](docs/reviews/workspace-client/P3.Z.md)及临时captures。修复邀请零历史按钮依赖page的缺陷，新增定向测试并通过；P3组合32/32、前端、边界/diff通过；Opus5集中审查Must/Should全闭合。provider首回复仍受隔离探针门禁保护，采用P3.2真实Sonnet5证据，不伪造UI provider通过。P3阶段门禁关闭，下一步P4.1。

### P4 自然语言与有界协作

- [x] ~~P4 阶段门禁：无表单交办、自然语言切主、依赖协作和slash可用。~~
- [x] ~~P4.1 意图路由与工作项创建。~~
  - 依赖：P3.Z；文件：runtime conversations/intent-router/commands、WorkItem投影；测试`conversation-intents.test.ts`。
  - 动作/产出：独立无状态分类槽与来源授权、唯一消息回执、顺序提交、结构化控制旁路、失败回退、轻量工作卡。
  - 进度记录（2026-11-07）：新增IntentProposal合同、独立无工具/无历史分类器、持久intent.submit、work.create canonical Goal+WorkItem overlay、clarify阻塞与intent.resolve旁路、CLI `--intent`及GUI工作卡/状态显示；5项定向测试通过，TypeScript、Studio构建、边界与diff通过。真实Sonnet5分类试跑被provider策略拒绝，错误已细分并保留请求，支持显式 retry_classification；不把拒绝算作provider通过，P4.1仍未完成。
  - 完成记录（2026-11-07）：正式JSON合同保持严格，真实Sonnet4.6在7.7秒内返回完整JSON围栏，按结构化最终事件解析并验证tools/MCP/cwd；独立分类槽采用该配置，成员模型不变。分类改为单槽后台派发（不阻塞双成员槽），每消息先持久化claim/attempt；顺序/20秒排队超限、含糊/失败阻塞、结构化旁路、重启冻结/显式恢复均落地。canonical Goal唯一origin、补充pending/consumed/undelivered、当前协调者authority路由、终态先行待选择、排队工作与文本完成证据已落地；直接组合20项及新增双槽控制1项通过。原“provider策略拒绝”的概括不准确：正式HTTP演练证据为超时，单独真实调用7.7秒成功；完整真实多人链路留P4.Z验收，不把超时或label诊断当成功。详见[P4.1.md](docs/reviews/workspace-client/P4.1.md)。下一步P4.2。
  - 验证：问答/交办/否定/引用/假设/代码块/多对象，多个@以显式协调者或首@协调且不唤醒额外主Agent；M1慢/M2补充不串目标，切主后补充旧工作只唤醒原协调者、新主零调用，控制不唤醒任何成员session（结构化控制零模型调用，NL仍计分类），authority竞态按新协调者投递；补充与完成/采纳/暂停/取消/失败并发、terminal-first待选择、崩溃后pending消费回执幂等；分类改kind不重复建项、回执丢失/崩溃、全工作槽占满仍可控制、20秒排队上限、切主待解析期间接收者明确。D；提交：`功能(conversation)：自然语言进入受控工作项`。
- [x] ~~P4.2 协作依赖与显式交接。~~
  - 依赖：P4.1及P3.3交接原语；文件：runtime scheduler/tasks/grants/controls、协调授权；测试`conversation-delegation.test.ts`。
  - 动作/产出：A→B→C→A、B/C汇合、预算/深度/依赖环限制、公开结果；复用P3.3原语接入真实协作链路、验证转交后的authority fencing，不另建交接状态机。
  - 完成记录（2026-11-07）：增加受控文本工作输出合同、事务验证delegate/rework、canonical Task依赖图和来源记录；同成员串行、不同成员双槽并发、结果公开后汇回协调者。依赖环/跨工作/重复ID/深度3/步骤32/调用预算与最终汇总预留拒绝；新工作默认8次、5分钟，既存预算不修改。指定reviewer复核与返工、旧协调者authority fencing、未转交步骤继续均有定向证据；失败先停止其他活动回合后进入终态，unknown仍阻塞。9项相关用例通过（其中HTTP+队列A→B/C→A真实调度、模型执行使用fixture）；真实provider协作仍统一在P4.Z，不以fixture冒称通过。详见[P4.2.md](docs/reviews/workspace-client/P4.2.md)。下一步P4.3。
  - 验证：无限互问停止、越权/依赖环拒绝、返工/汇合、切主后旧工作继续、显式转交后迟到新动作拒绝且未转交Task继续、unknown先核对。D；提交：`功能(runtime)：执行有界协作与工作交接`。
- [x] ~~P4.3 Slash、@与引用交互。~~
  - 依赖：P4.2；文件：Composer、work cards、slash模型与SDK；测试`conversation-slash.test.ts`。
  - 动作/产出：第4.3节命令菜单、对象chips、@候选、引用、自然语言与按钮同合同；第2.4节文件选择/拖拽、上传状态、附件卡片、获准成员和只读/可编辑选择，上传成功与消息发送幂等关联。
  - 完成记录（2026-11-07）：新增纯composer合同与GUI命令菜单、IME保护/键盘选择、显式成员chips/工作与步骤选择；进度读本地事实、已知控制旁路、取消/转交显示具体影响，采纳复验result/goal revision。选择文件/拖拽上传实际字节，128KiB分块/偏移与内容冲突校验/重启续传/完成hash/会话权限/原子消息关联落地；逐文件read/edit、缩权显式替代epoch、CLI upload/SDK等价入口可用，未完成文件不能作为成功附件发送。7项定向及1项活动分类备份拒绝通过，TypeScript/前端/边界/diff通过；真实IME/拖拽/下载与多人provider统一P4.Z集中验收。详见[P4.3.md](docs/reviews/workspace-client/P4.3.md)。下一步P4.Z。
  - 验证：菜单选择不执行、IME/键盘/撤销草稿、发送幂等、进度不调模型、未知不重试、过期采纳拒绝、邀请/切主不提权。D；提交：`功能(studio)：提供会话命令与成员引用`。
- [x] ~~P4.Z 协作收尾。~~
  - 真实验收进度（2026-11-07）：9次真实成员调用、6次真实分类（含2次显式重试），已完成问答、NL建工作/切主、否定引用、嵌套委派和B/C汇合；保存进程事实证实峰值并发2且同成员串行。隔离原生已验证文件选择、成员read/edit、实际下载、键盘命令草稿，补源文件hash后上传/CLI定向6/6。GUI跨窗拖拽及真实IME组合态尚无可靠证据，不能勾为通过。集中Opus5 `workflow-20261107174542`进行中，仍为本slice；[日志](docs/reviews/workspace-client/P4.Z.md)。
  - 进行中（2026-11-07）：修复NL活动暂停、等待后继续及会话继续恢复、终态总结、取消/采纳原目标确认、补充唤醒和附件初始化空part恢复。隔离证据升级v2并废止不充分v1；真实Sonnet5五调用八项观察通过，真实协作与原生选择/权限/下载/键盘证据已保存。最终定向21/21、Rust1/1、前端/边界/diff通过，无全量；详见[P4.Z.md](docs/reviews/workspace-client/P4.Z.md)。Opus5外审共6次尝试：3次timeout、2次context读取权限被拒而未审代码、1次直接调用timeout；无可用审查结论。阶段门禁保持needs_decision；P5依赖P4.Z，不能越过。
  - 接续记录（2026-11-07）：P4.3 CLI带值参数解析补齐，隔离实际上传/下载/指定成员发送1/1通过，中文提交保存。进入P4.Z核对NL控制与恢复、探针正对照、终态总结及附件初始化崩溃边界；仅验证相应场景，外审集中阶段收尾。
  - 完成记录（2026-11-08）：P4/P5合并固定Opus5审查与三轮修复复核已完成；真实协作、附件权限、恢复与原生上传/下载证据沿用定向记录。用户现场确认中文消息可发送并已复试跨窗口拖拽，随后取得隔离App窗口级连续录像（6.013秒、2704×1750、约58.09fps），抽帧可见工作空间分组、全员消息流、中文“你好”和实际执行目录。P4阶段门禁关闭；全量按用户要求延后到计划终态统一执行。
  - 依赖：P4.1–P4.3；产出：真实provider禁工具的单人问答/规划、多人会话内文本成果、自然语言切主和等价slash演练；不执行文件写入，写能力等P5；不能只fake分类；组合P4测试。D；提交：`文档：校准自然语言协作门禁`。

### P5 文件面板与Git工作闭环

用户于2026-11-07明确授权：先完成P5，再将P4/P5合并外审。P4.Z及其原生拖拽/IME证据保持未完成，此授权只调整推进依赖和审查时点，不代表审查通过。P5各slice先定向验证、自审和中文提交；P5.Z统一补真实文件闭环与P4/P5集中Opus5外审。

- [x] ~~P5 阶段门禁：文件面板可收起，非Git直接工作，Git差异和隔离交付可用。~~
- [x] ~~P5.1 文件浏览与普通目录执行。~~
  - 状态校准（2026-11-07）：此前勾选过早，文件原语/面板通过不代表真实Conversation文件执行已完成；继续补齐provider受控文件动作、写许可、消费来源与真实边界验证，再完成本slice。Git代码探查暂存，不计P5.2完成。
  - 依赖：P4.1–P4.3已提交实现；按用户2026-11-07授权将P4.Z未完成外审合并到P5.Z，不阻止本slice；文件：features/workspace-panel、file API、runtime workspaces/files/execution-roots及adapter；测试`workspace-file-panel.test.ts`、`conversation-file-work.test.ts`。
  - 动作/产出：左右栏折叠、拖宽/记忆、文件树/搜索/安全预览/引用、真实根标识；第2.4节附件预览/下载/受控材料、逐文件/目录读写权限与工具执行边界；普通目录直接编辑/检查/输出链接，不采集业务目录内容快照。
  - 验证：收起不停工、窄屏/键盘/焦点、切根迟到响应/引用拒绝、跨会话不串文件、大文件/二进制/链接越界/无权限；非Git创建修改删除有证据但无diff/撤销；同根B/C写排队；真实工具读取控制/transcript/未授权历史拒绝，自动记忆探针通过。D；提交：`功能(workspace)：提供文件面板与普通目录工作`。
  - 进度记录（2026-11-07）：完成。新增安全文件服务、HTTP root/list/search/preview/reference、逐成员文件scope和受控 read/write/delete/check/list 合同；GUI右侧面板独立折叠/宽度记忆/窄屏布局/授权入口接入。定向文件4项、HTTP3项、受控工具1项、restricted boundary3项通过；前端/TypeScript/边界/diff通过，未跑全量。P4.Z外审缺口按用户授权并入P5.Z，不阻塞本slice。日志[P5.1.md](docs/reviews/workspace-client/P5.1.md)。中文提交后唯一下一步P5.2。
- [x] ~~P5.2 Git状态和diff。~~
  - 依赖：P5.1；文件：runtime workspaces/git、Git API、workspace-panel变更页签；测试`workspace-git.test.ts`、`workspace-git-api.test.ts`。
  - 动作/产出：发现工作空间根和直接子目录中的Git仓库；允许一个非Git总目录下有多个微服务仓库；仓库按相对路径分别列出，提供独立状态/diff/冲突/超限提示、全仓筛选、刷新去抖和取消；不扫描更深层目录。
  - 验证：非Git根隐藏变更但展示直接子Git仓库；根仓库、根+子仓库、多子仓库、多层嵌套、仅深层仓库按约定发现；嵌套仓库路径分别归属；Git缺失/损坏提示、空仓库、暂存/未暂存/未跟踪/改名/冲突、特殊路径不执行命令、切分支/仓库旧响应无效、不同仓库同名文件不串、用户已有改动不冒称本会话产物。D；提交：`功能(workspace)：发现两层Git仓库并查看差异`。
  - 进度记录（2026-11-07）：完成。根仓库与直接子仓库独立发现，深层仓库/符号链接不纳入；Git命令禁用外部diff、textconv、fsmonitor、hooks并使用定时取消；状态支持暂存/未暂存/未跟踪/改名/删除，diff有1MiB上限和路径校验；损坏仓库返回error，空仓库可读。定向5/5、TypeScript、前端、边界、diff通过，未跑全量。中文提交后唯一下一步P5.3。
- [x] ~~P5.UI 已确认布局与原有品牌落地。~~
  - 用户2026-11-07确认：沿用原logo；左侧按工作空间可折叠分组，不按日期；中间是用户与全部成员的统一消息时间线；顶部仅成员展示/管理，不切换私聊。未@由主Agent接收，@只定向唤醒指定成员，不群发所有成员。
  - 产出：复用原SVG品牌、轻量导航/成员条/消息卡与底部输入框、右侧文件变更面板；低频管理/证据/授权按需展开。
  - 验证：工作空间归属与跨空间切换、全员消息同流、成员管理不切换消息、原logo资产一致、输入法/键盘/附件及原生UI；只跑关联用例，P4/P5集中外审仍P5.Z。
  - 进度记录（2026-11-07）：完成。沿用`apps/studio-desktop/src-tauri/icons/agentmesh.svg`并同步到Studio静态品牌资源；左侧按工作空间分组、无日期分组，支持折叠和空间内新建；中间改为用户与全部成员的统一消息时间线，顶部成员条只做roster/管理，不切换私聊；输入区把定向成员、命令和附件权限收进可展开区；右侧文件/变更面板保留。关联验证共6项（UI3+slash3）、TypeScript、前端、包边界、P5隔离原生打包通过，未跑全量。提交后唯一下一步P5.3。
- [x] ~~P5.3 Git执行根与显式交付。~~
  - 依赖：P5.2；文件：worktree生命周期、provider能力、GUI根选择/合入；测试`conversation-git-work.test.ts`、`workspace-git-worktree.test.ts`。
  - 动作/产出：原根串行/worktree选择、明确起点和dirty带入、真实编辑检查、基线成果diff和显式合入、保留续接cwd。
  - 验证：两会话同文件独立、原dirty保留、外部共享资源互斥、移动/删除根阻止resume、过期合入拒绝、取消留文件、会话引用仍存在不清cwd；真实工具能力与自动记忆边界。D；提交：`功能(workspace)：隔离Git执行并审阅交付`。
  - 进度记录（2026-11-07）：完成。新增持久Git worktree、显式source/worktree根选择、dirty带入、基线到成果预览、目标漂移拒绝和显式apply；executionPending冻结、请求hash/持久回执、同request旧revision重试、executionEpoch绑定和旧binding缺身份阻断已接通。定向9/9、真实Sonnet5 Git闭环4次调用、前端/TypeScript/边界/diff通过；未跑全量。真实演练证据见[P5.3.md](docs/reviews/workspace-client/P5.3.md)。中文提交后唯一下一步P5.Z。
- [x] ~~P5.Z 文件工作收尾。~~
  - 接续授权（2026-11-08）：用户选择继续排障Opus5并保留未验收门禁。最小同配置Opus5/xhigh请求8.2秒成功；同24KB材料流式对照中xhigh持续推理到180秒超时，high于41.1秒返回审查，均实际模型claude-opus-5、tools/MCP为空。当前证据指向推理耗时与结束超时预算不匹配，不把历史无输出断言为模型不可用。临时high隔离配置已用于P4/P5集中复审，正式CLI/注册配置不变；非法fileActions误报unknown已先复现并修复，2/2定向通过。集中审查及两轮修复复核均已由固定Opus5/high实际返回且按消费结果标accepted；原5 Must/4 Should、后续5 Should/1 Nit及最终续跑/预算边界已逐项核对修复，记录见P5.Z-opus-resolution.md、P5.Z-opus-close-review.md。最终两文件23/23定向通过，TypeScript/build、包边界、diff检查通过，未跑全量。隔离新版App显示统一消息流与实际worktree；用户现场确认中文消息可发送并已复试跨窗拖拽，自动化未将两项截图缺口冒充通过；连续录像仍未完成，P5.Z只剩这一项原生门禁。
  - 历史进度记录（2026-11-07）：实现和阶段自审修复已收口；修复Git面板跟随实际execution root、源根身份复验、SDK执行类型和Git mutation子进程持久许可。Git直接组合13/13、根保留定向、前端类型/构建/边界通过；真实普通目录/Git证据沿用已通过记录，原生fixture完成patch预览→显式确认→源字节/一次回执/index/root核对。当日Opus5尝试180/240秒timeout、无输出；该记录已由2026-11-08接续排障覆盖。详见[P5.Z.md](docs/reviews/workspace-client/P5.Z.md)。
  - 进度记录（2026-11-08）：P4/P5集中审查和修复范围审查已用AgentMesh固定Opus5/high成功收口；复核发现续跑去重漏排协调者消息及超预算丢工具结果，均已红绿验证修复；budget提示Nit再次修正并验证。定向两文件23/23（`conversation-file-continuations`、`workspace-git-worktree`），TypeScript/rewrite、包边界、diff检查通过，退出码记录于`/tmp/am-p45-close-final*`、`/tmp/am-p45-close-boundaries.exit`、`/tmp/am-p45-close-diff.exit`。隔离新版桌面包启动并核对workspace分组、原logo、全员消息与实际worktree。用户随后在隔离会话现场确认中文消息已发送并复试跨窗拖拽；连续录像仍因QuickTime/CUA超时没有可复核文件，不能将单帧截图或口述当作录像证据。P4/P5门禁保持`not_ready`，P6.1不得开始，全量尚未运行；唯一后续仍是P5.Z连续录像缺口处置。详见[P5.Z.md](docs/reviews/workspace-client/P5.Z.md)、[Opus5收口复核](docs/reviews/workspace-client/P5.Z-opus-close-review.md)。
  - 完成记录（2026-11-08）：窗口级`screen capture`连续录像已取得并通过原生解码核对：`/tmp/am-p5z-native-recording-window-final.mov` 为 6.013 秒、2704×1750、约58.09fps、926745字节；0.5/3.0/5.5秒抽帧均显示隔离App及中文“你好”、统一消息流、workspace分组和实际执行目录。录像SHA256 `055098e3d44d2792e0f4f8336eff90c0f2771197aebec15626000e9e339d7ab5`。P4/P5阶段门禁关闭，唯一下一步P6.1；未跑全量。
  - 依赖：P5.1–P5.3；产出：真实provider普通目录及Git完整演示、面板录像/能力矩阵；普通目录不因无diff阻塞，Git闭环未通过不称总体完成；组合P5测试。D；提交：`文档：校准文件面板与Git交付门禁`。

### P6 整合、安装与交付

- [x] ~~P6 阶段门禁：全部验收、文档与真实安装一致。~~
- [x] ~~P6.1 干净安装、多入口与故障回归。~~
  - 规模验收补充：覆盖接近持久容量上限的大会话与其他workspace/会话并存时的跨会话读写/SSE等待延迟，检验当前全局serialize及全文件事务的排队影响；只在本最终阶段执行，不能在局部修复时扩大全量。
  - 依赖：P5.Z；文件：clean-state/CLI/native/scale E2E与诊断；产出：全验收报告。
  - 完成记录（2026-11-08）：最终提交`c0c839a`。完整`npm test` 1624项/1623通过/0失败/1平台跳过（685.3秒）；最终CLI/SDK tarball独立安装、真实Opus5、SDK HTTP/SSE/缺失服务/版本冲突、Desktop sidecar与Tauri候选App通过。最终App在隔离副本ad-hoc签名后严格codesign校验通过，内置UI和手册实际打开；未替换正式App/CLI。证据与hash见[P6.1.md](docs/reviews/workspace-client/P6.1.md)。唯一下一步P6.Z。
  - 安装/外审通路：测试CLI安装至独立临时prefix，桌面安装至独立测试app bundle，隔离新数据目录；不覆盖`/opt/homebrew/bin/agentmesh`或用户正式App。先用新版CLI以真实Opus验证run→review→current prompt/attach→decide→status及外置packet/权限/恢复，把验证结果及二进制路径/版本/hash放入P6.1审查材料，再由固定旧版AgentMesh调用reviewer审查；验证及审查均通过后才切换为P6.2/P6.Z外审工具；未通过则P6.1不完成，旧版保留用于排障外审，不能用降级代替新通路门禁。
  - 验证：A1–A19、完整`npm test`、前端构建、边界、desktop sidecar打包及真实安装；桌面在无全局AgentMesh CLI的环境可用；CLI在无桌面的环境可用；SDK tarball在干净项目安装并通过导出/类型/HTTP/SSE/服务缺失/版本冲突测试，公开产物不依赖未发布私包；未测平台列明，不能借skip宣称全部。D；提交：`测试(client)：验证统一客户端安装与恢复`。
- [x] ~~P6.2 用户文档与帮助。~~
  - 依赖：P6.1；文件：README、index.html、Studio Manual、canonical skill、SDK/CLI、新数据恢复说明。
  - 动作/产出：新用户全GUI教程、外部接入、能力限制、无旧数据兼容说明，去旧产品定义。
  - 验证：help命令/链接/术语/截图、非Git无diff、关窗和退出说明；开发版/发布版能力区分。D；提交：`文档：说明工作空间会话客户端及外部入口`。
  - 完成记录（2026-11-08）：README、官网、应用内手册、客户端协议与 canonical Skill 已统一为工作空间优先客户端；明确单/团队会话、统一消息流、成员与附件权限、文件/Git、`AGENTMESH_HOME`、持久回执、重启冻结、关窗/退出差异、旧数据不兼容和 SDK 未发布边界。文档/恢复定向 4/4 通过，前端构建退出0；详见[P6.2.md](docs/reviews/workspace-client/P6.2.md)。按用户指令，最终全量仍延后到全部实现与文档定稿之后。
- [x] ~~P6.Z 最终交付门禁。~~
  - 依赖：P6.1–P6.2；产出：ready/not_ready/needs_decision，接受/拒绝/未解发现、验证/跳过/残余风险、最终决策、源码commit与下一步。
  - 完成记录（2026-11-08）：源码决策ready，最终代码提交`bbe0b30`、最终文档提交`72d8e83`。计划完成后的最终树完整全量1623/1624通过、0失败、1平台条件跳过（554.8秒，`/tmp/am-p6z-final-tree-full.log`）；最终CLI/SDK/App产物和真实Opus5通过。P6.Z真实Opus5流程：先保留无登录失败、xhigh 300秒超时，再由固定Opus5/high独立review→decide得到0 Must/3 Should/6 Nit并修复；修复复审再次0 Must/2 Should/5 Nit，剩余Should及关键Nits已落地。发布、签名、公证、推送、正式App/全局CLI替换明确未执行。详见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)。
  - 验证：最终树适用回归、安装体验、new-state备份恢复、使用P6.1验证过的独立prefix新版AgentMesh做独立review/decide（记录二进制hash）；发布/签名/推送/正式安装替换按当时授权另行执行。D；提交：`文档：校准独立工作客户端交付证据`。

## 11. 验收矩阵与风险

| 编号 | 必须通过的场景 | 阶段 |
| --- | --- | --- |
| A1 | 冷启动选目录、provider引导、首回复，不可读目录不阻塞health | P0/P3 |
| A2 | 单人持续追问、关窗重开同binding | P2/P3 |
| A3 | 加B/C保留A绑定，获准历史正确，未批准内容不经材料/工具/派生文本泄露 | P3/P5 |
| A4 | 单人/团队创建，同profile在需求A/B及另一workspace各自独立 | P1/P3 |
| A5 | 同根B/C和跨会话写入排队，独立worktree并行无覆盖 | P5 |
| A6 | 普通提问不建任务，明确小任务无表单即可开始 | P4 |
| A7 | A→B→C→A、B/C并行再汇总，预算和终态真实 | P4 |
| A8 | slash/NL同权限；否定/引用不执行，歧义不猜全体 | P4 |
| A9 | GUI/CLI并发幂等，GUI未开可用，断线补齐 | P2 |
| A10 | provider/service/GUI分别崩溃，未知不重放，恢复有证据 | P0/P2 |
| A11 | 非Git执行→检查→结果，Git执行→检查→diff→显式合入 | P5 |
| A12 | 新格式初始化/恢复，不读旧数据、不改登录/业务文件；版本偏斜和旧writer冲突阻断 | P1/P2/P6 |
| A13 | 移除主同步接任、最后成员拒移除；删除活动/未知先核对，成功后清理会话相关运行数据且不删用户源文件 | P3/P6 |
| A14 | 1..32成员、20个有队列会话、2工作槽+1分类槽、10000事件；测公平性/20秒超限率/分页内存 | P6 |
| A15 | 不支持resume/工具/边界的provider禁对应操作，不伪造能力 | P3/P5 |
| A16 | 当前会话有未结束请求时禁止切主；取消须确认停止，其他会话不阻塞；空闲切换沿用各成员原生会话并补齐获准增量。原执行中切主矩阵保留为历史证据 | P10 |
| A17 | 左右栏独立折叠、宽度记忆、窄屏可用；链接/引用到实际根，迟到响应不串 | P5 |
| A18 | 工作空间根与直接子项目根Git全状态分别可审阅并标出相对路径；不同仓库状态不混淆；用户改动不归功本会话；非Git无变更页签/快照/版本管理 | P5 |
| A19 | 会话发送文本/图片/普通文件；附件上传失败/取消/重试/重复发送/重启恢复可核对；按成员只读/编辑，越权预览/下载/派生引用/工具访问及跨会话拒绝，邀请不隐式授旧附件；源文件不因上传副本被修改 | P3/P4/P5/P6 |

性能仅先定义固定规模回归，记录机器与首屏/分页/调度耗时/内存，不编造结果。主要风险：owner切换、主与工作协调权分离、历史授权间接泄露、native和本地事务不同步、业务文件并发。合同先行、真实探针、未知冻结、保留证据；不能扩大权限/删未知记录/静默新session来变绿。非Git没有自动文件恢复，这一限制需直说，不引入复杂快照补齐。

## 12. 当前状态与唯一下一步

### P7. 消息驱动与成员并发（2026-11-09 新增授权）

用户已确认采用 Opus 5.5 两轮讨论后的方案并授权一起实施。本节覆盖旧第3/4节中每条自然语言必须分类、固定双执行槽、普通聊天不能使用工具、会话必须管理工作卡片的合同；P0–P6和此前外审记录只作历史证据。这里的P7是本次新范围，与用户此前决定忽略的旧归档P7无关。

- 产品模型：会话、成员、消息；同成员逐条FIFO、逐条回复，消息不合并；不同成员各占自己的执行位置，可并发至启用成员数量，多个会话不共享固定2槽。既有文件写许可、原生session串行、unknown冻结仍须满足。
- 普通消息直接绑定接收时的指定成员/主成员并持久入队，不做独立模型分类、不按自然语言改投旧工作负责人。成员在本轮授权上下文内自行理解需求，通过受控动作请求文件操作、委派和复核。按钮/结构化控制直接由runtime执行，不对自然语言关键词自动执行控制。
- 执行事实仍持久化：投递与attempt、回合及inputMessageIds、sessionEpoch、授权版本、动作幂等和回执、预算、委派关联/等待/结果。新会话路径使用按原请求关联的轻量执行记录，去掉强制Goal完成条件/交付物/任务卡管理；旧WorkItem仅保留历史读取和原结构化接口，不建立两份规范状态源。CLI/SDK独立Call/Run工作流不改。
- 原生文件工具保持禁用，沿runtime校验路径/expectedHash/权限、结果核对及同根写串行；不靠聊天文本推断副作用，不静默重建provider绑定，不清理旧数据。
- 单主控顺序推进；每点先定向红绿验证、自审、日志及handoff同步、中文提交再进入下一点。Node构建串行，开发不跑全量；全部功能结束统一一次最终全量及集中Opus5.5审查，失败只补定向。此次Opus5.5不抵销旧Opus5身份门禁。
- 架构讨论证据：AgentMesh调用call-20261109171927、call-20261109172250；原文临时记录/tmp/am-work-concept-opus55-20261109-discussion.md。已排除自动合并消息、删除协作约束和关键词控制建议。用户已授权实施，不再重复讨论方案。

- [ ] P7 阶段完成门禁（原生权限复验已通过，外审仍未关闭）
- [x] ~~P7.1 按成员放行并发，去掉固定双执行槽。~~
  - 进度记录（2026-11-09）：完成；移除executor固定active.size>=2，保留按成员session互斥、FIFO及跨会话轮询。新增五成员并发/同成员后续等待和三个会话并发两项测试，旧实现均按预期失败（仅2成员/2会话启动）；最终3文件24/24、Node构建及包边界退出0。日志/tmp/am-p71-*，主控自审无剩余问题，集中外审留P7.Z；未全量、未安装。随中文提交保存，下一步P7.2。
  - 文件：runtime conversations/executor、成员队列测试；验证五成员并行、同成员串行、跨会话互不占用固定槽、暂停/unknown边界。自审足够作为局部切片，阶段集中外审。日志P7.md；中文提交后下一步P7.2。
- [x] ~~P7.2 普通消息直达。~~
  - 进度记录（2026-11-09）：完成默认send/intent.submit直达，runtime正式入口移除classifier及单独Sonnet配置。新增API→成员行为红绿用例，旧实现误调用分类1次，新实现0次且显式@/切主寻址和排队编辑保留、不建work。历史分类实现仅供旧记录与显式注入测试，相关fixture标明opt-in。首轮29项28过/1失败是历史fixture混入send后未先提交分类；补齐真实分类前置后该文件13/13复验通过，其他16项证据复用。Node构建/包边界退出0。动作协议依赖轻量记录，集中P7.3实施，不把空chat当工具能力。未全量/安装；日志/tmp/am-p72-*，中文提交后下一步P7.3。
  - 文件：API/runtime入口、消息队列、provider协议及定向测试；send/intent.submit都直接持久入队，正式入口不再创建classifier，旧失败不自动重试。新消息在成员正常回合获得工具/委派协议，随依赖切片P7.3接通。验证显式@/切主冻结、无分类调用、连续消息、编辑取消及附件权限。日志/自审/提交后下一步P7.3。
- [x] ~~P7.3 新消息轻量执行记录、工具续跑及委派。~~
  - 进度记录（2026-11-09）：完成。新请求按消息/接收成员保存独立执行回执，不建立Goal/Task/Deliverable；原生协议接通受控文件动作、工具续跑、并行/嵌套委派、复核返工、预算和显式暂停/恢复/取消。HTTP控制沿修订CAS和幂等合同；重启冻结、unknown阻止恢复、权限不继承给子成员、执行根变化阻断及迟到动作fence保留。新3项先红后绿，扩展12项全部通过（含合成原生CLI真实read/write/check/绑定续跑），最后执行根/取消保护修正后两文件14/14通过；另两组34/34关联证据及边界通过，未全量/外审/安装。日志P7.md和/tmp/am-p73-*；自审已修复暂停丢续跑、控制revision提前失效和文件权限继承风险。中文提交后下一步P7.4。
  - 文件：core会话合同、runtime执行/文件/控制/委派；新请求不建Goal/Task/Deliverable，工具续跑及子调用由原请求关联，预算/依赖/复核/迟到fence和unknown仍有规范机器状态；历史work通路不复制新状态。验证文件read/write/check、A→B/C→A、返工、独立C请求、同成员FIFO、恢复和越权。高风险集中外审，片内行为测试及自审，提交后下一步P7.4。
- [x] ~~P7.4 界面与API/SDK/CLI文案收口。~~
  - 进度记录（2026-11-09）：完成。GUI默认send，移除分类选择、工作对象和成果采纳配置；原消息显示执行/协作状态及明确暂停/继续/取消，预算扩充标明8次/5分钟，内部续跑提示不冒充用户消息，历史工作折叠保留。旧未投递消息可显式message.deliver至原成员，运行/unknown拒绝。SDK公开执行类型、controlExecution/deliverMessage及CLI execution入口已接通；README/协议/手册/canonical skill同步。5文件27/27（包含CLI实调、SDK干净tarball安装/JS类型/HTTP/SSE）通过，原UI失败是过时的交办文案断言，更新后通过；自审派发中途暂停竞态和执行根预检失败补1项回归通过。Node/前端/边界/diff退出0，有效证据复用，未全量/安装。日志P7.md、/tmp/am-p74-*；中文提交后下一步P7.Z。
  - 文件：Studio会话/命令、SDK/CLI入口、README/手册；去掉任务分类选择和强制工作卡片，显示消息/执行状态，结构化立即控制保留；现有独立Run不受影响。验证UI/HTTP/SDK独立构建安装及必要关联回归，不发布。自审/日志/提交后下一步P7.Z。
- [ ] P7.Z 最终验收、集中外审与隔离安装。
  - [x] ~~成员下拉重复选择与搜索回填修复~~（2026-11-12）：用户明确菜单已展开、未切App。旧原生App复现点击当前Codex将工具/模型/名称清空；隔离GUI另复现模型重选清空、high回默认、第二主Agent回第一位。原因是Select默认允许取消当前项；关闭取消后又复现搜索当前模型时显示残留搜索词。四个成员选择字段统一禁止取消，并在菜单关闭后恢复所选标签，覆盖新建/邀请/管理。四工具逐项GUI、多人主Agent、搜索/键盘/菜单切换及弹窗验证通过，关联31/31、类型/编译/前端构建/diff通过；仅更新Verified.app前端，备份/摘要/严格签名与原生重选/搜索复验通过，runtime保持epoch162、active/unknown0。不同选项首击在已测场景中均生效，不宣称捕获全部偶发路径；未重跑全量/外审。见[P7-dropdown-selection-20261112.json](docs/reviews/workspace-client/P7-dropdown-selection-20261112.json)及P7.md。
  - [x] ~~成员名称移至模型配置行下方~~（2026-11-11）：共用MemberEditor先展示工具/模型/思考强度，再展示名称，新建/邀请/管理顺序统一。仅字段重排，无行为或样式新增；Studio类型、前端构建和diff退出0，未新增测试或重跑全量/外审。用户明确允许重开且不用保留草稿；Verified.app仅换前端，备份/摘要/严格签名通过，原生顺序核对通过，认证status/impact身份匹配、active/unknown0，暂存精确清理。见[P7-member-name-below-install-20261111.json](docs/reviews/workspace-client/P7-member-name-below-install-20261111.json)及P7.md。当前局部下一步为复现下拉首击问题；P7整体外审缺口保留。
  - [x] ~~新会话移除无关的历史隔离验证区~~（2026-11-11 用户截图）：共用MemberEditor默认展示验证区，使没有旧历史的新会话也提示验证；现默认不挂载，仅管理已有隔离绑定时显式开启，邀请沿独立历史授权流程校验。四工具渲染/显式开启与邀请关联回归31/31，Node编译/import重写、Studio类型、前端构建、包边界及diff通过。Verified.app仅换前端，摘要和严格签名通过，原生确认配置模型后提示/按钮消失，原一位成员和未发送草稿已恢复。安装末尾只读检查因OWNER缺失退出1，重开后独立补验资源/签名和认证status/impact通过，epoch159→161、active/unknown0；未冒称同实例保持。暂存精确清理，备份保留；未全量/外审或调用模型。证据[P7-new-member-no-probe-install-20261111.json](docs/reviews/workspace-client/P7-new-member-no-probe-install-20261111.json)，详见P7.md。中文提交后唯一下一步仍P7.Z整体有效独立外审缺口，P7保持`not_ready`。
  - [x] ~~成员未配置完成时直接禁用新增~~（2026-11-11 用户截图）：已有成员缺名称/工具/模型或重名、以及达到5人时，成员标签右侧＋直接置灰；配置完成后恢复，去掉黄色提示块，发送前校验保留。关联UI **22/22**、Node编译/import重写、Studio类型、前端构建、包边界及diff通过；复用本轮有效证据，未全量或重复外审。Verified.app仅换前端，备份/摘要/严格签名通过；原生验证未配置禁用→配置完成启用→新增空成员后禁用，无黄色提示。已恢复原两位成员配置及未发送草稿，未发消息或调用模型；同runtime/epoch159、active/unknown0，暂存精确清理，备份保留。证据[P7-member-add-disabled-install-20261111.json](docs/reviews/workspace-client/P7-member-add-disabled-install-20261111.json)，详见P7.md。随中文提交保存；唯一下一步仍P7.Z整体有效独立外审缺口，P7仍`not_ready`。
  - [x] ~~邀请提示、刷新稳定性与思考强度~~（2026-11-11 用户截图）：完成：成功能力仍回传，但verified状态不渲染成功文案或验证按钮。刷新/全选/提交拆分状态，普通刷新只旋转原icon，表格与按钮维持布局/样式，aria-disabled配合handler guard阻止重复操作；失败保留内容和勾选且禁提交，CAS/代际保护不变。Codex从本地supported_reasoning_levels、OpenCode2从只读/api/model variants按模型生成目录，前后端校验一致，切模型保留有效强度或回工具默认；未知目录保守默认，OpenCode2原生xhigh不再误映射max。首批5文件48/48，最终新增UI目录helper后5/5（4项重叠），Node/前端构建、类型/边界/diff通过；合成GUI核对30行、尺寸/位置/滚动与选择稳定、失败保护和切模型校准。AgentMesh workflow-20261111122747独立fresh/hermetic外审退出0、LGTM，decide已attach。Verified.app只更runtime/前端，备份/摘要/严格签名通过，其余资源不变；空闲旧epoch156已退出，重开epoch157，认证身份一致、文件22项、active/unknown0，原生已核对强度列表、无成功文案、刷新内容保持；未提交真实邀请/消息，未见系统权限弹窗。当前Codex配置与昨晚隔离证明身份不匹配，安装前后runtime同环境对照身份一致，保留未验证状态，不重复模型探针。日志[P7.md](docs/reviews/workspace-client/P7.md)、[脱敏摘要](docs/reviews/workspace-client/P7-invite-polish-install-20261111.json)，随中文提交保存；未全量/发布/推送或覆盖正式App/全局CLI。当前切片ready，P7整体not_ready及有效独立外审缺口保留。
  - [x] ~~三工具统一隐藏旧历史及弹窗头部恢复~~（2026-11-10 用户追加授权）：Claude Code、Codex 0.167.0、OpenCode 2.x的新成员支持零条或部分历史授权。Codex持久隔离profile、成员/通道/epoch私有原生home及SQLite/log目录、config/auth引用、禁ambient规则/技能/记忆/插件/原生工具，模型目录和配置变化使证明失效；旧绑定不静默迁移。邀请标题底色/分隔恢复，固定尺寸与表格合同保持。
    - 完成记录：8文件76/76，审查修正后两文件11/11（与前项重叠）、SDK独立安装1/1、编译/前端/类型/边界通过；真实本地请求tools=[]、私有数据库/日志检查通过；真实五调用及临时认证runtime部分历史邀请/两轮中文同ID续聊通过。AgentMesh独立审查workflow-20261110232400的1 Must/1 Should全部修正，聚焦复审workflow-20261110233352退出0、fresh/hermetic LGTM，本切片decide已attach为ready。Verified.app五目录备份/摘要/严格签名及安装态重新五调用通过，epoch122→123，原生零勾选可邀请、标题恢复、原会话连接和22项文件正常，active/unknown0。11个本轮私有测试目录与安装暂存已清理，备份及有效证明保留。详见P7.md及P7-codex-isolation-install-20261110.json；源码随中文提交保存。未全量、发布推送、修改用户消息或提交真实邀请；Cursor/Antigravity仍后置。P7整体旧外审门禁不据此关闭，下一步回P7.Z有效独立外审缺口。
  - [x] ~~统一弹窗尺寸与历史勾选表格~~（2026-11-10 用户截图）：应用内Modal统一900×680，空间不足时按视口收缩，内容在内部滚动，提示/原文展开不改变外框；更新说明去掉额外滚动包装。邀请去掉三种授权选项，常驻表格含勾选、发送者、消息内容及固定表头全选，默认不选，仍最多展示最近30条；超过30条明确“全选全部N条”，点击时完整分页取得快照边界内ID，取消单条后重新要求隔离，刷新不自动选新增记录。保持1000条上限、CAS和隔离门禁，超限不再引导无效全选。2项行为红灯，最终3文件34/34和主题定向1/1、Node/前端构建、前端类型及边界/diff通过；合成GUI核对65条全选实际ID、冲突/刷新、展开不跳尺寸，邀请/管理/删除均900×680，600×620内按钮可用。Verified.app仅更新前端，备份/摘要/严格签名通过，其余资源及共享runtime实例/epoch122保持、active/unknown均0；原生2条历史全选启用、部分勾选禁用已核对，最终清空勾选，未提交真实邀请/发送消息/调用模型。暂存、夹具及临时浏览器已清理，记录[P7.md](docs/reviews/workspace-client/P7.md)、[脱敏摘要](docs/reviews/workspace-client/P7-invite-table-install-20261110.json)，随中文提交保存；未全量或重复外审，唯一下一步仍P7.Z有效独立外审缺口、阶段`not_ready`。
  - [x] ~~邀请成员弹窗精简与样式优化~~（2026-11-10 用户截图）：移除成员配置外框、重复隔离提醒和常驻刷新成功提示；改为居中的成员配置/历史权限两区，权限选择收紧，记录按需展开并独立滚动，底部固定取消/邀请按钮。刷新只提示失败、冲突或移出窗口的已选记录；隔离状态/验证入口集中一处，默认不看旧历史且不自动扩大授权。Mantine隐藏节点使窄屏字段序号定位错位，改为明确字段class，模型在小窗口独占一行。相关2文件29/29、Node构建、最终类型/前端构建及包边界/diff通过；合成GUI核对验证、30条列表、冲突/刷新、Codex模式切换和600×620布局，无真实模型调用。Verified.app仅更新前端，备份/摘要/严格签名通过，共享runtime实例/epoch122及其他资源保持、active/unknown均0；原生Codex/gpt-6.1-sol三模式、2条记录、全历史按钮可用已核对，最终还原不看旧历史，未提交真实邀请或改动用户消息。记录[P7.md](docs/reviews/workspace-client/P7.md)、[脱敏安装摘要](docs/reviews/workspace-client/P7-invite-compact-install-20261110.json)，中文提交保存；未全量或重复外审，唯一下一步仍P7.Z有效独立外审缺口。
  - [x] ~~邀请按钮可用性与全历史入口~~（2026-11-10 用户截图）：Codex不支持隐藏历史时默认模式使邀请按钮置灰，原界面缺少直接的全历史授权入口。已补显式“全部旧历史”，按钮统一“邀请成员”，旁边说明具体禁用原因；不自动切换或扩大授权。提交时按已审阅快照边界分页读取全部ID，保持30条可选列表、1000条既有grant上限和CAS保护，不改API/隔离门禁。3项红灯、3文件33/33及Node/前端构建、边界/diff通过；独立认证runtime65条历史全授权邀请Codex成功，隐藏历史仍拒绝，0模型调用，临时实例/目录已清理。Verified.app仅更新前端，备份/摘要/严格签名通过，其余Resources和共享runtime实例/epoch122不变，active/unknown均0；原生Codex/gpt-6.1-sol选“全部旧历史”后邀请按钮可点击，显示2条授权范围，未替用户提交邀请。自审核对显式授权、分页完整性及迟到响应保护，记录[P7.md](docs/reviews/workspace-client/P7.md)和[脱敏摘要](docs/reviews/workspace-client/P7-invite-all-install-20261110.json)，随中文提交保存；未全量或重复外审，唯一下一步仍P7.Z有效独立外审缺口。
  - [x] ~~OpenCode 2.x 隐藏旧历史邀请~~（2026-11-10 用户授权）：新邀请且隐藏历史的成员持久化`opencode2-v1`，关闭自动规则/引用/技能注入及warming；已有绑定与全历史邀请保持原配置。专用5次正负对照探针验证自动指令排除、独立成员/新epoch和同ID续聊，schema3证据绑定工具/模型/环境及相关配置，有效24小时；Codex/旧OpenCode不提供无效验证入口。邀请页默认“不看旧历史”，可改选最近30条记录，未验证禁止隐藏历史提交；隔离成员改模型同样需要验证。相对配置路径先固定绝对位置，配置变化使证据及绑定失效。初始相关9文件67/67，收尾3文件33/33（有重叠，非另加100项）、Node/前端构建和边界/diff通过；真实2.2.6零历史邀请及两轮中文同ID续聊通过，原生请求无隐藏内容，测试session精确清理。Verified.app五目录备份/摘要/严格签名通过，空闲epoch121安全停止后重开epoch122，认证status/impact身份一致、active/unknown均0；安装态5调用探针和原生邀请入口通过，未替用户提交邀请。安装态4个测试session/临时目录及暂存已清理，有效证明保留。自审、[P7记录](docs/reviews/workspace-client/P7.md)及[脱敏摘要](docs/reviews/workspace-client/P7-opencode-isolation-install-20261110.json)已同步，随中文提交保存。未全量/重复外审/发布推送，P7.Z有效独立外审缺口保留、阶段仍`not_ready`。
  - [x] ~~OpenCode回复尾注兼容~~（2026-11-10）：实际模型已回复、进程退出0，但JSON后附全局`_used_`尾注导致`PROVIDER_PROTOCOL_INVALID`。只兼容该终端尾注并保留为公开文本，结构、动作及文本长度继续严格校验。新增解析8项及OpenCode原生fixture红绿回归，旧实现3项按预期失败；最终4文件32/32、Node构建、包边界及diff通过，未跑全量。只读取得原生已完成回复，新解析器可接受；临时认证runtime真实邀请后中文首轮/同ID续聊均含尾注且成功，进程确认退出，测试session及目录已精确清理。Verified.app仅更新runtime，备份/摘要/严格签名通过，其余资源不变；空闲epoch120安全停止后新实例epoch121，认证status/impact身份匹配、active/unknown均0，原生连接和22项文件正常。原失败消息和blocked原生绑定保留，未重发或替换；继续原成员需要用户通过既有成员配置明确确认新建绑定，不能静默丢弃私有记忆。自审及[P7记录](docs/reviews/workspace-client/P7.md)、[脱敏摘要](docs/reviews/workspace-client/P7-opencode-footer-install-20261110.json)已同步，随中文提交保存；唯一下一步回P7.Z有效独立外审缺口，阶段仍`not_ready`。
  - [x] ~~OpenCode 2.x 会话适配~~（2026-11-10 用户明确授权）：识别本机2.2.6的独立服务协议，保留1.x分支；2.x用`--standalone`、实际cwd及`provider/model#variant`，专用成员配置禁用原生工具，续聊前只读核对原生会话存在及目录身份，缺失/目录变化时阻断模型请求。新增7项红绿/行为测试，最终相关7文件31/31、Node/前端构建及包边界/diff通过。独立临时认证runtime邀请真实`zz-tokenhub/deepseek-flash`、首轮和同ID续聊通过，缺失会话拒绝、运行中取消及进程组退出通过；3个测试原生会话和临时运行目录已精确清理，保留日志。Verified.app已备份并更新runtime/app-server/前端，源/安装摘要一致、其余资源保持、严格签名通过；安全停止空闲旧实例epoch119后，重开新实例epoch120，认证status/impact HTTP200且身份一致、active/unknown均0。原生会话自动连接、22项文件、OpenCode模型选择及邀请按钮恢复可用；未向用户会话发送或提交邀请。2.x全局规则/记忆隔离未证明，部分历史门禁不放宽；独立Call/Run不在本轮适配范围。自审与日志已闭环，随中文提交保存，未全量或重复外审；[安装及验证摘要](docs/reviews/workspace-client/P7-opencode2-install-20261110.json)，详见P7.md。下一步回P7.Z有效独立外审缺口，阶段仍`not_ready`。
  - [x] ~~OpenCode邀请失败定位与错误提示修正~~（2026-11-10）：本机OpenCode为2.2.6，旧会话适配依赖的`--pure`/`--dir`/`--variant`不再出现在帮助协议中；模型仍在目录，prepare明确拒绝`CONTROL_PROVIDER_UNVERIFIED`，此次与职责移除或历史勾选无关。保留实际白名单错误码，成员编辑器和邀请中文区分协议不兼容、CLI缺失和配置不可读；无效隔离探针入口不再误导。14/14与UI相关10/10、Node/前端构建、包边界/diff通过；隔离临时runtime真实HTTP原因验证通过并清理。未安装或重启用户App，原邀请参数/两条历史勾选保留；OpenCode2.x执行协议尚未适配，不能称当前邀请已恢复或沿用旧版本演练作可用证据。未全量/外审，P7仍`not_ready`，详见[P7.md](docs/reviews/workspace-client/P7.md)。
  - [x] ~~新会话入口精简与本地工作空间选择~~（2026-11-10）：删除左侧标题/打开按钮及中央装饰加号，保留工作空间会话分组；底部180px选择按钮、260px菜单提供已有目录及原生单目录选择。首次无目录可进入，取消/失败保留草稿，登记迟到不切回已离开的页面。UI22/22、Rust11/11、Node/前端/原生构建、sidecar及包边界/diff通过；插件固定2.7.1，Tauri保持2.11.2。Verified.app已备份并仅更新前端/原生可执行文件，其余资源摘要保持，严格签名通过；真实目录选择/取消/空草稿还原及认证status/impact/files复验通过，22项文件，同runtime/epoch89、active/unknown均0。无真实消息或模型调用，未全量/外审；[安装摘要](docs/reviews/workspace-client/P7-workspace-picker-install-20261110.json)，详见P7.md。唯一下一步回P7.Z有效独立外审缺口，阶段门禁不变。
  - 进度记录（2026-11-09）：功能、定向修正和隔离安装已完成；`npm test`仅运行本次唯一全量，1703项中1698通过、4项失败、1项平台跳过，退出1。4项失败均核对为P7合同已更新后的旧断言（永久删除、Codex能力、共享runtime历史只读路由、手册对象/消息文案）；修正后受影响4文件定向87/87通过，未重新机械全量；TypeScript、前端构建、包边界和diff检查通过。真实隔离演练13次成员调用：三成员实际重叠2255ms，同成员FIFO/原生resume、受控read/write/check、私有文件上下文不得委派、文本会话B/C并行委派及A汇总通过；分类调用0，WorkItem 0，所有进程组退出，证据`/tmp/am-p7z-native-final.log`、`/tmp/am-p7z-native-observations.json`。Verified.app已备份并更新core/runtime/sdk/app-server/cli/frontend/canonical skill，源/安装摘要一致，原生桌面代码和dist-node/packages/skills保持不变，ad-hoc签名与严格校验退出0；安装证据`/tmp/am-p7z-install.json`、停止核对`/tmp/am-p7z-stop.json`。未覆盖正式App/全局CLI、未发布推送、未删除用户数据。
  - 外审门禁未通过：workflow-20261109183548指定Opus5.5 High独立审查600秒超时；缩小源码输入的`call-20261109184842`继续300秒超时且无review输出，不能把超时算LGTM。旧Opus5身份门禁仍单独保留。决定文件为`not_ready`；因review前置未完成，attach decide被拒绝，不能声称已附入workflow。
  - [x] ~~P7隔离App原生权限复验~~（2026-11-09 19:35 CST）：用户已手动允许Documents权限。核对旧runtime owner为空后，通过App“后台继续并退出”真正退出再重新启动；新实例`cec78676-8c44-4abc-b961-7ea9ef684a93`、epoch83。认证status/impact及files root/list均HTTP200，响应头instance/epoch一致，文件列表22项，前后activeCalls/unknownCalls均0；原生原会话显示“会话已连接”，目录和文件正常展示，无连接错误。进入原会话沿用此前授权的安全resume，旧未投递消息仍要求显式“发送给原成员”，未发送/编辑/取消消息或提交邀请。证据见[P7原生复验摘要](docs/reviews/workspace-client/P7-native-permission-20261109.json)及P7.md。本次只更新文档和证据，源码、依赖、安装资源与签名均未改，复用既有87项定向等验证，不重跑全量。
  - [x] ~~断线自动恢复与提示收口~~（2026-11-09 22:37 CST）：代理连接失败时立即修复runtime attachment，GET/HEAD最多安全重试一次，写请求不自动重放；选中会话持续读取权威状态并幂等恢复安全的`service_restart`冻结，首次失败和revision冲突不再永久阻止后续恢复，用户暂停/pending control/unknown保护保留。连接与恢复只显示一处紧凑状态；旧未投递消息改为图标、“未发送/待核对”和发送按钮；写操作未确认提醒在连接恢复后仍保留。相关3文件**43/43**、Node/前端构建、包边界与diff检查退出0，日志`/tmp/am-connection-final-*`；未全量。Verified.app仅更新app-server/前端资源，core/runtime/SDK/native资源摘要保持，备份、签名及严格校验通过。原生点击原会话显示“会话已连接”、文件22项，epoch88保持、前后active/unknown均0；无用户消息发送/编辑/取消。本轮无系统权限弹窗，但ad-hoc重签名不承诺未来冷启动免授权。证据见[P7.md](docs/reviews/workspace-client/P7.md)。既有外审门禁不变，唯一下一步仍为有效独立外审结论缺口。
  - [x] ~~移除成员职责概念并同步隔离安装~~（2026-11-10）：新建、邀请、成员管理及`@`候选不再使用职责；Conversation/SDK字段仅为旧快照兼容可选项，新建参与者不持久化，提示与分类器不注入职责。相关定向54/54、Node/前端构建、包边界/diff通过。源码提交`b80e306`后仅更新 Verified.app 的 core/runtime/sdk/app-server/frontend 五个目录；备份`/Users/zz/.local/share/agentmesh/app-backups/remove-responsibility-20261110-035043`，源/安装摘要一致，ad-hoc签名与严格校验通过。重开后原生成员配置只显示名称、CLI工具、模型和思考强度，未发送消息或调用模型。证据`/tmp/am-remove-responsibility-install.json`及`/tmp/am-remove-responsibility-sign*.log`，未跑全量或重复外审；P7.Z有效独立外审缺口继续保留。
  - 当前唯一下一步：P7.Z有效独立外审结论缺口；OpenCode 2.x隐藏旧历史邀请及隔离安装已完成。两次超时不原样重试，已知模型身份冲突通路保持停用。阶段仍`not_ready`。
  - [x] ~~回复消息框与输入区提示精简~~（2026-11-09）：成员回复采用与用户消息一致的13px圆角、边框和13×16px留白，以浅色区分；删除会话/新会话输入区底部的发送换行说明，保留发送按钮原有位置与键盘行为。`npm run build:studio-frontend`、`npx tsc -p tsconfig.json --noEmit`、`git diff --check`退出0，隔离只读fixture核对回复框及两类输入区，无真实消息/模型调用；纯样式调整未新增测试或跑全量。用户已授权立即重开，Verified.app只替换前端，源/安装摘要一致，其余Resources摘要保持，备份及ad-hoc严格签名校验通过。重签名后TCC要求重新授权Documents，用户完成系统操作后，原生会话连接、22项文件及两类输入区通过复验；runtime实例/epoch89保持、active/unknown均0，已还原原来的空白新会话页，未发送/编辑/取消用户消息。本轮复用已有构建/类型证据，未全量或外审；[安装复验摘要](docs/reviews/workspace-client/P7-reply-frame-install-20261109.json)，详情见P7.md。既有P7.Z外审门禁与唯一下一步不变。
  - [x] ~~成员配置顶部说明精简~~（2026-11-10）：移除成员配置浮层顶部重复的“成员与模型/配置完成后点击右侧＋添加，最多5位成员”说明区，保留成员标签、主Agent、会话名称、成员详情和添加按钮；既有新增校验、最多5位及至少保留一位行为不变。`workspace-conversation-ui.test.ts` **22/22**、`npm run build:node`、`npm run build:studio-frontend`、`npm run check:boundaries`及`git diff --check`通过。隔离 Verified.app仅更新前端资源，安装前后runtime实例/epoch96一致，active/unknown均0，严格签名通过；证据[P7-member-config-header-install-20261110.json](docs/reviews/workspace-client/P7-member-config-header-install-20261110.json)，原生截图`/tmp/am-member-config-header-native-final.png`。未跑全量或重复外审，P7.Z有效独立外审缺口仍保留。
  - [x] ~~移除成员职责概念~~（2026-11-10）：新建/邀请/成员管理界面不再展示或要求职责；新会话创建和邀请请求不再写入该字段，`@`候选改显示模型名。Conversation/SDK 合同将其改为旧快照兼容的可选字段，新建参与者不再持久化；模型提示、历史分类器候选不再注入职责文本。旧会话仍可读取，不做数据迁移或删除。新增无职责创建、提示不泄漏和界面无字段断言；相关 Conversation/UI 定向 **54/54**、Node/前端构建、边界与diff检查通过，未跑全量。P7.Z有效独立外审缺口仍保留。



- 本版覆盖所有最新决定；旧五轮审查只保留为历史证据，见[设计审查记录](docs/reviews/workspace-client/2026-11-05-design-review.md)。
- 本轮独立review：workflow-20261105233047（1 Must/3 Should/3 Nit）、workflow-20261105233914（前轮闭合，新增2 Should/2 Nit）、workflow-20261106001040（前轮闭合，仅2 Nit）。均真实fresh/hermetic、exit 0；末轮两处表述逐字收敛后主控自审关闭，没有再做第四轮整文复审。
- 文档验证：12节连续、12项需求、18项验收、26个唯一slice、7个阶段及Z门禁；链接、占位符、尾空格与git diff --check通过。核对了当前CLI命令族、coordinator权限、旧许可路径与构建/测试脚本；没有运行产品测试。实施已进入P0.1；设计审查不替代产品阶段验收。
  - 进度记录（2026-11-08）：最终全量首跑1624项/1618通过/5失败/1平台跳过；根因是默认HOME未来路径、主题旧断言及应用内手册旧文案。修复后studio-ui、studio、home-isolation与docs定向79/79通过，前端构建退出0；首跑不计通过，当前树将重新执行完整全量。详见[P6.1.md](docs/reviews/workspace-client/P6.1.md)。
- 进度记录（2026-11-08，本地安装复验）：用户试用隔离 App 时，普通新会话首条中文消息失败并显示 `CONTROL_PROVIDER_UNVERIFIED`。根因是执行器把“部分历史邀请所需隔离证据”误作所有普通回合的硬前置；这与P3.2“探针失败只禁部分历史邀请”的边界冲突。修复后创建时仍校验工具/模型/provider准备，执行器不再要求历史探针；部分历史邀请仍保持隔离证据门禁。关联回归 **15/15**、Node 与前端构建通过，隔离 App `AgentMesh Workspace Client Verified.app` ad-hoc 签名校验通过；原生 UI 的真实中文请求已显示“已完成”，主 Agent 回复“修复验证成功。”。旧失败记录保留。
- 进度记录（2026-11-08，文件面板宽度交互）：移除顶部宽度滑杆，文件面板与统一消息区之间改为双竖线拖拽分隔条；宽度限制为 **280–600px**，默认 **330px**，双击分隔条恢复默认，键盘方向键可每次调整 20px，宽度继续沿用原 `localStorage` 恢复逻辑。关联 UI/存储测试 **10/10**、Node 与前端构建、`git diff --check`、隔离 App 签名校验通过；原生窗口拖动实测宽度由 330 变为 380，默认恢复实测 330。
- 进度记录（2026-11-08，成员命名、侧栏删除与输入键）：成员默认名沿用原 Agent 标签格式并追加推理等级，例如 `Claude Code CLI (claude-3-5-haiku) · 默认`；手动改名后不再被工具/模型/推理变化覆盖。左侧每个未删除会话增加独立删除入口，复用现有安全确认、活动调用停止与核对流程。消息框改为 `Enter` 发送、`Shift+Enter` 换行，命令/`@`候选菜单中的 Enter 仍先选择候选。关联 UI/存储测试 **11/11**、Node 与前端构建、App 签名通过；原生窗口验证自动命名、删除确认弹窗（已取消、未删数据）及“Shift+Enter 保留两行后 Enter 发送成功”。
- 进度记录（2026-11-08，文件工作区）：软删除会话从左侧导航过滤，删除当前会话后清空主区选择；移除文件面板内部“收起”、执行根/Git 复杂页签和逐级目录导航，改为单一搜索框加可展开递归树，文件夹与文件类型均有图标。点击文件在会话与文件树之间打开独立预览列，支持多标签、单标签关闭和整列收起；预览列默认 **480px**、范围 **360–900px**，文件树保持原有 **280–600px**，两列均可拖动或双击恢复默认。新增标签结构及存储边界定向回归 **13/13**、Node/前端构建、App 签名通过；原生窗口验证已删除项隐藏、树展开、搜索打开、多个标签切换/关闭和预览收起。
- 进度记录（2026-11-08，设置页恢复）：工作空间客户端的“设置与恢复”由简化壳恢复为完整设置视图，包含资源、高级、恢复中心、关于；资源页恢复 Agent/Workflow/Preset/MCP、创建与生命周期操作，关于页恢复版本更新、桌面端/CLI 更新偏好及 Agent 工具集成。共享 runtime 复用经过作用域限制的旧设置请求处理器，仅开放 catalog、compatibility、agents、settings、workflows、presets、update 和 integrations 路由，Room 执行路由继续返回不可用。设置/工作空间定向回归 **41/41**、Node/前端构建、App 签名通过；原生窗口核对资源页 7 个 Agent 与现有诊断、高级设置、关于版本和 5 个 Agent 工具均正常显示。
- 进度记录（2026-11-08，三分区布局）：导航、会话、文件预览和文件树之间统一为三条独立分隔线；滑动分别控制导航、预览和文件树宽度，默认 **238/480/330px**，范围分别为 **180–360/280–900/240–600px**，中间会话保留最小 **280px**。布局根据容器宽度自动收缩次要列，取消会重叠的双线样式；Tauri 默认窗口调整为 **1600×1000**，最小 **1100×720**。队列冻结提示改为解释“服务重启后防止自动重放未确认消息”，并直接提供“继续会话”按钮。布局/存储回归 **14/14**、Node/前端构建、Tauri 编译与 App 签名通过；原生窗口验证 1024 宽约束下三线仍分列且不重叠。
- 进度记录（2026-11-08，本机运行记录）：底部“运行记录”改为跨工作空间查询，不再传当前 `workspaceId`；页面汇总这台电脑上所有 AgentMesh 工作空间的独立 Call 与 Workflow Run，显示所属 workspace 标识；会话聊天消息仍只在各自会话中展示。关联会话按钮携带记录自身的 workspace/conversation 跳转，底部入口不再依赖当前工作空间。UI 与活动索引回归 **15/15**、Node/前端构建和隔离 App 签名通过；原生窗口确认标题、全机范围说明和空状态正确显示。
- 进度记录（2026-11-08，历史运行记录聚合）：本机记录页继续合并各已登记工作空间中的旧版 `.agentmesh/calls`、`.agentmesh/runs` 与新版 `client-v1/activity`，旧记录仅以摘要只读展示，不迁移、不改写；首批显示 100 条，可按 100 条继续展开。旧读取以已登记工作空间作为发现锚点，解决 detached Desktop runtime 从 `/` 启动导致 500 的问题。真机确认当前本机共显示 **597 条**历史记录（旧 Call 447、旧 Run 150），定向回归 **15/15**、Node/前端构建和 App 签名通过。
- 进度记录（2026-11-08，运行记录详情）：记录页改为紧凑主从布局，左侧支持搜索、Call/Run 筛选和分批加载，右侧按点击打开详情列。旧 Call 显示 Agent、模型、用途、耗时、退出码、Prompt、Output、stderr 和结果处理事件；旧 Run 显示工作流、阶段状态、最近事件和产物摘要。详情列默认 **520px**、范围 **320–900px**，支持双线拖动、双击恢复和收起；旧详情接口只开放 GET。定向回归 **20/20**、Node/前端构建和 App 签名通过；真机验证旧 Call、旧 Run 详情与收起。
- 进度记录（2026-11-08，新会话与输入交互）：新建会话从 Modal 改为同页草稿；首屏只保留工作空间、成员/模型与输入区，成员配置默认折叠。发送时缺工作空间或成员会在原页提示并展开配置，成功后创建会话并投递首条消息。移除输入框底部“命令 /”按钮；输入 `/` 和 `@` 时改为输入框上方的浮层列表，显示名称、说明与箭头，Enter 选择候选、普通 Enter 发送、Shift+Enter 换行。定向 UI/存储回归 **16/16**、Node/前端构建和 App 签名通过；原生窗口验证内联建会话、缺成员提示、`/`/`@` 浮层及命令按钮移除。
- 进度记录（2026-11-08，整体视觉统一）：统一导航、会话、消息、输入卡片、新会话、设置和运行记录的色彩与层级；使用中性灰底、白色内容面、靛蓝强调色、更克制的边框阴影和一致的标题/正文尺度。调整导航选中态、成员条、消息流、输入框聚焦态、设置面板和记录主从视图；新会话空页改为按内容自然滚动，展开成员配置时不再挤压标题和输入区。定向 UI/存储回归 **16/16**、Node/前端构建、隔离 App 签名及冷启动页面走查通过。
- 进度记录（2026-11-08，新会话输入布局与成员浮层）：新会话输入卡固定在与普通会话一致的底部位置，默认两行并随内容增长；成员与模型配置不再向下撑高页面，改为从输入区上方浮出的可滚动画板，点击成员标签即可打开。定向工作空间 UI 回归 **12/12**、Node/前端构建和 App 签名通过；原生窗口验证输入位置、成员浮层和配置滚动。
- 进度记录（2026-11-08，新会话切换与成员选择样式）：移除新会话页“返回”按钮；从草稿页点击左侧任一已有会话会直接取消草稿态并切换会话。成员与模型浮层重新排版为固定头部、独立滚动内容、两列基础信息和统一尺寸控件，避免大块松散边框与页面级滚动。定向 UI 回归 **12/12**、Node/前端构建和 App 签名通过；原生窗口验证无返回按钮、草稿到会话直接切换以及成员浮层布局。
- 进度记录（2026-11-08，本地连接错误提示）：将前端无法访问本地代理时的 `Network request failed` 改为可操作的中文说明；新会话页不再把父级网络错误误标为“缺少成员”并重复显示。实际复现时确认 WebView 尚在但 API sidecar 已退出、runtime 仍存活，重启隔离 App 后连接恢复。相关 UI/API 回归 **43/43**、Node/前端构建和 App 签名通过。
- 进度记录（2026-11-08，会话永久删除）：删除不再软删除或恢复。无活动/未知执行时同步清理会话JSON与Call/Run索引、附件副本、native绑定、invocation证据、关联activity journal、Call/Run产物及会话专用Git worktree；活动回合settle后执行同一清理，unknown先阻断并保留证据。公开UI/CLI/SDK移除`restore`入口，确认弹窗改为“永久删除”，用户项目源文件不删除。会话/派发/成员生命周期与工作空间UI定向回归 **59/59**，Node、前端构建、隔离App ad-hoc签名和重启通过。
- 进度记录（2026-11-08，导航与文件树视觉复核）：工作空间分组字样比会话高一级；分组与文件树箭头改为更大的SVG chevron，文件夹和文件使用独立SVG图标；右上角“文件面板”文案改为图标按钮。加深导航、辅助文字、边框、文件树、消息与输入区的灰阶对比，保留原AgentMesh logo。隔离App原生窗口确认分组、会话、文件树展开、右上图标和永久删除弹窗均正确显示。
- 进度记录（2026-11-08，进入会话即恢复）：用户从左侧或运行记录主动进入因服务重启冻结的会话时，UI自动发送`resume`，不再要求再次点击“继续会话”。仅对`service_restart`、无pendingControl、无unknown消息的安全冻结生效；用户暂停、控制未完成或未知结果仍保持冻结。定向UI/SDK回归 **17/17**、Node/前端构建、隔离App签名与真实点击验证通过。
- 进度记录（2026-11-08，新会话成员标签与工具可见性）：新建会话配置取消“开始方式/成员人数”，改为顶部成员标签栏，右侧＋添加成员；1个标签即单人、2个以上即团队，主Agent与会话名称收在配置底部。所有检测到的CLI工具现在都会显示，只有已验证会话协议的Claude Code可选；Codex、Cursor、Antigravity、OpenCode显示“当前不可用于会话”并禁用，不再无解释地只剩一项。工作空间打开/删除/控制弹窗统一居中，右上文件面板按钮扩大。定向UI/工具目录回归 **49/49**、Node/前端构建、隔离App签名与原生交互通过；全量仍延后。
- 进度记录（2026-11-08，Codex/OpenCode会话成员）：Codex CLI与OpenCode CLI已接入受控会话协议。新回合解析Codex `thread_id`与OpenCode `sessionID`并原子写回私有成员绑定，续聊严格核对同一ID；三工具共用最终回复与分类结果读取，Codex诊断事件被忽略但失败、重复消息、会话错配和未完成生命周期均拒绝。UI中Claude Code、Codex CLI、OpenCode CLI可选，Cursor Agent与Antigravity CLI继续显示“当前不可用于会话”；新建成员仍默认Claude，未改变既有默认。关联定向回归 **91/91**、Node与前端构建通过；真实隔离调用中Codex `0.167.0`、OpenCode `1.19.5`均完成新会话和同ID续聊。隔离App `AgentMesh Workspace Client Verified.app`已使用独立bundle id、ad-hoc签名及严格`codesign`校验，原生窗口确认Codex/OpenCode可选且Codex模型目录可打开。Tauri updater归档因未配置私有签名密钥未生成，不作为通过；未跑全量，未发布/推送，也未替换正式App或全局CLI。
- [x] ~~成员配置交互与命名精简~~（2026-11-08）：移除浮层顶部与输入区的收起按钮；点击配置外部关闭，操作浮层内控件和 portal 下拉列表保持打开。新建/邀请成员默认只用模型名，不带工具、推理等级或“默认”，手动命名仍保留；未选模型显示“成员 1”等占位。工具、模型、思考强度并排一行；职责增加分工说明。定向 UI 回归 **5/5**、Node/前端构建、差异检查和隔离 App 严格签名校验通过；原生窗口验证下拉选择、`gpt-6-sol`自动命名、三列排布、外部关闭与重开保留配置。日志见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)，未跑全量。
- [x] ~~主 Agent 与会话名称上移并排~~（2026-11-09）：两个字段移至浮层标题说明下方、成员标签上方，固定同排显示，成员详情在下方独立滚动。构建与新会话定向回归 **2/2**、差异检查、隔离 App 签名通过；原生截图确认位置与对齐符合用户标注。日志见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)，未跑全量。
- [x] ~~新会话草稿成员删除~~（2026-11-09）：成员标签右侧增加×按钮，最后一位禁用且状态层拒绝删除；删主成员自动选第一位剩余成员，删当前成员切相邻项，前方成员删除后重排索引并保留原配置。构建、定向回归 **4/4**、差异检查和隔离 App 严格签名通过；原生实际验证 3→2→1 及单成员按钮禁用。用户原有三个空成员与输入草稿已复原，未发送消息。日志见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)，未跑全量。
- [x] ~~成员标签默认框与新增校验~~（2026-11-09）：未选中标签增加浅底和边框，选中项使用靛蓝强调；新增前检查全部已有成员的名称、工具、模型及名称唯一性，有未完成项时定位该成员并显示提示，不产生新标签。新会话草稿最多 **5 位成员**，按钮与操作处理均限制上限，最后一位删除保护继续保留。提示条固定在标签下方，避免滚动或挤压隐藏。Node/前端构建、相关定向回归 **6/6**、差异检查及隔离 App 严格签名通过；原生验证未配置拦截、配置后新增及默认/选中边框，最终提示显示完整，用户原有单个空成员与输入 `1` 已复原，未发送消息。日志见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)，未跑全量。
- [x] ~~成员弹窗与模型列表加宽~~（2026-11-09）：成员管理与邀请弹窗上限改为 **980px**，同时保留窗口两侧空间；工具/模型/思考强度三列增加模型占比，容器较窄时自动换行。模型下拉独立加宽至 **520px**、受视口约束，并可悬停查看当前模型全名。类型检查、前端构建、差异检查和隔离 App 严格签名通过；原生管理弹窗确认工具、当前模型、思考强度完整显示，模型列表长名称正常单行。仅布局调整，未新增行为测试、未跑全量。详见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)。
- [x] ~~发送刷新不再重建会话界面~~（2026-11-09）：将切换工作空间/会话时的清空与当前会话刷新分开，发送、成员配置等刷新保留聊天区、输入框及已载入的早期消息；去掉发送后的重复消息请求，统一沿用分页合并。隔离浏览器旧版复现输入框重建1次并丢焦点、早期消息消失；新版连续发送2条均未重建、焦点及早期消息保留，切换空会话无旧消息、返回原会话草稿保留。Node/前端构建、工作空间UI及成员生命周期定向 **25/25**、差异检查、隔离App严格签名与原生重启通过。测试发送仅用本地内存fixture，无真实模型调用或用户会话测试消息；未跑全量。详见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)。
- [x] ~~消息滚动与成员标签简化~~（2026-11-09）：移除成员标签的“待生效”文案，配置下一回合生效的runtime语义保留。消息区首次打开/自己发送后定位底部，底部跟随成员回复，向上阅读时不被新回复拉走，加载更早历史保留锚点；容器和内容尺寸变化继续跟随。旧版30条消息复现发送后距底部5118px；新版进入/发送/回复后距底部不超过1px，向上阅读时top2019.5px保持，历史加载后seed视觉锚点保留。Node/前端构建、UI定向18/18通过；首次实现发现与输入框重复React key，已修正并构建复验。隔离App将在队列能力与分类修复集中完成后一次更新。详见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)，未跑全量。
- [x] ~~排队消息修改与取消实现~~（2026-11-09）：新增message.edit/message.cancel持久幂等命令及原位修改/取消UI；保留消息身份、顺序、附件和寻址，取消不再阻挡后续消息。事务内拒绝已派发、已消费或未知结果；分类迟到fence、修改/派发抢占、取消后重启均有定向覆盖。经逐项缺陷复现补齐CAS冲突重试、补充撤销恢复等待、自然语言工作重新分类和已终结目标控制提案的撤销。最终相关63/63、构建与边界通过，含SDK独立build/pack/install和新命令HTTP验证；真实本地API界面验证冲突后“重试保存”成功、编辑内容和底部草稿均保留，取消保留已取消记录。外审与原生安装复验单列下方，不计已验收。
- [x] ~~分类排队超时修复~~（2026-11-09）：20秒改为当前可分类队首等待独立分类槽的时间，排除前序等待用户选择、暂停和重启冻结；真实槽竞争仍会超时。修正英文错误与重复警告，失败提供重试/修改/取消，目标歧义才提供处理方式选择；普通问候/简短回复/独立数字明确默认为讨论。保留未知分类证据及冻结/恢复阻断。相关定向证据复用上项，不跑全量。
- [x] ~~本批隔离App资源安装~~（2026-11-09）：备份编译资源后，确认共享runtime activeCalls0/unknownCalls0/clients0，仅停止已核对instance/epoch78；更新Verified.app的core/runtime/SDK/前端四目录，逐目录摘要比对一致，ad-hoc签名及严格codesign校验退出0。上一批滚动/标签修复同时安装。未替换native executable源码、正式App或全局CLI；资源备份、摘要和命令证据见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)。
- [x] ~~本批原生安装复验~~（2026-11-09）：用户手动允许Documents目录后，重新打开隔离App启动epoch80；认证status/impact均HTTP200且instance/epoch匹配，activeCalls0/unknownCalls0，文件列表HTTP200、22项。原生原会话显示“会话已连接”、文件树正常列出目录/文件，中文分类错误及“修改消息/取消排队”入口存在、无“待生效”和连接异常。原opendir等待已消除，未绕过系统权限，未向用户会话发送/修改/取消测试消息。截图、HTTP摘要及签名证据见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)；源码未变，复用63项定向证据，未重跑全量。
- [ ] 本批Opus 5集中外审：workflow-20261109122718在180秒超时；call-20261109123214成功返回报告，但请求标识claude-opus-5、assistant响应标识zz-claude-opus-5-5，不满足指定模型的可核对证据。该通路已停止，报告只作为经源码及失败用例核对的缺陷输入，accepted不等于外审门禁通过。保留未验收，不能用相同路由重复调用或声称Opus 5通过。
- [x] ~~成员独立队列与连续发送修复实现~~（2026-11-09）：同成员FIFO，前一回合提交回复后自动接下一条，并保留前条回复、排除未来请求；不同成员不被无关未分类/待选择阻塞，明确分类失败保留原记录且不自动重试，其他消息继续。多收件人分别消费一次，派发事务再次复验成员队首，unknown仍冻结。补充逐条记录consumedTurnId，旧回合wait不再饿死后到补充，并能接续既有waiting_user中的已保存补充；工具续跑/委派按原请求排序，避免与后发独立工作互等。独立工作按协调者排队，保留全局双执行槽、独立单分类槽和同步文件写入/expectedHash校验；第4节旧会话级限制已同步校准。
  - 进度记录：新增15项行为测试，原始10项在旧实现全红；续跑互等、失败消息被当历史消费、既存补充等待均有红绿证据。最终`npm run build:node`、14文件定向**85/85**、包边界和差异检查退出0，未跑全量。主控自审核对FIFO、取消修改、authority、工具续跑及冻结边界；外审继续needs_review，不复用模型身份冲突通路。README、P6.Z/HANDOFF已同步，本条随中文修复提交保存。
  - 隔离安装：只更新Verified.app的runtime编译目录，备份member-queues-20261109，core/SDK摘要确认一致；资源摘要匹配、ad-hoc签名/严格校验退出0。先确认epoch80的clients/activeCalls/unknownCalls全0后按instance安全停止，新owner epoch81，原生连接和文件树正常。没有新增测试消息，原已排队的“2”经打开会话自动恢复后，分类chat成功并进入派发，**启动前因NATIVE_BINDING_BLOCKED失败**；旧“1”仍保持分类失败。绑定记录ready、目录身份匹配、上一成功attempt不变，核对为provider配置指纹不匹配；未清理/覆盖旧绑定或伪造成功。真机端到端收到回复尚未通过，须由用户明确选择是否替换A的原生会话绑定（保留可见历史，隐藏私有记忆可能丢失）。证据见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)。
- 原会话绑定恢复与实际回复复验（历史待决，现已不适用）：本轮只读核对原`c-0b50547f299354f3671b25d791800961e7a80d25`返回404，当前会话清单已无该会话。未执行替换、重建或重试；此前绑定失败证据保留，不标为已修复或真实回复通过。证据`/tmp/am-invite-refresh-old-conversation.json`。
- [x] ~~邀请弹窗中文提示、手动刷新与最近30条限制~~（2026-11-09）：版本冲突及邀请失败改为中文提示，旁边提供刷新；刷新更新会话revision与历史边界、保留成员配置和仍在最近30条中的勾选，不自动选择新消息或重试邀请。移出范围的勾选明确提示，刷新失败保留原内容并禁用邀请；关闭/切会话后的迟到响应不覆盖新弹窗。列表最多30条，移除加载更多，后台CAS与隔离验证不变。
  - 验证/审查：Node与前端构建、最终TypeScript编译、相关**4/4**定向通过；隔离DOM核对40→41条历史时始终只展示30条，冲突→刷新失败→刷新成功→再次提交使用新revision且只授权仍勾选记录。主控自审核对提交禁用、迟到响应和不自动扩大授权，小范围前端修复沿用既有接口，无runtime/schema/依赖变化；既有Opus 5集中外审门禁保留，不为局部修复重复启动不可用路由。仅更新隔离App前端，备份/摘要及严格签名校验通过；原生确认刷新按钮、5条实际历史与30条上限，未发送模型请求/提交真实邀请。首次启动代理超时经手动刷新、重开弹窗和重新进入会话恢复，未修改系统权限或停止共享runtime。README、P6.Z/HANDOFF已同步，随中文提交保存；未跑全量。证据见[P6.Z.md](docs/reviews/workspace-client/P6.Z.md)。
- [x] ~~邀请记录列表紧凑布局（2026-11-11用户新增）~~：固定44px行高，长发送者/消息单行省略，悬停/点击可读完整内容；序号前置、勾选列36px、每项显示本地发送时间。保留最近30条、全选全部快照记录、1000条上限、CAS/隔离与代际保护。Studio-web类型/前端构建、邀请UI 8/8、包边界/diff通过；65条临时GUI夹具核对30行固定高度、长内容浮层/换行、单条选择及刷新保持。2条短列表亦44px；Verified.app仅更新前端，备份/摘要/严格签名通过，runtime同实例/epoch157保持，原生原会话连接和22项文件正常，新表格已核对，无真实消息/邀请/探针；详情见[P7-invite-history-rows-20261111.md](docs/reviews/workspace-client/P7-invite-history-rows-20261111.md)。不重复全量或外审。
- [x] ~~邀请与成员管理移除手动历史验证（2026-11-12）~~：旧邀请独立挂载验证组件，且按整个环境/模型/配置身份及24小时期限的证明导致重复阻塞；现固定集成协议由后台免费检查，UI只GET能力，无验证按钮/五次调用提示，也不自动扩大勾选范围。关联6文件72/72通过；零/部分历史测试改用实际ConversationCapabilities后两文件14/14复验通过，类型/Node编译/前端/边界/diff通过。Claude当前2.1.319的真实Sonnet5五调用八项事实全true（旧Haiku3.5正对照失败保留，不计通过）；Codex/OpenCode/agy沿既有真实固定协议证据，未重复付费探针。初次Astra外审240秒超时，无结论；缩小为diff和两份runtime源码后改Sol独立复核55.7秒、fresh/hermetic、退出0、LGTM。Verified.app仅换runtime/前端，备份/摘要/严格签名通过；核对clients/active/unknown为0后停止原epoch162，重开epoch163身份匹配、active/unknown0。原生恢复原会话与Codex/gpt-6.1-sol/工具默认、2条历史零勾选，手动验证区消失且邀请按钮启用；未提交用户邀请或消息，无系统权限弹窗。日志及脱敏证据见[P7.md](docs/reviews/workspace-client/P7.md)与[P7-history-support-20261112.json](docs/reviews/workspace-client/P7-history-support-20261112.json)。仅局部验收，不重复全量。
- **当前唯一下一步：P9.SELECT.TAP真实触控板轻触复核。**兼容实现、定向验证及试用更新完成，自动化按压不代表轻触通过；确认后回P7.Z核对既有state=deleted残留与整体有效独立外审缺口。既有门禁仍not_ready，不重复1703项全量。

- [x] ~~P9.SELECT.CHECK 成员下拉首击勾选与回显（2026-11-12用户截图）。~~共享MemberSelect显式控制打开/提交：首击异值更新并打勾、保留菜单；重选或外点关闭并保留标签，重选不清空模型/强度。新建/邀请/管理共用，搜索/键盘保留。原偶发首击丢失未复现，红灯明确捕获旧版自动关菜单，与新交互不符；不虚构根因。关联40/40、Node/Studio类型、前端构建/边界/diff通过，真实GUI17组及原生工具/模型/搜索/强度通过。Verified.app仅前端更新，备份/摘要/严格签名通过，runtime同实例/epoch206身份匹配、active/unknown0；恢复一位空Codex成员/空输入与标题，无真实消息/邀请/模型调用或权限弹窗。临时标签/fixture/安装暂存清理，备份保留。见[P9下拉首击](docs/reviews/workspace-client/P9-dropdown-first-click-20261112.md)及脱敏JSON；未全量/重复外审，中文提交后唯一下一步P7.Z，整体not_ready保持。
- 设计阶段未改业务代码/用户数据。实施自2026-11-06开始，各slice收尾记录真实验证和提交；不自动删除用户旧数据。

## P8. 移除 Cursor，补齐 Antigravity CLI

- 授权与边界（2026-11-11）：用户要求“把cursor的东西都干掉，然后agy支持下完整的功能”。移除当前Provider、模型目录、CLI/SDK、集成设置、技能安装目标及产品文案中的Cursor支持；保留历史证据与用户已存数据，不卸载电脑上的Cursor。Antigravity对齐现有会话工具的创建/邀请、模型与思考强度、每成员FIFO及并行、原生ID续聊、取消、授权历史/附件与受控文件操作。
- 已核对：本机agy1.5.5的headless主命令没有独立数据目录参数，ACP提供`--gemini-dir`/`--app-data-dir`；ACP初始化与空会话创建成功，无模型调用。采用ACP、成员私有目录与无原生工具的自定义agent；登录引用与会话存储分开。不能仅解除UI禁用冒充支持；不让用户每次邀请付费跑模型探针。深度模型演练仅用于本次验收。
- 约束：单主控顺序推进；Node构建串行；开发仅定向验证，整项完成后再统一相关验收，不重复既定1703项全量。不覆盖正式App/全局CLI、不发布/推送，不删除旧数据。只有本轮明确创建的临时测试资源可清理。
- [x] ~~P8 阶段门禁：实现、有效验收、审查、安装记录及中文提交闭环。~~P7整体外审不被本轮局部结论替代。
- [x] ~~P8.1 移除Cursor当前产品支持。~~产出：Runtime/SDK/CLI/Studio/skills目录和当前使用文档同步；负向测试证明不再发现、注册或安装Cursor。验证：相关registry/discovery/registration/integrations/skill/UI测试及类型构建、包边界。自审核对历史记录只读边界；中文提交后进入P8.2。
- [x] ~~P8.2 接入agy完整会话能力。~~产出：ACP协议与严格生命周期/ID校验、成员私有存储、固定无工具配置、模型slug及实际强度目录、创建/邀请/续聊/取消和授权历史。验证：协议异常、缺失会话、权限拒绝、同成员续聊/不同成员隔离及历史不泄漏的定向行为测试；真实临时运行验证实际协议，无真实用户消息修改。必要审查集中在P8.Z；中文提交后进入P8.Z。
- [x] ~~P8.Z 集中验收与隔离安装。~~产出：受影响范围一次集中回归、SDK独立构建安装、原生临时会话/取消/文件动作、隔离App备份/摘要/签名及原生复验。优先通过已安装AgentMesh做一次独立外审；不可用或模型身份不符保留needs_review，不能计通过。日志记入`docs/reviews/workspace-client/P8.md`并同步HANDOFF。中文提交后回P7.Z既有整体外审缺口。

- P8.1完成记录（2026-11-11）：当前产品入口、技能目标和文档已移除Cursor，保留历史读取与用户数据。隔离定向102/102及界面/CLI补充23项通过；1项过时五工具断言修正后单项通过。Node/Studio类型/前端构建、边界/diff通过，证据见[P8.md](docs/reviews/workspace-client/P8.md)。未全量/外审/安装；中文提交后下一步P8.2。

- P8.2实现完成记录（2026-11-11）：agy1.5.5/ACP v1受控worker、严格原生ID/配置回执/终态、私有成员/通道/代际数据和空cwd、固定无原生工具/插件/MCP/技能配置及环境过滤已接入。模型使用slug及逐模型实际强度目录，设置页复用后台discovery；邀请无额外付费探针。零/部分历史、独立队列并发、授权附件与文件读写检查、取消回收和删除私有数据均有行为覆盖。真实五调用修正后6项事实全通过；首轮发现cwd AGENTS注入，保留失败证据并已修复。11文件159项原155通过/4旧effort断言失败，同步后仅adapter文件32/32复验通过；其余127项有效证据复用。Node/Studio类型/前端/边界通过。详见[P8.md](docs/reviews/workspace-client/P8.md)。本切片自审核对，外审集中P8.Z，不冒充阶段通过；中文提交后唯一下一步P8.Z，P7整体门禁仍not_ready。

- P8.Z完成记录（2026-11-11）：SDK独立安装/客户端6项、隔离证据4项通过；真实部分历史邀请/同ID续聊/授权文件动作及清理通过，原取消等待未到prompt导致脚本退出1，单独补验真实prompt取消退出0。外审接受1 Must/2 Should并经3项红绿修正，补运行组记录/取消清理后4文件43/43（agy24项）。复审新增1 Should已用真实React/Mantine交互复现并修正；最终workflow-20261111201654 fresh/hermetic、退出0、LGTM，三轮decide均attach。关闭逻辑修正后真实正常回复及取消各补一次均通过；最终Node/Studio类型/前端/边界/diff通过，1项编辑SSR重叠复验。Verified.app先8目录、后runtime/前端、最后前端更新，备份/摘要/严格签名通过；epoch159认证身份匹配、active/unknown0，原会话自动连接、22项文件、四工具无Cursor、agy模型/强度及零历史邀请可用，未提交用户邀请/消息、无Documents弹窗。成功临时资源精确清理，失败证据保留；未全量/发布/推送、未改正式App/全局CLI。详见[P8.md](docs/reviews/workspace-client/P8.md)和[脱敏摘要](docs/reviews/workspace-client/P8-acceptance-install-20261111.json)。本切片ready随中文提交保存，唯一下一步回P7.Z整体有效独立外审缺口，P7仍not_ready。

## P9. 增量上下文与图片/文件发送（2026-11-12）

- [x] ~~P9.SELECT 下拉整行命中（2026-11-12用户新增）。~~统一主题 Select/MultiSelect 的 `offsetScrollbars: "present"` 与自动滚动条，移除壳体左右留白、选项/工作空间菜单铺满；限制滑块44px透明触摸区避免遮行。21个TSX源码盘点，GUI核对新建/邀请/管理/主Agent/接收多选/工作空间/设置创建与高级：左右空白/图标/边缘、禁用、键盘、滚动/拖轨及多选取消正常；未挂载Git/执行与旧rooms仅源码检查。相关39项行为+主题2项、Node/Studio类型、前端构建/边界/diff退出0，未重复1703全量。Verified.app仅前端更新，备份/摘要/严格签名通过；初次App未退出、随后OWNER缺失均在换资源前拒绝，恢复原有runtime并重新认证空闲后安装成功，最终epoch197身份匹配、active/unknown0，不声称初始195保持。原生右侧空白选工具/模型、左边缘选强度通过，恢复一位Claude空成员草稿，无真实消息/邀请/模型调用；fixture/tab/暂存清理、备份保留。小切片自审，既有整体门禁不抵销。详见[P9下拉记录](docs/reviews/workspace-client/P9-select-hit-area-20261112.md)及脱敏JSON，中文提交后回P7.Z。

- [x] ~~P9.CATALOG 启动预读完整工具目录。~~2026-11-12按用户要求，每client启动统一读取工具、模型及逐模型强度；新建/邀请/管理成员和切工具复用快照。StrictMode/并发请求合并、模型顺序读取、失败保留/显式重试、刷新不清空或覆盖草稿；设置环境刷新同步目录。旧实现6项红灯，补边界后最终3文件39/39；Node编译/Studio类型/前端/边界/diff退出0。GUI初始5次目录请求，增员/四工具/邀请/管理仍5次，显式刷新后10次且新模型及alpha/high保留。Verified.app仅换前端，备份/摘要/严格签名通过，其余资源不变；首次OWNER缺失安装前退出1、重开后安装成功，最终epoch195身份匹配且active/unknown0，不声称初始实例保持。原生第二成员立即可选模型，两成员草稿已恢复，无真实消息/邀请/模型调用；fixture/tab/安装暂存清理。小切片自审，未全量/外审或发布推送，详情[P9工具目录记录](docs/reviews/workspace-client/P9-tool-catalog-20261112.md)。下一步回P7.Z。

- [x] ~~P9.UI 弹窗分档与会话删除冲突修复（2026-11-12用户新增）。按确认460px/普通表单680px/复杂配置960px三档；前两档高度随内容，复杂配置稳定680px并内部滚动，所有档受视口边距限制、头部风格一致。删除确认打开时读取目标最新快照，保留revision CAS；冲突保留弹窗、中文提示/刷新再确认，不盲重试永久删除，处理中禁关闭与重复提交。沿用后端永久删除与unknown保护，不改schema/权限。先用隔离真实HTTP/GUI复现，再补删除定向测试、类型/前端构建及不同尺寸GUI，覆盖旧列表、确认后并发变化、网络失败和待停止回执；不发用户消息或删除用户会话。小范围前端自审，既有P7整体外审缺口保留；更新日志/HANDOFF、备份更新试用App、中文提交后回P7.Z。~~
  - 进度记录（2026-11-12）：旧版合成会话GUI复现REVISION_CONFLICT；新版先读最新快照、保留CAS/中文冲突/显式刷新、同requestId网络核对、停止回执不假报已删。确认460px/表单680px自适应高度，复杂960px稳定680px并受视口限制。相关43项、新删除4项、控制2项、主题1项通过；Node/前端类型/构建/边界/diff通过，未跑全量。前端自审闭合；真实用户会话只打开确认再取消，未执行删除。Verified.app仅前端更新、备份/摘要/严格签名通过，runtime实例与epoch194不变，active/unknown为0。另发现现场旧deleted记录残留，私有副本purge通过，现场原因仍待核实，移入P7.Z门禁，不声称整个硬删除验收完成。证据：[P9-UI-dialogs-20261112.md](docs/reviews/workspace-client/P9-UI-dialogs-20261112.md)、安装脱敏摘要；随本次中文提交保存。下一步P7.Z。

- 用户已明确授权按讨论实施。采用原生会话内增量输入：首次提供选中历史，此后只补新内容；重建/新成员/新通道分别引导，不共享其他成员游标。原生CLI自身续聊/压缩仍可能处理历史，不能承诺所有旧token永不再计费。
- 安全边界：保留历史、来源、附件与文件权限校验、因果/FIFO、unknown冻结和进程回收；送达账本仅在受控调用成功后记录，绑定真实私有session身份，不公开native ID，不以准备/失败/取消当已送达。旧安装没有账本时首次保守补齐一次。附件不绕过权限，图片用实际多模态输入，无法解析的普通二进制明确只提供元数据。
- 顺序实施并中文提交；开发仅跑关联测试，P9.Z统一受影响范围验收/一次集中外审，不重复既有1703项全量。只更新隔离试用App，不覆盖正式App/全局CLI、不发布/推送、保留旧用户数据。P7整体外审缺口独立保留。
- [x] ~~P9.1 原生上下文增量投递。~~私有账本位于原生绑定目录，按实际provider ID/epoch/配置指纹散列绑定；成功并核对进程后才确认已提供消息与材料，续聊不重复历史及自身回复，材料变化重新提供，新成员/通道/代际独立。旧安装无账本时保守补齐一次，不公开native ID。2026-11-12合成CLI两成员/替换epoch、实际ID重绑定/重启/未启动账本、因果队列、原生协议、附件访问和失效引用共6文件32/32通过，Node编译退出0。红灯明确捕获旧首条请求重复；自审核对确认时机、所有权和失败边界，独立审查集中P9.Z。日志[P9.md](docs/reviews/workspace-client/P9.md)，随中文提交保存；唯一下一步P9.2。
- [x] ~~P9.2 邀请历史倒序及直白文案。~~截图中的历史表按消息提交时间顺序倒序，最新在上，序号保持原编号；30条窗口/选择/CAS不变。提示改为“勾选要提供给新成员的旧记录，不选则不提供”，可访问标签同步。2026-11-12邀请测试8/8、Node编译/Studio类型/diff退出0；原断言先在旧实现红灯。自审核对排序不改快照边界或自动扩大选择；真实React交互与安装集中P9.Z。日志P9.md，中文提交后唯一下一步P9.3。
- [x] ~~P9.3 输入框发送图片和文件。~~已有/新会话直接附件按钮、浏览器拖放/粘贴、原生拖入、可移除卡片与上传反馈；首条附件稳定ID重试、默认只读给主成员。获准图片接Claude流式图像块、Codex/OpenCode私有图片暂存、agy ACP图像块，真实签名识图、单图5MiB/8张合计16MiB，base64不拼入文字prompt。图片后纯文字保持续聊通道，进程确定释放后清暂存；unknown保留待核对。原6文件46项45通过/1通道失败已修复，5文件47/47；补首条上传、限额与完整工作空间图片读取后4文件14/14通过，Node/Studio类型/前端/边界/diff退出0。复用有效证据，未全量；真实GUI/四工具图片和集中外审仍在P9.Z，不以协议fixture代替真实模型验收。日志P9.md，中文提交后唯一下一步P9.Z。
- [x] ~~P9.Z 集中验收、独立审查与隔离安装。~~2026-11-12局部验收完成。关联13文件92/92在外审修复前通过；修复图片批次和暂存回收后3文件24/24，最后生命周期顺序调整后images/context/OpenCode2三文件18/18，重叠不累加、不称最终树全量通过。四种真实CLI识别合成红图，Codex同binding纯文字追问成功，五次调用均确定释放并清理临时会话。首轮Sol240秒超时不计通过；Astra集中审查1 Must/1 Should已修复，最终workflow-20261112023652 fresh/hermetic、退出0、LGTM、decide完成。已提供材料在扣文本预算前跳过，图片当前请求优先、历史超量仅延后且不提前确认，unknown暂存保留直到可信退出证据后回收。真实GUI核对已有/首条附件、图片粘贴、缩略图/移除/发送清空、邀请36→7最近30条及刷新勾选；原生文件选择/预览/移除通过，跨窗拖入未取得可靠结果，明确未计通过。Verified.app只更新runtime/前端，备份/摘要/严格签名通过，实际停止空闲epoch191、重开epoch192认证身份匹配、active/unknown0、原会话连接/22项文件正常，无系统权限弹窗、未发用户消息或邀请。README/P9/HANDOFF及脱敏证据同步，临时服务/会话/安装暂存精确清理，备份/失败日志保留；未全量/发布/推送、未改正式App或全局CLI。详见[P9日志](docs/reviews/workspace-client/P9.md)与[验收摘要](docs/reviews/workspace-client/P9-acceptance-20261112.json)，随中文提交保存；唯一下一步回P7.Z整体外审缺口。

- [x] ~~P9.PASTE 图片首行预览（2026-11-12用户新增）。~~共享图片/文件卡片固定输入顶部，多图单行横滚、逐项移除；新会话本地图片预览与URL释放，已有附件权限以图卡盾牌浮层保留。29项定向、Node/Studio类型、前端构建/边界/diff通过；真实GUI已有/首条图片粘贴、7图+1文件横滚、移除及合成图文发送通过。Verified.app仅更新前端，备份/摘要/严格签名通过，原生⌘V预览/移除、恢复原会话，无真实消息/上传。首次OWNER缺失在换资源前拒绝，恢复原runtime后安装，最终epoch198身份匹配、active/unknown0，不声称epoch197保持。未全量/付费外审/发布推送。日志[P9图片首行](docs/reviews/workspace-client/P9-paste-image-row-20261112.md)及安装JSON；中文提交后回P7.Z，整体not_ready不变。
- 当前唯一下一步：P7.Z，既有deleted记录残留与整体独立外审缺口仍not_ready。

- [ ] P9.SYSTEM 系统操作消息（2026-11-12用户确认实施；实现与试用更新完成，独立外审待补）。沿用持久事件，补时间、操作来源、消息锚点及变更快照；覆盖创建/增减成员/切主、配置实际生效、历史选择/文件权限、暂停恢复/异常冻结、排队消息调整。系统记录与对话统一分页、稳定顺序/去重，旧版缺失时间与快照单独标注；不加入成员上下文或执行队列、不生成模型调用。先补行为红灯再实施，定向HTTP/存储/生命周期/分页/上下文/React与原生验证，集中自审与必要独立审查；只更新隔离App，中文提交后回P7.Z，不重跑全量，不关闭既有整体门禁。
  - [x] 持久事件/SDK/统一消息流实现与主控自审。按实际生效/停止状态记录，历史选择不说已送达，旧消息编辑通过有限updates同步，旧版事件不补造时间和名字。
  - [x] 红绿及关联验证：11文件103/103，最后影响范围两文件12/12、SDK独立tarball安装1/1（有重叠不累加）；Node/Studio类型、前端构建、包边界/diff退出0。真实合成GUI分页/去重/修改正文/切主详情/刷新通过，未全量。
  - [x] Verified.app五目录隔离更新、备份/摘要/严格签名与原生复验。退出后OWNER缺失使首次安装在替换前拒绝；原包恢复epoch199后认证空闲并受控停止，重开epoch200身份匹配、active/unknown0、3成员/4消息/22文件；原生真实恢复提示及旧记录标记可读，空输入，无用户消息/邀请/模型调用。暂存清理，备份保留。见[P9-system-events-20261112.md](docs/reviews/workspace-client/P9-system-events-20261112.md)及安装JSON。
  - [ ] 有效独立外审：AgentMesh优先Opus5的workflow-20261112163247及缩小范围Sol的workflow-20261112164117均180秒超时，无结论、不计通过；失败证据保留，缺口并入P7.Z，未使用Opus5.5替代身份门禁。
- 当前唯一下一步：P7.Z，补有效独立外审（含P9.SYSTEM）并核对既有deleted数据残留；整体仍not_ready。

- [x] ~~P9.SYSTEM.UI 系统单行居中与左右头像（2026-11-12用户新增）。~~系统提示去掉整块卡片，居中显示图标/标题/时间，28px单行，长标题省略；点击用浮层查看完整来源/详情，消息流行高保持。用户头像在左、成员头像在右，正文共用居中阅读列，长名称/收件人省略并保留完整提示。相关3文件33/33；最终补键盘Escape关闭后system-events-ui 3/3、Node/Studio类型及前端构建通过，重叠不累加。真实React默认/960/520宽度无横向溢出，左右头像、系统居中/固定行高、详情点击/外点/键盘验证通过。Verified.app仅更新前端，备份/摘要/严格签名及原生复验通过；初次未完全退出、随后OWNER缺失均在替换前拒绝，原安装runtime恢复epoch202后安装，最终同epoch202身份匹配、active/unknown0、3成员/5消息/22文件。未发用户消息/调用模型、未全量或重复外审；本轮临时资源清理，备份保留。见[布局验证记录](docs/reviews/workspace-client/P9-timeline-layout-20261112.md)及安装JSON。中文提交后回P7.Z，整体not_ready和P9.SYSTEM外审缺口保持。

- [x] ~~P9.MEMBER Gemini/OpenCode失败修复（2026-11-12用户截图）。~~OpenCode2全工具deny仍暴露skill元工具，真实原生记录九次错误skill调用导致严格校验拒绝；基础/隔离配置均禁用该插件。真实复验补兼容合法JSON后的固定裸`_used_`尾注，保持原生工具/动作校验。Gemini原错误在启动前，旧码合并丢细节，历史具体原因未知；原epoch202绑定/环境指纹一致且零prompt原session加载成功；安装后真实桌面环境复现PATH/终端/locale差异导致指纹误判，修复agy语义指纹，继续绑定绝对工具本体、模型/配置/代理/证书。新增精确绑定错误码、私有脱敏分阶段诊断及随会话精确删除；UI按成员delivery/turnId匹配自身错误。关联74/74、UI/协议/删除33/33、最后尾注/协议13/13、环境修复后agy/协议32/32（重叠不累加），Node/Studio类型、前端/包边界通过；两工具临时真实首轮/同session续聊共5次调用通过并完成退出清理。Verified.app仅frontend/core/runtime三目录更新，备份/摘要/严格签名通过；退出未完/OWNER缺失均替换前拒绝，原包恢复并认证停止epoch204后安装，补环境修复再仅更新runtime，最终epoch206身份匹配、active/unknown0，原生3成员/5消息/22文件及两种独立原因可读，无权限弹窗。正式OpenCode首次失败旧绑定blocked且未初始化，通过审计member.config同profile/expectedEpoch1/replaceSession安排下一次用户发送新代际，Gemini亦通过同一正式流程安排旧指纹的一次代际过渡，已明确旧工具内部记忆不继承；两位当前仍pending，不自动重发、不改写旧绑定/公开历史/失败证据。新语义指纹在原/最终runtime真实环境相同、证书漂移仍拒绝。验证脚本Receipt断言错误发生在命令提交后，后续只读核实、未重复提交。未全量/新增外审/发布推送；主控自审及清理完成。详见[P9成员失败记录](docs/reviews/workspace-client/P9-member-failures-20261112.md)和脱敏安装JSON；中文提交后唯一下一步P7.Z，整体not_ready及既有外审/deleted残留门禁保持。

- [x] ~~P9.SELECT.TAP 触控板轻触兼容实现与试用更新（2026-11-12用户明确复现条件）。~~共享ComboboxOption主键mousedown提交、随后click消重，保留独立轻触/键盘/辅助点击、禁用及成员重选回显。9项旧版6红，关联49/49、Node/Studio类型/前端构建/边界/diff通过；真实React15组事件及搜索/键盘验证通过。Verified.app仅前端更新、备份/摘要/严格签名通过；OWNER缺失首次安装替换前拒绝，原安装CLI恢复服务后安装，最终epoch207身份匹配、clients1、active/unknown0。原生按压工具/模型/强度首击与回显通过，恢复原空Claude草稿；无真实消息/邀请/模型调用、无权限弹窗。未全量/外审/发布推送；小切片自审完成，临时资源清理、备份保留。见[P9触控板记录](docs/reviews/workspace-client/P9-trackpad-tap-20261112.md)及脱敏JSON。
- [ ] P9.SELECT.TAP 物理触控板轻触验收：缺click/乱序合成路径通过，但尚无物理轻触事件日志或真人复核，不用自动化按压代替。
- [x] ~~P9.ERROR 会话错误反馈统一（2026-11-13）。~~新建/发送/邀请/成员管理共用中文原因与下一步和紧凑图标，读取断网与写操作未确认区分，未知内部输出不回显，草稿/配置保留。旧版4红，初轮44通过/1新增断言词序失败、修正后6/6；最终含工作空间UI30/30、Node/Studio类型/前端/边界/diff退出0，其余有效证据复用、不累加重叠。见[P9错误与弹窗记录](docs/reviews/workspace-client/P9-error-feedback-20261113.md)及同名JSON。
- [x] ~~P9.MEMBER.DIALOG 成员设置紧凑弹窗（2026-11-13用户截图）。~~960px固定高详情窗改为680px自然高表单，身份/切主同行、次级移除与取消/保存归入页脚、内容独立滚动；默认高度672→483px。1280/520/380 GUI、选择回显、活动/排队移除限制和模拟错误保留通过。与P9.ERROR合并仅更新Verified.app前端，备份/摘要/严格签名通过，同实例/epoch244、clients1、active/unknown0；原生五成员/三消息/零附件和profile/epoch保持，另一既有会话亦仅读核对。用户已自行创建会话，不恢复旧草稿；无保存/发送/邀请/模型调用或权限弹窗，临时服务/暂存清理、备份保留。小切片自审，未全量/外审/发布推送，正式App和全局CLI未变。
- 当前唯一下一步：真实触控板轻触复核；通过后回P7.Z有效独立外审及既有deleted残留核对，P9.SYSTEM外审及整体not_ready保持，不重复1703项全量。

- [x] ~~P9.MEMBER.LAYOUT 成员配置紧凑布局（2026-11-12用户截图）。~~配置框760→680px，标签前加“成员：”，工具/模型第一行、强度/名称第二行，窄容器单列；名称标“成员名称（可选）”及“默认使用模型自动命名”，清空恢复模型名、自定义跨模型保留。关联41/41、Node/Studio类型/前端/边界/diff退出0，GUI1280/520/380宽度及命名行为通过。Verified.app仅前端更新，备份/摘要/严格签名通过，退出确认未完两次在替换前拒绝，选择后台继续退出后安装，最终同实例/epoch207身份匹配、clients1、active/unknown0。已恢复原两位成员草稿、主成员/当前成员、空标题/输入，无真实消息/邀请/模型调用或权限弹窗；临时服务与暂存清理、备份保留。详见[P9成员布局](docs/reviews/workspace-client/P9-member-layout-20261112.md)与脱敏JSON。小切片自审，未全量/外审/发布推送。唯一下一步仍真实触控板轻触复核，通过后回P7.Z，整体not_ready。

- [x] ~~P9.MEMBER.LABEL 成员标签样式微调（2026-11-12用户截图）。~~去“成员：”冒号，改为与字段一致的小标签，增加细分隔并调整间距/垂直对齐。Studio类型/前端构建退出0，预览和原生两成员效果核对通过；纯样式不重复关联行为回归/全量/外审。Verified.app仅前端更新，备份/摘要/严格签名通过；同实例/epoch207、clients1、active/unknown0，恢复原两位成员草稿、主第一位/当前第二位、默认强度与自动名、空标题输入。无真实消息/邀请/模型调用或权限弹窗；临时服务/标签/暂存清理，备份保留。见[P9成员布局补充](docs/reviews/workspace-client/P9-member-layout-20261112.md)及同名JSON；中文提交后唯一下一步仍真实触控板轻触复核，通过后回P7.Z，整体not_ready保持。

- [x] ~~P9.HEADER.INLINE 新会话顶部字段横排（2026-11-12用户截图）。~~“主 Agent”/“会话名称（可选）”均标签在前、输入在后，默认两组同一行、窄窗口按组换行，顶栏61px。仅CSS；前端构建、1280/520/380无溢出与居中对齐、原生两成员效果通过，复用未变类型和行为证据，不重复全量/外审。Verified.app仅前端更新，备份/摘要/严格签名通过；正常退出后OWNER缺失，首次替换前拒绝，原安装CLI恢复服务后安装，最终epoch208身份匹配、clients1、active/unknown0。恢复原两位成员草稿/主第一位/当前第二位/默认强度自动名/空标题输入，无真实发送/邀请/模型调用或权限弹窗；视口/标签/夹具/暂存清理，备份保留。见[P9成员布局补充](docs/reviews/workspace-client/P9-member-layout-20261112.md)及同名JSON；中文提交后唯一下一步仍真实触控板轻触复核，通过后回P7.Z，整体not_ready保持。

- [x] ~~P9.CREATE 多成员创建扫描冲突与错误提示（2026-11-12用户截图及并发问题）。~~成员执行仍按成员并发/各自FIFO；创建API的Promise.all碰到目录双worker扫描池才报503，现按序校验后一次保存，顺序/主成员/幂等保持。父层异常交回新会话，输入区紧凑中文图标提示，无全局英文错误/溢出且草稿保留。旧版3/5人创建两项红灯；首轮45通过/1旧agy断言失败，校准测试后26/26（含五成员并发及跨会话），不累加重叠；Node/Studio类型/前端/边界/diff通过。Verified.app仅runtime/frontend更新，备份/摘要/严格签名通过；认证空闲后精确停epoch208，重开epoch209身份匹配、clients1、active/unknown0。安装包真实五工具配置在临时authority创建/顺序/配置/主成员/幂等通过，未启动执行器或调用模型；首轮stdin参数启动worker失败单独记录，改.mjs后通过。原生恢复最新五位成员、原输入、主第一位/当前第五位，无自动发送/邀请/权限弹窗；暂存/夹具精确清理、备份保留。见[P9创建校验](docs/reviews/workspace-client/P9-create-profile-20261112.md)及同名脱敏JSON。小切片自审，不重复全量/外审，不发布推送。
- [x] ~~P9.RECIPIENT 移除成员后同步清理接收人（2026-11-13用户截图）。~~父级会话草稿未同步成员状态导致失效标签残留和摘要空顿号；现按启用成员过滤显示/发送/附件并清理父缓存，保留有效顺序、文字和附件，全部失效沿用主Agent默认，parser严格拒绝失效ID/文字寻址。旧版1通过/2失败，修复后关联30/30、Node/Studio类型/前端/边界/diff退出0；真实React移除/切会话返回/重新启用不反选/模拟发送通过。Verified.app仅前端更新，备份/摘要/严格签名通过，同实例/epoch244、clients1、active/unknown0，无权限弹窗；原生恢复有效gpt→gemini→deepseek接收顺序，失效标签消失。用户自行移除后两份会话分别5/3/3/0与3/3/2/0（参与者/有效/消息/附件），profile/epoch及消息附件只读对比保持，历史移除系统记录保留，无真实发送/配置保存/邀请/模型调用。小切片自审，未全量/外审/发布推送；临时服务/标签/暂存清理、备份保留。详见[P9接收人同步](docs/reviews/workspace-client/P9-recipient-sync-20261113.md)及同名脱敏JSON，随中文提交保存。P9.SYSTEM外审及整体not_ready保持。
- [x] ~~P9.CANCEL 取消后优先复用原工具会话（2026-11-13用户确认原则）。~~
  - 原则：尽量恢复同一原生会话及上下文；取消已确认退出时不永久阻塞、不重发取消消息、不静默新建。确实无法复用时，在失败成员所在消息旁说明原因并提供显式新会话确认入口，不能只提示去设置。适用Claude/Codex/OpenCode/agy。
  - 实现：保留并校验取消时的会话身份、正常取消后允许同ID续聊；仅有匹配取消回执与进程组退出证据时恢复旧blocked绑定；未知结果/身份错配/配置漂移仍阻断。首轮尚未完成时从已验证生命周期保留原生ID。
  - 验证：四工具取消前后同ID/记忆、首轮取消、旧阻塞修复和负例；消息就地原因/重建确认/未自动重发；定向测试/类型/构建/边界，最后一次集中外审，不跑全量。
  - 审查：沿用集中外审约束，当前切片先定向验证与自审并记录；不得将未知进程或非法身份当作取消可续聊。保存脱敏日志、更新HANDOFF并中文提交；正式App/全局CLI/旧数据不改。
  - 进度记录（2026-11-13）：实现及主控自审完成。四工具受管子进程夹具覆盖首轮/续聊取消后同ID、同代际及已建立的上下文；取消不确认上下文送达、不执行半截动作，旧blocked仅凭匹配取消回执/配置/目录及当前进程组退出恢复。缺失会话就地说明原因、显式确认新建且下次发送生效；unknown保持阻断。关联6文件109/109；真实Codex暴露配置诊断误拦后，先红再修复，cancel/isolation两文件23/23，最终旧证据兼容5/5；重叠不累加，不称最终树全量。初轮关联91通过/1并发fixture时序失败，等待真实prompt边界后纳入109项通过，失败保留。Node/Studio类型/前端/边界退出0。真实Codex隔离演练seed→取消→同ID/同epoch回忆成功，取消请求仅1次；其余工具本轮为受管子进程fixture，未冒称真实模型演练。Verified.app仅frontend/core/runtime更新，备份/摘要/严格签名通过；前两次安装均替换前拒绝，恢复原包runtime后认证停止epoch245，重开epoch246身份匹配、clients1、active/unknown0。两份既有会话消息19/2及成员profile/epoch/pending、附件摘要保持；打开原会话产生正常冻结/恢复系统事件，未声称事件列表不变。原生已连接、原因就地展示、接收顺序gpt→gemini→deepseek恢复、空输入，无真实用户消息/邀请/配置保存或权限弹窗。临时GUI/真实失败夹具/安装暂存清理、备份保留。见[P9取消续聊记录](docs/reviews/workspace-client/P9-cancel-resume-20261113.md)及同名脱敏JSON；随中文提交保存。本轮未全量/独立外审/发布推送，集中审查并入P7.Z，P9.SYSTEM外审与整体not_ready保持。
  - 多人@协调仅讨论了“共同任务由主Agent协调、独立问答各自并行”的建议，尚未实施新调度；不据此合并消息、增加分类模型或将全体串行。
- 原下一步暂后移：真实触控板轻触复核、P7.Z集中有效外审（含P9.SYSTEM与取消续聊）及既有deleted残留仍未关闭。当前唯一下一步见P10末尾；不重复1703项全量。

## P10. 主Agent协调、空闲切主与信息补齐（2026-11-13方案）

状态：用户于2026-11-13确认“开干吧”，授权按已审方案实施P10。单主控顺序推进，每点定向验证、日志与中文提交，最终统一全量及集中外审；不发布推送，不改正式App/全局CLI。根plan.md是唯一计划和状态源，审查文档仅存证据。

### P10设计合同

**目标与事实。** 用户不需要任务分类、协调模式开关或额外任务表。当前`executor.ts`按有效接收人派发，`message-executions.ts:claimMessageExecution`按根消息+成员创建执行，故多@会各自产生根执行；`lifecycle.ts:applyMemberControl`直接切主，没有会话空闲守卫。已有按成员FIFO、独立并发、委派/汇总/预算、因果与历史权限过滤和按真实native session绑定的增量回执，优先扩展这些机制。

| 用户发送 | 新消息的处理合同 |
| --- | --- |
| 不@ | 接收事务冻结当时主Agent，直接处理 |
| 单个@B | 直接交B，不额外调用主Agent，不改变主身份 |
| 多个@B/C | 接收事务冻结当时主Agent及revision，只创建一个由主Agent负责的协调执行；B/C接受分工后可并行，最后由主汇总 |
| 多@包含主Agent | 主Agent自身的工作在协调回合处理，其余所选成员并行；不委派给自己造成FIFO等待 |

1. **寻址与透明性。** 新消息保存版本化路由，例如`routing.version=1`、`mode=direct|coordinated`、冻结的`coordinatorParticipantId/primaryRevision`和所选参与者。`addressedParticipantIds`保留用户选择；`effectiveParticipantIds`表示首轮真实接收者，多@时仅主Agent。内部委派记录实际接收者和根execution。schema必须联合校验根、owner、委派和实际投递的一致性，不能只改prompt。按requestId复试只返回同一记录，不新建协调执行。所有入口send/intent.submit、CLI/SDK采用同一规则；旧消息缺标记沿旧路由，不自动改投、重新解释或生成新执行。
2. **发送前可知。** 多选时输入区固定显示“由A协调，B、C参与”，包含主Agent未在@列表的情况；消息落盘后显示实际冻结身份。UI提交冻结主修订，遇到切主竞争拒绝并保留草稿，刷新后确认新的实际接收者再发；CLI/SDK公开同一预期修订字段和冲突语义。新附件的授权编辑明确列出协调者和全部所选成员；提交前runtime校验这两者的并集都能读根消息、根附件及必要显式引用的完整来源链，任一缺权限即拒绝并指出需补授权的成员，不先发送再让子调用必然失败，不隐式扩权。旧文件/历史授权不因主身份扩大。
3. **只有一个协调者。** 沿用轻量execution/delegation，不重新引入Goal/Task产品模型。协调根的派单、返工和汇总权仅属于冻结主Agent；新协作路径的子成员可用自身获准文件工具、报告结果/阻塞，但不能再委派、另建协调者或绕过根预算。允许的成员/复核者限用户此次所选成员，协调者可直接审阅，禁止自委派和依赖环。runtime校验身份与revision，模型文本不产生授权。该限制只作用于新coordinated根，不取消单@现有受控协作能力。为防跨根死锁，runtime基于根请求、成员逻辑队首及委派等待构建有界等待图；新coordinated根占队首、委派原子批次提交和派发复验时都检查。新边会成环则在落盘/启动前拒绝该批，返回`DELEGATION_WAIT_CYCLE`及仅当前调用者获准的依赖提示；保留原请求和已完成结果，不抢占/重发/取消别的根，不让任何其他根插入已开始coordinated根的主session解环。协调者可在原预算内改分工；无法改则明确等待用户处理，仍可取消释放。该防环守卫也覆盖单@根与coordinated根的交叉委派，避免旧路径绕过；队列事实变化时先复验而非只靠最初检查。
4. **并发和结果。** 主先分工、释放活动进程，再由不同成员并行；各成员所有根请求及委派共享自己的FIFO/native session互斥，不能抢占、合并消息或恢复固定2槽。新coordinated根在等待子成员期间保留主成员的逻辑队首，主无需空转、也不占活动进程槽，但后发的其他根不得先进入主的原生session；该根工具续跑/最终汇总仍使用原根队列位置，因果上界为原根加获准的自身衍生消息。根等待用户/预算或暂停也不让新根越过，须用户完成或取消释放；其他成员自己的独立请求按各自队列执行。由此避免主先处理未来R3、再用含R3私有记忆汇总旧R1，单纯过滤prompt无法消除这种污染。用户说“分别回答”也由主按本轮要求安排并行，不另起分类调用。每个被@成员须有结果或公开可核对的未参与原因，失败、取消、无授权不能伪装完成；主汇总标明实际参与、失败、未验证事项。单个子成员失败仅将该委派记failed，不提前终结新coordinated根；其他独立子成员继续，依赖失败结果的尚未启动分支取消并记依赖失败原因，不虚构结果或自动重试。全部子分支均终态且进程确认退出后，预留调用交主汇总；汇总持久成功后按实际结果记completed或failed，部分失败不能记全成功。若主自己失败或用户取消，则冻结新派发、停止在途子调用，原消息由runtime确定性展示已有结果/失败/停止情况，全部退出确认前不宣称收口，unknown继续待核对，终态后不再调模型或接受动作。预算不足沿现合同waiting/budget、显式追加或取消，不能自动当成功/失败终态；已启动子调用回执照常核对，不超额续跑。默认8次调用/累计5分钟预算覆盖主首次、成员、文件/历史读取续跑和最终汇总，预留汇总机会；耗尽显式等待用户追加，不静默扩额。
5. **总览通过按需增量获得。** 主Agent不会因单@B自动多跑一轮。之后主被唤醒时，先按`visibleConversationMessages`的加入边界、授权、附件/文件和递归来源过滤，再补它尚未接收的公开消息、结果及有来源ID的请求状态投影。单@不是私聊，但不保证所有记录都获准给主。状态投影仅有根ID、获准可见的目标/分工、执行revision、结果引用、失败/等待原因；无权限记录连敏感标题/计数也不泄露，不把完整系统审计流塞给模型。
6. **不重复历史、不跨工具搬记忆。** 复用`context-delivery.ts`的session/epoch/identity绑定；成功回合才ack，准备、失败、取消和unknown不ack。状态材料用根ID+revision去重，同一事实不会每次完整拼接。主变更不替换任何原生session；新主在下一次被调用时补获准且未读的信息，切主本身不产生模型调用。新session不能继承旧session已读账本；显式重建仍遵守P9.CANCEL的就地提示与用户确认原则。账本只是送达证据，不宣称模型永久记得或自动检测provider压缩。
7. **有界、因果一致的补齐。** 保留每回合128KiB/100条上限，当前请求及明确引用、相关B请求/结果优先，状态投影占用同一预算（最多32根/16KiB），不足仅按获准集合标记省略计数/范围，不使用原始全局序号的缺口、不透露隐藏记录数量，不承诺全局无损记忆。消息因果以当前请求的队列位置为上界：可含早先请求在本回合冻结前产生的迟到回复，不包含后发新请求及其衍生回复。冻结后到达的B结果留到后续安全回合，不后台唤醒主。状态投影同样按该因果边界和来源过滤：后发用户控制引起的最新revision不能直接穿越，无法重建边界内状态则标记该时点不可确定，不取当前快照冒充旧状态。若必要显式输入未获准或单项超限则明确阻断，不能无声省略。
8. **按需读取旧内容。** 在现有runtime工具动作协议中增加只读`context.read`，由runtime绑定当前turn的成员、session epoch、execution/root及因果边界；模型只给获准消息ID或分页游标，不能自报身份/全会话权限。每页最多50条且64KiB，仍计入同一128KiB回合上限；游标为runtime校验的opaque值，仅基于获准集合分页，防跨会话/成员/epoch/范围复用及从序号推算隐藏数量；每次复验权限与因果，来源记录进inputMessageIds。常规增量仍按送达账本去重，模型明确按ID请求重读时可在同一预算内重供必要内容，不能用“曾送达”拒绝按需查阅。超过当前限额明确续页或等待预算；不接入绕过权限的client timeline API，不额外调用摘要模型，不扩大现有1000项来源上限。长会话显式超限要给原因，不清空来源伪装成功。
9. **切主的权威守卫。** `primary.set`在与入队、turn冻结同一持久会话事务内检查当前会话无未结束请求，再CAS更新主修订并记一条系统消息。判定是所有事实的并集：排队/待选择消息、starting/running/unknown turn与delivery/attempt、active/waiting(user或budget)/paused execution及未终结委派、pendingControl/停止核对、未结束历史work。根已failed而子进程仍未确认退出也禁止。保留主逻辑队首的协作根也纳入判定。不能只看进程数或根状态；单纯queue.frozen且无未结束请求不阻塞，历史已确认终态失败不要求重做。
10. **完成/取消后才切。** 暂停不算结束，用户可继续完成或取消；取消提交只进入停止中，必须等待进程组退出和unknown核对后才解锁。仅当前conversation参与判定，其他会话不阻塞。重复设置同一主在修订校验后作为无副作用no-op，不重复事件。移除主而自动/显式选接替者也复用相同守卫；slash、API、CLI/SDK、历史分类控制入口均不得绕过。现版不做执行中协调者转交，也不改变既有work.handoff协议。对进程已被可信证据证明退出、但结果/副作用仍无法判断的unknown，以及无法继续的历史work，新增明确的用户“结束此请求（结果未核实）”命令：校验requestId、修订、停止证据，取消关联未启动项、fence全部旧动作，追加人工关闭审计并终结请求；原unknown/副作用证据保留，不改成成功、不确认上下文送达、不自动重发。idle可据这条已确认停止的关闭回执解锁，原native绑定不因关闭恢复可用。关闭粒度固定为整条根请求（requestId是这次控制操作的幂等键，目标用execution/work ID及其revision定位）；本版不支持只关闭unknown子委派后继续汇总。原消息就地说明“结束整条请求，保留已有结果，不再生成主Agent汇总”，显示关联将停止的成员；不能把子失败、自动成功或继续误写成这项操作。进程仍活着或身份/退出无法验证时，用户确认也不能绕过。当前P9没有可复用的通用unknown人工关闭命令，P10.4须补该最小入口，并在原失败处展示，而不是伪称现有能力。
11. **UI反馈。** 成员面板“设为主Agent”在不可切换时置灰，邻近提示“请先完成或取消当前请求”；停止/unknown时补具体原因和到原请求的入口，保留已有就地取消/继续能力。后端返回结构化409 `PRIMARY_CHANGE_BUSY`及受控原因，不回显内部路径；UI只展示runtime投影，陈旧界面不能绕过守卫。切主不打开额外确认弹窗，不无声取消请求。正常切主仅系统消息确认新主及“下次回复时补齐可见记录”。

**取舍。** 采用主先规划、成员并行、主汇总：多一至两次主调用但职责明确；继续多方直投无法保证唯一协调者；另加任务模式/分类模型增加理解成本和额外调用，故不采用。执行中转交需要处理中间状态和旧授权，本版用空闲守卫避免这套复杂度。主等待子成员时只释放进程、不放后发根进入同一session，以保持原根因果和上下文；代价是后发找主的请求需等该根收口，单@其他成员仍能独立执行。新增context.read服务于超限按需读取，不新建记忆数据库、自动摘要服务或跨provider私有历史迁移。

**风险与恢复。** 路由字段需可选且有版本，旧快照/队列可读且不自动重投；旧客户端不了解协调者时应拒绝受影响多@写入并提示升级，不能静默唤醒额外成员。功能关闭或回退只影响尚未提交的新请求，已落盘的coordinated根继续按原合同核对/停止，不能交回旧广播器重复执行。保留原会话与用户文件；无新依赖/数据库，不删数据，不改正式App/全局CLI，不发布推送。运行时与客户端混版须在接入能力中声明，尚无能力的写入方不得假装支持。

### P10分点实施与验收

- [x] ~~P10阶段完成门禁：P10.0–P10.5及P10.Z已闭合；既有P7.Z/P9.SYSTEM外审、真实轻触与deleted残留不因此通过。~~
- [x] ~~P10.0 方案整理及Opus 5.5独立审查（本轮文档范围）。~~
  - 产出：本节、HANDOFF和`docs/reviews/workspace-client/P10-primary-coordination-plan-review-20261113.md`证据。审查模型`a-4fe00e0b`/`claude-opus-5-5[1M]`，AgentMesh Review Gate independent；只读核对现有代码，不实现。
  - 验证：核对根计划冲突/入口/状态、`git diff --check`及外审原始结果；文档变化不跑功能测试/构建/全量。接受发现回写方案并记录依据；必要时一次定向复审。超时/无可用结论不算通过，重试后仍不可用保留needs_decision，不降级冒称外审通过。
  - 进度记录（2026-11-13）：完成方案整理和有效独立审查。首轮workflow-20261113164849超时不计；缩小范围workflow-20261113165545退出0，1 Must/4 Should逐条核对修订；修订复核workflow-20261113170127退出0、fresh/hermetic，原5项关闭、无剩余Must、允许方案进入实现，另1 Should/1 Nit（跨根等待环守卫、整根人工关闭粒度）已按建议回写并主控核对，未再次外审，不宣称最终全文LGTM。失败/原始意见/处理表/输入hash保存审查记录及同名JSON。文档差异检查通过；未跑测试/构建/全量，未改实现或安装。本轮用户只要方案，故未提交；后续按用户确认进入P10.1。
- [x] ~~P10.1 版本化路由与跨入口合同。~~
  - 依赖P10.0及用户确认实施；文件：core conversation-transport/conversations/conversation-executions、runtime api、SDK/CLI合同与文档。新增可选路由、预期主修订及能力声明，统一所有新入口；schema校验冻结协调者/所选成员/唯一根及旧消息原路由。
  - 验证：direct/coordinated、主未被@、多@含主、CAS/幂等、旧快照/待投队列不改投、混版能力拒绝，core/API/SDK/CLI定向测试及Node类型/边界。自审核对合同，外审集中P10.Z；日志/HANDOFF同步，中文提交`功能(会话)：定义主Agent协调路由合同`后才进入下一点。
  - 进度记录（2026-11-13）：版本化冻结路由、混版拒绝、预期主修订、能力声明、来源/附件并集授权、schema投递/唯一根约束及SDK/CLI合同落地。初轮6项红灯，首轮关联35/35；补充CLI/SDK/附件后37/38，唯一失败为测试夹具未挂载上传API（404），修正夹具后路由8/8，复用其余30项（含SDK独立tarball安装），不累加重叠、不称最终树全量。最终Node构建/包边界/diff通过。日志与自审见P10.1.md；未外审/安装/发布推送。中文提交后进入P10.2。
- [x] ~~P10.2 runtime唯一协调执行和成员并行。~~
  - 依赖P10.1；文件：executor、member-queue、message-executions及相关测试。根只调主，委派限选中成员/冻结主权，预算/返工/汇总/失败/取消/重启沿用原机制，主自身不排自委派。
  - 验证：主→B/C并行→主、R1等子结果时R3不先进入主session/汇总优先原位置、跨根等待图在入队/委派/派发时成环拒绝且不启动/仅显式改分工或取消后恢复、两条独立根仍按成员FIFO、主含于@、越权子委派/未选成员/自委派拒绝、预算不足、B失败C仍运行后主汇总/依赖失败分支不启动/主失败停止其余子调用/终态迟到fence、暂停取消unknown/重启冻结；定向执行测试、Node类型/边界。自审后集中P10.Z；日志/HANDOFF及中文提交`功能(runtime)：由主Agent统筹多成员请求`。
  - 进度记录（2026-11-13）：唯一协调/所选成员守卫、主逻辑队首、跨根有界等待图（入队/原子委派/派发复验）、子失败隔离与依赖取消、实际失败汇总、汇总预算预留和unknown保持已实现。首轮7项红灯后关联37/37；追加预算/取消组合46/47，唯一失败是fixture清理遇到预期WAITING_RECONCILE未断言，校准后新9/9，复用其他38项。Node构建/边界/diff退出0。日志P10.2.md，外审与全量留P10.Z，未安装发布。
- [x] ~~P10.3 增量总览、来源与有界历史读取。~~
  - 依赖P10.2；文件：context/context-delivery、执行提示/工具协议、core动作类型和相关测试。复用账本补获准的消息/结果/状态，context.read按权限/因果/预算分页，不隐式加授权。
  - 验证：先@B再找主、B晚回复、后发请求/后到控制状态不穿越、空闲切主后未读增量、重复/失败/取消不误ack、新epoch不复用旧账本、旧历史/附件/递归来源拒绝、超限/游标伪造/跨域读取、1000来源边界。受影响测试/类型/边界；自审后集中外审，日志/HANDOFF及中文提交`功能(上下文)：按需补齐主Agent可见信息`。
  - 进度记录（2026-11-13）：按真实native账本补未读消息与有来源状态；状态快照保留控制因果边界，无证据时明确不可确定，公开状态标识为opaque hash、不泄露全局序号。只读contextRead动作按冻结turn/session/epoch/root、权限/因果分页，50条/页且保守48KiB（低于64KiB上限），与128KiB/100条同预算，来源仍限1000。初轮2项红灯；首批13/13，扩展40/40；原生读夹具首轮因100条已满/内部来源递归阻断未续跑，修正内部衍生来源选取并以有剩余预算夹具验证显式重读；最终20/20含同native ID续跑，其他未变证据复用。Node/边界/diff0，未全量/外审/安装。见P10.3.md。
- [x] ~~P10.4 会话空闲守卫与切主原子性。~~
  - 依赖P10.3；文件：lifecycle/api、控制/恢复/impact投影、SDK/CLI及相关测试。复用一个权威忙碌判定，显式切主与移除主接替共用；全部入口同事务，返回受控原因。补进程已确认退出后的结果未核实人工关闭命令及修订/幂等/审计，覆盖新execution和旧work，不清除原unknown事实。
  - 验证：逐状态表、根终态但子仍运行、取消未退出/unknown、暂停waiting、仅冻结空队列、历史终态失败、其他会话忙不影响、send/freeze/切主事务竞态、移除主/slash/旧分类入口、CAS/no-op/幂等；人工关闭已退出unknown/旧work后解锁、活进程及无法核实退出拒绝、关联迟到动作fence/原证据保留/不恢复绑定。定向运行时/API/SDK/CLI与类型/边界；日志/HANDOFF、自审及中文提交`修复(会话)：仅在请求结束后允许切换主Agent`。
  - 进度记录（2026-11-13）：统一切主空闲守卫覆盖排队/待选择、turn/delivery/attempt未知、暂停/预算等待、pending及旧work；同主CAS后幂等且不重复事件，主移除同守卫。整根request.close支持execution/旧work双修订和requestId，要求私有本机退出证据并拒绝孤立未知回执，保留unknown事实/绑定且fence迟到动作，不解冻。定向首31/32暴露孤立证据误放行，修后32/32；追加分类自阻塞/协调队首残留两项红灯后扩展52/52，最终受影响28/28；重叠不累加。Node/边界/diff0。旧广播测试显式保留旧无routing夹具，新多选合同未放宽。详见P10.4.md；未全量/外审/安装发布。
- [x] ~~P10.5 客户端路由展示、附件及切主反馈。~~
  - 依赖P10.4；文件：MemberActions、Conversation/composer/接收选择/附件权限、中文错误与系统消息组件，实际路径实施前rg核对。展示由谁协调/谁参与、主修订冲突保留草稿、附件明确授权、busy禁用及原因、就地失败/结果参与状态、符合停止证据条件时的人工结束入口。
  - 验证：不@/单@无额外协调提示、多@主未入选仍可见、发送前主变化/无授权拒绝、桌面窄窗、取消停稳后自动解锁、其他会话执行不禁用、系统切主消息仅一次；定向UI/类型/前端构建及隔离交互，不覆盖正式安装。日志/HANDOFF、自审及中文提交`功能(desktop)：展示主Agent协调与安全切换状态`。
  - 进度记录（2026-11-13）：输入区解析显式/文字@展示冻结主协调与所选参与，所有新发送携带routingVersion及当前显示的主修订，冲突保留草稿并刷新；附件默认授权含未入选协调主且明确列出。消息显示落盘协调者，分工失败/未参与如实展示。成员切主及移除主按runtime忙碌投影禁用/原因/定位，轮询不重置配置草稿。整根人工结束入口和460px确认窗覆盖execution/旧work，退出未确认置灰，保留未知证据、不再汇总。五项初轮红灯；关联43通过/2旧断言不符，校准新路由合同后45/45；Node/Studio类型/前端/边界/diff0。真实React隔离GUI验证多@发送/回显、整根关闭/审计、结束后切主可用及新排队后禁用、原请求定位，1280/520布局通过。未调用模型或更新正式安装。详见P10.5.md。
- [x] ~~P10.Z 阶段收尾与集中验收。~~
  - 进度记录（2026-11-13）：P10集中验收ready。文档/API/SDK/CLI/手册同步；唯一一次全量1910项为1903通过/6旧断言失败/1平台跳过，校准后仅定向通过，原退出1保留，不称最终树重跑全量。Opus5.5 independent有效初审1 Must/5 Should/2 Nit全接受；复审关闭7项且发现补充路径3项，先复现再修复；最后workflow-20261113192105退出0/fresh/hermetic，LGTM、0 Must/Should/Nit。关联98/98及后续受影响53/53（重叠不累加）；Node/Studio类型/前端/边界、SDK独立安装、CLI隔离安装、sidecar与Rust11项证据齐备，未公开发布。真实Codex8项及最后110历史补充定向2项通过，原native复用、临时环境清理；其他3工具本轮无真实模型演练。真实React补充/完成/隐藏侧栏宽度通过。详见P10.Z.md、validation JSON与最终决策；P10可关闭，独立门禁仍not_ready。
  - 依赖所有实现点；核对README/CLI/SDK协议/手册、历史合同覆盖关系、所有片内证据和残余门禁。集中Opus 5.5 independent审实现，优先权限/因果/唯一协调/取消/并发竞态，接受发现定向修复复验并留决策；超时/失败不算通过，高风险不得自审顶替。
  - 功能全部完成后才统一执行项目要求的一次最终全量（测试/类型/构建/边界及适用分发门禁）；片内不重复全量，失败按归属定向复验并补齐未执行项，不将旧全量说成当前树全量。原生真实工具演练用独立目录/authority，复用原session、单@→主补齐、多@并行/取消和空闲切主；真实工具未验证部分必须列缺口。
  - 产出审查/验证原始证据与ready/not_ready/needs_decision结论，完成阶段日志/HANDOFF、中文提交`文档：收口主Agent协作改造验收`，保留P7.Z等独立未关闭项；不发布推送、不删旧数据。

- [x] ~~P10.NEW 新建会话首条消息默认选择全员（2026-11-13 用户反馈）。~~
  - 根因：首条 intent.submit 未显式传 participantIds，落入 runtime 默认主成员路由；首条附件也仅给主成员只读。现客户端显式选择全部启用成员，并给这些成员首条附件只读权限，多人仍沿 P10 唯一主协调；主成员不在首位、单人、稳定请求重放、上传续传、附件字节与权限均验证。已有会话不@默认主、CLI/SDK缺省及后端权限守卫不变。先保留旧行为抽出首条命令以测试，定向复现1通过/3失败；修复首轮19/20，新增权限断言漏掉服务端epoch/revision，补全精确断言后最终20/20（不累加）。Node/Studio类型/前端构建/包边界/diff退出0；仅定向验证，无全量、模型调用、外审或安装更新。README/协议及[本次记录](docs/reviews/workspace-client/P10-first-message-all-20261113.md)已同步，随中文提交保存；既有独立门禁保留。

- [x] ~~P10.CATALOG 工具目录降级与创建错误反馈修正（2026-11-13 用户反馈）。~~
  - OpenCode本机/API复验确认`zz-tokenhub/deepseek-flash`具备low/medium/high/xhigh/max；原生界面保留启动目录的仅默认结果，代码在读取失败后静默回退并缓存。具体初次触发是超时还是其他读取错误无原始日志，不能断言。现目录/强度失败带明确诊断与刷新入口，手动刷新失败保留上次成功选项、不虚构档位；启动读取一次及打开成员不重复扫描保持。
  - 本次三成员创建问题另有原因：Antigravity目录读取失败，独立ACP返回`Authentication required`，原生`agy models`也退出1且要求认证；原空目录却被当作`UNSUPPORTED_PROFILE`。现区分目录不可读/CLI需认证/确实不支持的配置，创建错误带受限成员索引、定位草稿成员并提供刷新，未绕过授权/配置校验或自动重发。7项初轮红灯、缓存1项红灯；修后关联64/64，最后UI/API补充后受影响21/21及既有Studio客户端2/2，重叠不累加。最终Node/Studio类型/前端构建/边界/diff退出0，未全量/外审/安装更新或调用模型。[证据](docs/reviews/workspace-client/P10-catalog-feedback-20261113.md)。源码修复完成；实际Antigravity认证恢复与三成员创建尚待验证。

- [x] ~~P10.INSTALL 隔离试用App安装更新（2026-11-14 用户明确授权）。~~
  - 用户暂缓agy，要求安装。`5db3151`对应已通过构建产物及此前P10能力更新至Verified.app六个变化目录，备份/摘要/严格签名通过，未重跑构建或全量。安装前App及默认runtime未运行；重开epoch259、clients1、active/unknown0，认证身份匹配，既有成员/消息/附件摘要保持。原生新会话页正常，OpenCode deepseek-flash目录五档与默认复验通过，无诊断。无发送/创建/成员配置保存/模型调用或权限弹窗，正式App与全局CLI未改。安装细节及命令退出码见[记录末节](docs/reviews/workspace-client/P10-catalog-feedback-20261113.md)。agy实际认证与三成员创建暂缓、不计通过。

### P11 最后一条用户消息修改并重新发送（2026-11-14 用户确认实施）

- 目标：最后一条公开用户消息无论排队、执行、等待、完成、暂停、取消或失败均有修改入口。点击修改仅编辑草稿，提交后才停止原请求及关联分工；确认结束后沿原成员native绑定发送修正版。未知执行允许编辑但不冒险重发；现有较早排队消息的编辑/取消保持。
- 语义：未派发时原位更新并留完整版本；已消费时保留原消息、回复和文件副作用，新消息建立修订关联，旧版本可折叠。支持修改正文、接收成员及附件；新授权必须经现有验证，不自动扩大历史/文件权限，不回退工具上下文或文件，不静默fresh fallback。会话级暂停/重启冻结不被重发解除，其他请求不受取消影响。
- [x] P11.1 持久修订协议和runtime安全重发：同事务校验最后用户消息/版本/路由/附件，幂等落盘及原根取消；新根必须等待关联进程退出，迟到动作fence、重启冻结、unknown拒绝；旧排队命令兼容。定向HTTP/调度/并发/历史权限红绿验证；同步SDK类型与接口，日志/自审/中文提交。
- [x] P11.2 客户端编辑与版本展示：最后消息常驻编辑入口，复用成员/附件交互，正文与底部草稿分离，停止等待/冲突/未知保留草稿；旧消息和回复折叠、明确修正版。类型/前端构建及定向组件/实际React交互验证，日志/HANDOFF/中文提交。
- [x] P11.Z 收尾：核对协议/手册与片内证据，补关键关联定向验证，不重跑全量；集中安全复核并将独立外审纳入既有P7.Z，不以自审关闭外审门禁。只在用户明确安排后更新试用App；不覆盖正式App/全局CLI、不发布推送。记录限制与唯一下一步、中文提交。

P11.1进度（2026-11-14）：持久修订/旧根整根取消/跨成员退出屏障/消息版本CAS及幂等、原位FIFO/完整版本、旧命令版本同步、分页更新与授权隔离已完成。新增测试首10红，补充后12过/2红修复；最终6文件73/73、Node构建退出0，日志见 docs/reviews/workspace-client/P11.md。主控自核，未全量/安装/外审。

P11.2进度（2026-11-14）：底部编辑/普通草稿分离、成员附件与slash正文、稳定envelope核对、完整会话旧回复折叠及停止等待提示完成。新增2项红灯修复后4文件53/53，类型/前端/边界通过；实际React复现并修正上传回调覆盖新正文，回执丢失仅一次修订、CAS冲突保留草稿、1280/520布局通过。日志P11.md，未全量/安装/模型调用/外审。

P11.Z进度（2026-11-14）：协议/README/SDK/内置手册同步；SDK独立tarball安装/消费方类型/HTTP与CLI隔离修订重放通过，native受控夹具同provider ID续聊且不重传旧正文。首轮40/40；自核新增2项红灯（取消等待投影/原位旧显式来源）修正后最终6文件37/37，重叠不累加。最终Node/Studio类型/前端/边界/diff0，记录P11.md及P11-acceptance-20261114.json；未全量/真实模型/付费外审/安装/发布推送。P11实现完成，独立外审并入P7.Z且不计通过。

- [x] P11.NAV 左上角侧栏按钮优化（2026-11-14 用户截图）：保留仅切换左侧会话栏及其分隔条的行为，换成24px SVG、38×32px按钮，展开/收起方向和提示随状态变化，aria-controls仅关联会话栏。当前源码隔离复现未出现“所有列消失”，不虚构根因；四列核对另发现正文CSS最小300px与布局预算280px冲突，已消除12px跨预览区遮挡。实际React验证收起后消息/草稿/预览标签/文件搜索保留、文件树开关独立、重载恢复隐藏偏好；Node/Studio类型与前端构建、8项导航/预览/布局/存储定向及包边界通过。证据见[P11.md](docs/reviews/workspace-client/P11.md)末节及screenshots/P11-navigation-*.jpg。未新增镜像样式测试、未全量/模型调用/外审或更新试用App；原安装包现象尚未在原生App复验，随本片中文提交保存。

- [x] P11.REPLY 发送后的回复格式校验失败（2026-11-14 用户截图）：真实原始回复离线复现，主Agent两条分工缺省dependsOn，错误hash与现场一致；原生进程退出0、身份/活动正常，尚未派发。provider边界仅归一缺省依赖为空数组，显式非法字段/核心schema及权限/环/预算守卫保持。格式错误单独提示PROVIDER_RESPONSE_INVALID，失败不执行动作/确认账本，但保留已确认的原session；旧blocked仅凭匹配私有解析诊断/完整同机退出证据续用，不释放pending或自动重放。红灯8项明确复现后，关联7文件102/102，补充实际解析→B/C并行/主FIFO与汇总等协调9/9；Node/Studio类型/前端/边界/diff退出0，证据见[P11回复格式记录](docs/reviews/workspace-client/P11-reply-format-20261114.md)及同名JSON。原始回复仅离线检查，现场用户绑定/消息未改，无全量/模型调用/外审/安装/发布推送。试用App尚未安装本片及P11/侧栏修复，用户明确安排后更新并原生复验；随本片中文提交保存。

- [x] P11.INSTALL 用户授权更新（2026-11-16）：`70e1159`及此前消息修订/侧栏优化已更新Verified.app；15份相关源码摘要与已有验证匹配，复用有效证据、不重跑全量/构建。仅frontend/core/runtime/sdk四目录，备份/源暂存安装摘要/严格签名通过，暂存清理。首次因App未退出替换前拒绝，随后退出完成且OWNER已不存在，未发终止信号或影响其他客户端；重开及原生复验epoch460/clients1/active0/unknown0，认证身份匹配。两份持久会话成员/消息/附件摘要保持；原会话连接、修改消息入口、侧栏仅隐藏导航且正文/文件树保留、展开恢复通过，无权限弹窗/真实消息重发/模型调用。详见[P11安装节](docs/reviews/workspace-client/P11.md)及[P11-install-20261116.json](docs/reviews/workspace-client/P11-install-20261116.json)。正式App/全局CLI未改，无发布推送/付费外审；随中文提交保存。

- [x] P11.WORKSPACE.IDENTITY（2026-11-24）修复 macOS 挂载设备号变化后消息未启动、文件树无法读取。用卷 UUID、目录 inode 和创建时间识别原目录，旧登记可在文件面板重新选择原目录并保留工作空间 ID。旧成员续聊要求公开和私有绑定都匹配已确认的卷与目录，原会话的历史、待核对状态和重发选择保留。
- 验证记录：`npm run build:node`、`npm run build --workspace @agentmesh/studio-web`、`npm run check:boundaries` 与差异检查通过。10 个关联测试文件首轮 74/75，唯一失败是新夹具把执行目录当成绑定记录目录。修正夹具后，仅复验增量投递与 Git worktree 两个文件，13/13 通过，包括按原 ID 续聊和避免重复传图。没有重跑全量。
- 安装复验：仅更新原 Verified.app，严格签名和四组安装资源摘要通过。用系统文件夹选择器重新确认原项目，原工作空间 ID 保留，原生窗口及认证文件接口恢复，根目录 22 项。两份会话的成员、绑定、消息及附件摘要与更新前相同。服务 epoch 466，客户端 1，进行中及待核对调用均为 0。旧失败消息未重发，无真实模型调用。

- [x] P11.RECIPIENT.DISMISS（2026-11-24）点击成员选择区外部自动收起。原生试用窗口验证了连续选择三位成员、单击消息框后面板关闭且输入框获得焦点、接收名单保留。Studio 类型检查及前端构建通过，Verified.app 前端已更新并通过签名及安装摘要核对。

- [x] P11.RECIPIENT.POPOVER（2026-11-24）「选择成员」现在在按钮上方弹出紧凑的多选列表。摘要保持单行，勾选标在成员右侧。附件接收人说明移到附件按钮的悬停提示。Node 和 Studio 构建、15 项定向回归通过。已更新 Verified.app，原生窗口验证连续勾选三位成员、浮层位置，以及点击输入框收起并保留选择和焦点。

- [x] P11.COMPOSER.PAUSE（2026-11-24）移除会话右上角重复的删除入口，保留侧栏确认删除。输入框右下角空闲时发送，执行或排队时暂停整个会话，暂停后原位继续。草稿可保留，执行期间仍可给其他成员发送消息。
- 验证记录：Node、Studio 构建通过，输入框控制、连接恢复、删除、执行、改发和接收人六组定向测试 35/35。已更新原 Verified.app，安装签名、前端资源及会话历史摘要核对通过。原生空闲窗口已确认发送按钮、侧栏删除入口及顶栏菜单移除，已还原三位接收人的原选择顺序。暂停和继续使用测试数据验证。

- [x] P11.SIDEBAR.FEEDBACK（2026-11-24）面板按钮按实际展开状态保持高亮，工作空间「＋」在悬停、键盘聚焦时突出，禁用时无悬停反馈。
- 验证记录：Studio 类型检查及前端构建通过。在旧包复现面板开关同色和加号悬停无变化；用新包在隔离浏览器实测开关、重新展开、鼠标移入/移出及禁用悬停。原 Verified.app 已更新并核对签名、资源与会话数据摘要；原生窗口开关文件面板后恢复原面板和接收人选择。本次仅改样式，未跑全量。

- [x] P11.QUIET.RECONNECT（2026-11-25）桌面聊天隐藏服务重启冻结和桌面自动继续的技术记录，原始事件、分页游标和手动暂停/继续保留。空闲重连在会话标题显示；排队或结果未知在相应消息说明，未确认操作仍提示，不改投递或重试策略。旧记录按同一规则展示，不迁移、删除数据。
- 验证记录：Node 与 Studio 构建通过；系统事件、分页、恢复、输入框控制与消息执行 5 组定向回归 37/37。用现有会话只读回放：截图对应 8 条原始事件仍存在，聊天显示 0 条，所有消息 ID 及顺序一致。仅更新原 Verified.app 的前端；原生窗口核对正文可见、重连行数为 0，签名、资源与业务数据摘要通过，共享服务保持 epoch 505。未跑全量。
- 频率排查：截图 08:41、08:57、09:29、09:57 的冻结（按截图时区）均距 macOS 深度睡眠维护唤醒不超过 5 秒，桌面及代理进程启动于前一天。已安装后台使用 20 秒心跳、60 秒租约、5 分钟空闲回收；在隔离 runtime 缩短阈值复现「正常续约不换实例，停止续约后空闲退出，再连接则实例更换」。这是符合现场的解释，缺当时旧进程的退出原因，不能断定每次均为空闲回收或崩溃。可在后续生命周期修复中记录退出原因、给唤醒后的桌面续约机会，并验证真正无客户端时仍正常退出。

- [x] P11.REPLY.MARKDOWN（2026-11-25）工作空间聊天中的成员回复复用已有 Markdown 渲染器，旧消息即时生效，保留聊天换行；用户原文、内部提示和投递数据保持原状。
- 验证：`npm run build` 通过；会话界面、修改历史、产物与 Markdown 预览定向 36/36。更新已有 Verified.app 前后对照截图对应的同一条历史回复：原生窗口从字面 `**接下来**` 和纯文本短横线变为无星号的「接下来」和可识别的列表。安装资源和会话数据摘要核对通过，无需重发，未跑全量。

- [x] P11.CHAT.SPACE（2026-11-25）宽聊天列将标题、成员及状态合为一行；窄列分两行，成员单行横向滚动。接收人并入底部工具栏，空输入从一行起按草稿长高。保持消息字号、行距和附件首行。
- 验证：`npm run build` 及会话界面、接收人、发送/暂停与编辑 37/37 通过。用同一前端页面与固定消息对比修改前后：1360×736 的消息区从 332 增至 533 px，含文件栏的 466 px 窄聊天列从 103 增至 397 px，900×500 矮窗口从 63 增至 297 px；已验证长草稿、勾选接收人与最后一位成员可操作。Verified.app 已更新，同一原生窗口空输入高度从 77 降至 31，已有会话、接收人及文件面板开合恢复。未跑全量。

- [x] P11.CHAT.AVATARS（2026-11-25）顶部成员只显示圆形首字头像，悬停或键盘聚焦显示完整名字和主 Agent 身份，点击打开成员设置。新会话与已有会话输入框默认两行，可随草稿增长。
- 验证：`npm run build --workspace @agentmesh/studio-web` 通过。隔离浏览器在 1360×736、1050×620、900×500 三种尺寸核对 3/5 位成员、全名提示、成员设置和两个输入框的多行滚动。原 Verified.app 前端已更新并复验，已有会话空输入区从 31 增至 54 像素，后台仍为 epoch 506，持久消息及成员摘要一致。仅做定向验证。

- [x] P11.COMPOSER.FOCUS（2026-11-25）新会话与已有会话的消息输入区共用外框焦点样式，移除内部文字区域的聚焦光圈。`npm run build:studio-frontend` 通过，隔离浏览器分别用鼠标和 Tab 验证内层无边线或阴影、外框随焦点变色，两行输入高度稳定。Verified.app 已更新，原会话、接收人和文件面板状态已核对，后台实例保持不变。

- [x] P11.FILES.WIDTH（2026-11-25）右侧文件树默认宽度从 330px 调为 300px。构建 `npm run build:studio-frontend` 通过，`workspace-storage.test` 定向 4/4 通过。浏览器实测初始 300px，拖至 355px 后重载保留，双击分隔线恢复 300px。已更新 Verified.app 并核对原会话连接。

- [x] P11.DRAFT.PRIMARY（2026-11-25）新会话输入栏成员摘要将「主 Agent」标记紧邻当前主成员名称并置于首位，仅调整显示顺序。Studio Web 构建通过；隔离浏览器验证空列表、单人、多人切换、删除主成员以及窄窗口回显。已按用户确认替换并重开 Verified.app，安装资源和签名校验通过，后台保持 epoch 509。原生窗口恢复了三位成员的工具、模型和思考强度，收起配置后显示「主 Agent gpt-6.2-sol」。

- [x] P11.DRAFT.POINTER（2026-11-25）成员摘要显示单字「主」，所有名字均用顿号分隔。全局检查 Studio 的交互控件并调整悬停光标。可搜索下拉框未聚焦时显示小手，输入时显示文本光标。Studio Web 构建通过，Chromium 和 WebKit 定向验证按钮、快捷键区域、下拉选项、禁用发送、筛选和分隔线。Verified.app 已替换，原生前台窗口确认两个新会话入口显示系统小手，三位成员配置已恢复并核对。

- [x] P11.DESKTOP.TITLEBAR（2026-11-25）macOS 试用版将原生标题栏与面板开关合为 40px 高的一行，保留系统窗口按钮，AgentMesh 标题居中显示一次。
- 验证：Studio Web 构建及 `cargo build --locked` 通过，已更新 Verified.app。在同一 1352×762 原生窗口，会话标题距窗口顶部由 86 减至 48，内容多出 38 个逻辑像素。实测左右开关各收起、展开一次且窗口不移位，拖动顶部空白区后可恢复原位。原会话、接收人及文件栏状态核对通过，共享后台保持 epoch 509。仅做定向验证。

- [x] P11.CHAT.ICONS（2026-11-25）左右面板开关改用 18px 灰蓝图标，保留 38×32px 点击区。会话副标题移除重复的工作空间名，新会话与已有会话共用 32px 加号附件按钮。
- 验证：Studio Web 类型检查及前端构建通过。在三种窗口尺寸验证开关、会话副标题及两个输入框的文件选择器，鼠标和键盘均可操作。Verified.app 已更新，原生窗口已核对附件入口、副标题、原会话、接收人和文件栏状态。

- [x] P11.CHAT.COPY.WIDTH（2026-11-25）已启用的成员为一人时显示「单人会话」，多人显示「团队会话」。新会话页移除顶部标题栏和中央问句下方的说明。右侧文件树默认宽度从 300px 调为 260px，双击分隔线可恢复默认宽度。
- 验证：`npm run build` 通过，工作区布局与存储定向测试 4/4 通过。浏览器分别验证单人和团队会话、空白新建页、文件树 260px 拖至 315px 后重载保留并双击恢复。原 Verified.app 已更新，原生窗口实测文件树 260px，并核对团队副标题与新会话页。

- [x] P11.DRAFT.WORKSPACE（2026-11-25）顶部「新会话」打开未选择工作空间的草稿，分组加号预选对应工作空间。文件搜索框使用 20px 放大镜，点击图标可直接输入。
- 验证：Studio Web 类型检查与构建通过。浏览器验证延迟加载工作空间、从已有会话进入、手动选择与分组加号、未选工作空间时阻止发送，以及点击放大镜后按文件名搜索。Verified.app 已更新，原会话已连接，接收人、文件面板和会话数据摘要核对通过。

- [x] P11.DESKTOP.RESUME（2026-11-25）macOS 更换试用 App 后，成员会话现在忽略本 App 的临时启动标识；旧绑定通过重算完整旧指纹迁移，保留会话 ID、回执和重复投递保护。
- 验证：`npm run build:node` 与四组隔离定向测试 41/41。复现 17:37 的未启动，单独替换旧 XPC 标识即可重算持久化指纹。Verified.app epoch 511 中对原消息执行一次正常 retry，Codex resume 原生会话正常退出并生成两项分工。团队执行未完成：下游分工遇到已替换消息的历史引用，汇总前 Codex 市场版本另有真实变化。当前跟进分工与汇总，既有 P7.Z 门禁保留。

- [x] P11.REVISED.DELEGATION（2026-11-25）修订请求派发给团队时保留旧消息的来源校验，正文只带有效版本。已确认未启动的分工可逐项重试，原协调计划不重复执行；先前未启动的汇总由新回执重新生成。
- 验证：Node 构建、上下文/修订/投递 24 项及协调/执行 23 项通过。Verified.app epoch 512 在原请求中分别重试两项分工，Claude 与 OpenCode 均复用原生会话、正常退出并提交结果。下一步处理汇总前的 Codex 市场配置刷新；不重发成员工作。

- [x] P11.CODEX.MARKETPLACE.RESUME（2026-11-25）macOS Codex 普通会话遇到一次本地 Git 插件市场刷新，可核对完整旧配置摘要、市场描述与已安装或启用插件的 Git 文件树。只有相同配置下未安装插件的版本更新通过核对，找不到旧证据、模型或启用插件内容变化仍拦截续聊。
- 验证：Node 构建和三组定向测试 32/32。试用 App（epoch 513）仅重试已确认未启动的汇总步骤。17:37 的原请求保留原 ID，三个成员均用 resume 完成，两个分工均为 done，主成员汇总写入第 20 条消息，整条执行为 completed。未跑全量。下一步回到计划原有的 P7.Z 独立门禁。

- [x] P11.CODEX.PROGRESS.FINAL（2026-11-25）处理 Codex 单轮先报进度、再给最终回复的 JSONL 输出。仅提取完成前最后一条回复，拒绝重复消息 ID、多轮混合以及没有正常结束的输出。
- 验证：使用本机 Codex CLI 0.167.0 连接本地模拟服务，得到两个不同 ID 的 agent_message，旧解析器拒绝，新解析器取到最终回复。Node 构建通过。四组定向回归首次 61/74，13 个启动测试遇到既有许可目录记录；通过项目隔离入口重跑所属 adapter-invocation 文件 32/32。已更新原 Verified.app。核对现场原生会话身份、任务完成记录、最终文本与进程退出回执后，通过已有恢复接口恢复该主成员原会话的可用状态。已有消息未重发，历史执行状态保留。

- [x] P11.CHAT.MENTION.ALL（2026-11-25）团队会话的 `@` 候选首行显示「所有人」。鼠标点击、回车选择或输入 `@所有人 正文` 都使用当前启用成员的 ID，并沿用主 Agent 协调。
- 验证：`npm run build` 通过，接收人、多人协调与会话命令三组定向测试 14/14。隔离浏览器核对 5 种输入路径的实际请求正文和收件人（含单人成员、已退出成员过滤）。已更新本机 Verified.app，恢复原 `@` 草稿后，在原会话确认首行显示「所有人 全部 3 位成员」。本次只跑定向验证。

- [x] P11.DESKTOP.DOCK.UNREAD（2026-11-25）macOS Dock 图标用红点表示有未读消息。成员回复和其他客户端新发的消息参与判断；自己的发送、系统事件、内部派发不计。只有对应会话处于前台且时间线底部可见才确认已读。按 App 持久保存各会话的已读位置，第一次启用以已有历史为起点。观察消息不启动 runtime、不续租、不重置空闲计时。
- 验证：Node/Web 构建、sidecar 分发和包边界通过；14 项桌面生命周期测试、3 项未读专项、11 项 Rust 测试通过。未读专项首轮有一项使用了 macOS 临时目录的符号链接，改用真实隔离路径后该组 3/3。隔离原生 App 关闭窗口后收到消息，Dock 出现红点；读一个会话后保留，读完最后一个才消失。浏览器验证翻看旧记录时不会提前清除。Verified.app 已更新，原会话、收件人、文件栏及历史摘要核对通过。下一步仍为 P7.Z 集中门禁。

- [x] P11.IMAGE.SIZE（2026-11-25）桌面会话附件原图单张 32 MiB、每条消息最多 8 张合计 64 MiB；原图原样保留。已获授权的大图由 runtime 按需生成不超过 2 MiB 的模型副本，注明动图首帧，继续遵守每回合 16 MiB 的投递预算。续聊按原图摘要判断是否已投递。
- 验证：`npm run build`、包边界和 sidecar 分发构建通过；图片、上传和上下文投递三组定向测试 18/18。原 Verified.app 已更新，后台新实例 epoch 506、会话数据摘要一致。使用安装资源和隔离数据验证：已有/新会话粘贴 7.34 MiB PNG 均正常预览，分块上传字节一致；包内 Node 将其转为 1600×1600 的模型输入，可解码。未调用真实模型，未跑全量。

### 休眠唤醒后后台反复切换实例：候选方案（2026-11-25，仅讨论）

Opus 5.5 只读讨论：已安装 AgentMesh，配置 a-4fe00e0b（claude-opus-5-5[1M]），调用 call-20261125104033 成功；主控复核并采纳分两步推进。本提案不变更现有阶段状态或门禁。

1. **先拿到退出原因，保持行为不变。** 截图中的四次冻结距系统维护唤醒均不超过 5 秒；桌面和原生代理进程未重启，旧 runtime 的退出原因没有记录。缩短阈值的隔离复现仅证明心跳丢失可导致闲置回收。给 runtime 与桌面代理加有界本地生命周期记录：按实例代次分别记启动、主动释放、租约自然过期、续约失败、发起退出（空闲/显式停止/信号）和退出完成。无可信结束记录就标未知，不推断崩溃；不把正常心跳逐条写盘。仅存枚举、计数、时长等必要元数据；两种时钟只对同一进程取差用于诊断，不跨实例计算期限。设置条数和容量上限，诊断写入失败不阻塞业务和退出。观察时与系统睡眠日志按时间独立对照。
2. **只有证据符合才改变回收。** 若显示最后一个仍注册的桌面租约自然过期→空闲回收→随后桌面重新注册，则在隔离 App 的开关下试验一次宽限：由 runtime 在首次清理后租约数从有到无时记单调时间，最多给一个现有空闲周期（5 分钟，候选值）。多窗口只在最后一个租约消失时考虑；以租约来源及最后有效期判断，不能依赖集合遍历顺序。状态查询、重复清理、无凭证探测不能刷新期限；过期凭证不能复活，桌面重新注册。保留现有工作、HTTP 和关闭前异步复查；在检查期间注册或有新工作须重新判定。主动释放、显式停止、没有桌面租约的普通 CLI 都不新增宽限。若确认是错误的可见性通知或其他退出路径，修对应路径，不打开这个开关。不主动唤醒电脑，不改执行重试策略。
3. **验收与退路。** 先按缩短阈值或可控时钟覆盖：宽限内新注册复用同一实例；无人回来超时依旧退出；多客户端及主动释放；状态轮询不能保活；关闭检查期间有新工作；结果未知不会自动重发。再用独立 App 做自然合盖/开盖与维护唤醒对照：记录原实例、退出原因和下一次注册；正常恢复窗口内不换实例，超期退出可解释；未观察到的场景不计通过。若没有识别出根因，只保留诊断。行为开关可单独回退，不改会话数据，不改正式 App 或全局 CLI。

- [x] P11.DESKTOP.DOCK.COUNT（2026-11-25）Dock 显示跨会话未读消息的实际条数。复用已读位置，只按新增的公开成员回复及外部客户端投递序号计数。关窗监听不持有租约。隔离原生演练中，关窗收两条加一条显示 3，分别阅读后为 1、0。定向收件箱测试、Rust 11 项通过。下一片为普通回复和受限历史读取协议兼容。

- [x] P11.REPLY.HISTORY（2026-11-25）GLM 依旧版提示返回只读历史请求时缺 `text`，DeepSeek 普通轮次只返回 `text`。两种返回的解析错误摘要均与本机回执一致。修正提示示例，兼容这两种已知格式，保留操作、授权及范围校验。安装包解析器重放原始输出通过，未重发历史消息。协调提示区分查证与分析给定材料，未开放新的工具权限。下一片为请求异常展示。

- [x] P11.REPLY.STATUS（2026-11-25）按请求把状态挂到对应回复，已汇总时只提示缺失的成员结果；无回复仍可看到失败，结果待核对时才展示人工结束操作。截图中 Codex 在 binding.claim 因配置指纹不符而未启动，成员配置与上次成功调用相同，差异字段未得到证明。Verified.app 已更新，原生确认原会话、收件人和文件面板，持久消息及绑定摘要一致。`npm run build`、前端类型、包边界及严格签名通过；8 个 Node 定向文件 74/76 通过，另外两项为旧分栏宽度及旧成员按钮文案断言，已在修改前 98d19d8 的独立副本复现。不计全量验收。本轮证据目录 `/private/tmp/am-inbox-results.es4bGd`（final-tests.log、baseline-ui.log、smoke-result.log、installed-ui.log、install.log）。后续回到下述既有门禁。

- [x] P11.ATTACHMENT.FORMATS（2026-11-25）附件预览、工作空间文件读取和成员投递统一识别正文。支持 UTF-8、带 BOM 的 UTF-16 LE/BE、常见中文文本的 GBK/GB18030，包括 TXT/TEXT、Markdown、CSV/TSV、JSON/JSONL、YAML、XML、日志、配置和源码。PDF 提取文字层，DOCX 提取主文档正文。损坏、加密、无可读正文或超过上限时提供原因。保留原件、权限与每轮 64 KiB 文本预算。文档解析最多读取 16 MiB 原件、PDF 前 80 页，未做 OCR 或 Excel 工作簿提取。
- 定向验证通过。Node 构建、Studio 前端类型和构建、包边界及 sidecar 分发均通过，12 个测试文件 51/51。SDK 实际上传、工作空间及附件 HTTP 预览、授权成员投递和未授权拒绝均覆盖。用同一份 UTF-16 中文、GBK CSV、双页 PDF 和 DOCX 对照原试用版，旧版只给元数据，新安装包的自带 Node 读出四份正文；另验无文字层、密码 PDF 和字符边界。更新现有 Verified.app，签名和资源摘要一致，原生会话重连、收件人及文件面板恢复。证据在 /private/tmp/am-file-content.HQ36TT（baseline.log、final-test.log、installed-replay.log、install.log）。本片未跑全量，下一步回到既有 P7.Z 门禁。

- [x] P11.CHAT.GUTTERS（2026-11-25）聊天正文与输入框共用随聊天列宽变化的 10–26px 边距；取消消息列表及旧版本的固定最大宽度，头像只占标题行。
- 验证：`npm run build:studio-frontend` 通过。用相同会话页面比较旧安装资源和新构建，846px 聊天列两侧各从 103px 降到 17px，正文从 639px 增到 812px；450px、1554px 聊天列分别保留 10px、26px。实测拖动文件分栏、开关文件树和长代码行，消息与输入框两端对齐，聊天列无横向溢出。已更新原 Verified.app，核对签名、前端资源、会话重连及收件人，后台仍为 epoch 517。证据在 /private/tmp/am-chat-gutters.W1ntll。仅做定向验证，后续回到下述既有门禁。

- [x] P11.CHAT.ACTIONS（2026-11-25）修改消息、暂停和发送改用图标，悬停可查看操作。消息旁的暂停控制这条请求，输入框旁的暂停控制整个会话。消息框及附属操作与本方姓名对齐，保留聊天区已有外边距。
- 验证：`npm run build`、Studio 前端类型检查和 20 项定向测试通过。浏览器实测普通发送、运行中追加发送、单请求及会话暂停、修改重发和新会话发送入口。450–1554px 聊天列中，双方消息各自从头像一侧缩进 31px。拖动分栏、开关文件树及长代码行无横向溢出。已更新原 Verified.app，核对会话重连、收件人、文件面板和数据摘要，后台仍为 epoch 517。日志在 `/private/tmp/am-chat-actions.G24HuP`。

- [x] P11.CHAT.MESSAGE.META（2026-11-26）把发送时间移到每条消息底部，可修改时排在小铅笔右侧。桌面悬停或键盘焦点进入该条消息时显示，纯触屏保留入口。铅笔图形 13px，点击范围 24px。
- 验证：构建、前端类型检查及消息修订和时间线定向测试 8/8 通过。浏览器核对每条消息独立显隐、悬停前后位置一致、键盘进入修改、排队编辑和取消，以及模拟触屏点击。已更新原 Verified.app，确认原会话重连、收件人、文件面板和业务数据摘要一致。日志在 `/private/tmp/am-message-meta.kXSimq`。

- [x] P11.CHAT.COPY.LINKS（2026-11-26）自己的消息居右、成员回复居左。头像、短气泡、附件和悬停操作跟随发送方。复制位于修改前，保留消息正文原文，成功后短暂显示对勾。支持 Markdown 网页引用和独立 HTTP(S) 网址，桌面端交给系统默认浏览器打开。
- 验证：前端构建与类型检查、定向消息与 Markdown 渲染测试、桌面能力配置检查，以及 12 项 Rust 测试通过。鼠标和模拟触屏分别核对左右布局、两类消息的剪贴板原文和网页端新标签。隔离原生会话点击链接后，系统 Chrome 请求了预期的本机路径和查询参数，聊天窗口仍停留在会话。原 Verified.app 已更新，原会话和文件面板恢复、原生链接可见、签名和历史摘要核对通过。证据在 `/private/tmp/am-chat-links.UbJ7qh`。

- [x] P11.CHAT.COORDINATION（2026-11-26）输入框底栏增加会话级「主 Agent 全程协调」。新会话默认开启，旧会话缺字段时按关闭处理。开启时主成员固定勾选，只选 B 时由主 Agent 协调 B。关闭时只选 B、C 就分别直发，两人可并行；留空、显式选主或所有人仍由主接收。切换只影响之后发送的消息，修改重发按新的发送设置核对。时间线发送人名 14px、角色及收件人 12px、头像 27px。
- 验证：Node 与 Studio 构建、Studio 类型、包边界及 sidecar 校验通过。定向测试共 95 个不同用例，首次消息修订 21 项有两项依赖原先隐式分工，明确直发设置与主成员寻址后，运行时关联复验 57/57。隔离 HTTP 与执行器验证 B/C 同时运行、单选 B 经主分工再汇总、切换不改投已接收消息，及移除成员只取消其自身投递。浏览器验证两种宽度下的勾选、实际请求和字号。已更新原 Verified.app，恢复原会话、文件面板和收件人，安装资源、签名和业务历史摘要核对通过；日志在 /private/tmp/am-primary-coordination.scizWR。未跑全量。下一步回到下述既有门禁。

- [x] P11.CHAT.PANELS（2026-11-26）文件树每次打开窗口时收起，同一窗口切换会话时沿用当前展开状态，记住手动调整的宽度。左侧工作空间保留可折叠的文件夹入口，移除前置箭头。聊天隐藏新旧协调开关记录，底部开关和审计事件保留。
- 验证：`npm run build`、Studio 类型检查、聊天分页和布局相关定向测试 12/12 通过。浏览器实测首次启动、带旧展开偏好的重开、分栏调宽、切换会话、分组折叠，以及切换协调后仍只显示创建记录。已更新本机 Verified.app，原会话及收件人恢复，文件树收起，签名、资源及业务历史摘要核对通过，后台 epoch 520。日志在 `/private/tmp/am-workspace-chrome.dmODJP`。

- [x] P11.CHAT.COORDINATION.MENU（2026-11-26）普通发送及修改重发的「主 Agent 全程协调」移至「选择成员」弹层标题右侧，切换时可直接查看主成员的勾选状态。新建团队在成员配置内设置，默认开启。
- 验证：Studio 前端构建及类型检查通过。1360px 桌面与 460px 模拟触屏实测弹层定位、键盘或轻点切换、主成员锁定、协调或直发的请求参数、修改重发入口和点击外部关闭。新建团队验证单人时隐藏、添加第二位后默认开启、关闭并重开配置可保留选择。已更新本机 Verified.app 并核对资源、签名、业务历史及重连，后台 epoch 520。日志在 `/private/tmp/am-coordination-menu.M755Bl`。

- [x] P11.CHAT.HISTORY.PICKER（2026-11-26）向上滚动接近顶部自动补读旧消息，同一分页游标只发一个并行请求，补页时保留阅读位置；到头后停止，失败可继续上滚重试。成员选择弹层顶部加分隔线。勾选和协调开关在弹层内预览，关闭时按最终组合应用；切回原值不提交，协调设置被拒绝时保留原收件人。
- 验证：构建、Studio 类型检查和 18 项定向测试通过。浏览器实测连续上滚去重、短首屏、实际滚轮、原消息位置、失败重试和读尽停止；宽窄窗口核对点外部、再次点入口和 Esc 关闭、普通发送及修改消息的收件人，设置失败时原组合仍有效。本机 Verified.app 已更新，原生重开恢复原会话并核对弹层关闭前后摘要、签名、资源及业务历史，后台 epoch 520。日志在 `/private/tmp/am-history-picker.oO05zt`。

- [x] P11.CHAT.HEADER（2026-11-26）会话顶部居中排列成员头像，末尾的虚线加号邀请成员。右上角「会话信息」可查看工作空间、状态、协调设置及各成员配置。侧栏会话名与工作空间名左对齐，移除名称两侧的点。
- 验证：Studio 前端构建、类型检查通过。浏览器覆盖单人、五人、暂停会话、窄窗口和展开文件栏；五组布局的成员区中心与聊天列中心偏差均为 0px，邀请、成员设置及会话信息均可打开。已更新本机 Verified.app，原生打开并关闭信息弹窗，核对签名、资源、业务历史和原收件人。日志在 `/private/tmp/am-conversation-header.uGW8zl`。

- [x] P11.CHAT.INFO（2026-11-26）与 Opus 5.5 只读讨论（`call-20261126100349`）后，将会话信息收敛为概览、成员、附件三页。概览显示可核实的创建时间与执行目录；成员页区分当前和已退出成员，旧记录按当前成员会话的选择去重；会话附件可直接预览。不重复聊天时间线。弹窗常规尺寸 720 × 520，窄屏适配，页内滚动。
- 验证：Studio 前端构建、类型检查及四组浏览器场景通过，核对页签等高、键盘切换、关闭回焦、旧记录计数、缺失时间和桌面/窄屏重复预览同一附件。当前安装的试用版仍是上一提交版本。本轮验证和讨论记录在 `/private/tmp/am-conversation-info.cGdruE`。

- [x] P11.CHAT.INFO.ACTIVITY（2026-11-26）会话信息增加第四个页签「最近动态」。按发生顺序从新到旧查看最近 30 条会话变更，可展开成员、主 Agent、协调设置、旧记录选择、权限及手动暂停或恢复的详情。过滤后台自动冻融与逐条消息操作。只在查看页签时请求，打开期间随会话更新，旧记录缺时间时保留原貌。
- 验证：`npm run build`、Studio 类型、包边界和 sidecar 资源检查通过。系统事件及界面定向测试 15/15，通过 480 条干扰事件验证筛选顺序与上限。四组浏览器场景覆盖展开、缺失时间、空态、失败重试和窄屏。已签名试用包的前端经桌面认证代理连接隔离 runtime，实测创建记录、实时换主与展开状态。当前运行的试用版有未发送草稿，更新包已备好，未替换运行中的版本。证据在 `/private/tmp/am-info-activity.thz3ZL`，下一步回到下述既有门禁。

- [x] P11.CHAT.SLASH.MENU（2026-11-26）输入 `/` 在输入框上方显示七项单行命令，图标、名称和简述并排，菜单与输入框等宽。鼠标和方向键共用选中态，点整行或回车将命令填入草稿并保留输入焦点。窄屏说明可省略，菜单可滚动。
- 验证：Studio 构建、类型检查和 7 项斜杠命令定向测试通过。经试用包认证代理在 1280、460、375px 窗口验证布局、整行点击、键盘选中与回填、过滤、Esc 及 @ 候选。1280px 窗口菜单从约 374px 降至 236px，单行从 51px 降至 32px。已将本轮及「最近动态」更新到原 Verified.app，复核签名、安装资源和历史摘要；原生确认原会话、收件人、文件面板与 `/` 草稿恢复，命令菜单已展开。证据在 `/private/tmp/am-slash-menu.fxrW8v`。后续回到下述既有门禁。

- [x] P11.CHAT.PANEL.INSETS（2026-11-26）左侧会话栏、右侧文件树的左右内边距各减少 3px。对照 460、1060、1440px 窗口，左侧新会话按钮和右侧搜索框各增加 6px 可用宽度，聊天区边界一致，两侧无横向溢出。Studio 前端构建通过，已更新本机 Verified.app 并核对签名、资源摘要和原会话、收件人、文件预览，后台 epoch 545。验证记录在 `/private/tmp/am-panel-insets.t5tYwd`，后续回到下述既有门禁。

- [x] P11.CHAT.INFO.ACCESS（2026-11-26）按 `call-20261126104851` 的讨论在附件页按需读取当前可见成员。受限附件可展开查看只读或可编辑，权限按成员当前会话及派生文件的来源核对。概览区分自动重连、自动恢复、等待停止、待核对与手动暂停；可恢复时复用原会话恢复命令。新会话配置的三个标签从 10px 增至 12px，隐藏成员栏滚动条并保留横向滚动和键盘定位。`@` 与 `/` 共用单行菜单，切换或新建会话默认收起文件树，修复切换时可能叠加会话标题栏的问题。
- 验证：`npm run build`、Studio 类型检查、包边界通过。四个定向文件 34/35；唯一失败为成员栏旧文案断言，在修改前的 `d625d85` 单独复现。扩充后的附件 API 定向复验 2/2。通过隔离 runtime 与桌面代理验证派生附件、权限变化、无可见成员、恢复会话、切换文件栏、五成员标签、键盘选择与 1280/460px 菜单行高 32px。原 Verified.app 已更新，原生确认原收件人、草稿、会话数据及收起的文件栏。证据在 `/private/tmp/am-chat-info-ui.dQNIoX`。

- [x] P11.CHAT.ROUTING.LAYOUT（2026-11-26）请求状态与操作在聊天列居中，独立于左右气泡。消息头只保留收件人或协调信息。输入框的「成员」菜单向右展开，空间不足时贴合视窗；长收件人名单可横向滚动，隐藏滚动条，两端操作固定。
- 验证：构建、Studio 类型检查及 15 项相关测试通过。浏览器覆盖 1440、460、320px 窗口，校验请求和回复下的状态居中、滚到名单末尾、方向键滚动、关闭菜单后应用选择及窄窗边界。已更新本机 Verified.app 并核对安装包签名、资源和业务记录；保留正在使用的邀请成员窗口，下次启动显示新版。日志在 `/private/tmp/am-chat-routing.MB4hc3`。

- [x] P11.CHAT.RECIPIENT.DEFAULT（2026-11-26）会话页标题去掉单人/团队副标题。打开普通会话时默认选中所有启用成员，预览、实际发送及附件接收范围一致。手选成员和定向 @ 可以缩小范围，编辑旧消息沿用原收件人，控制命令沿用原作用范围。邀请成员使用 680px 表单档，桌面高度 560px，历史可滚动，底部操作固定。
- 验证：构建、Studio 类型检查和 27 项定向测试通过。在 1440、800、460px 窗口验证团队/单人默认勾选和发送、定向 @、列表滚动到最早一项后勾选及固定页脚；实测邀请框宽 680/680/412px。已更新本机 Verified.app，核对签名、前端资源及原业务记录，保留当前进程，下次启动生效。日志在 `/private/tmp/am-chat-defaults.5rhpTS`。

- [x] P11.CHAT.COMPOSER.HEIGHT（2026-11-26）聊天输入框默认高度增加 8px。前端构建通过，1440px 和 460px 窗口实测空框均由 108px 增至 116px，长文滚动及清空回落正常。已安装到本机试用版并验证签名和资源，下次启动生效。验证记录在 `/private/tmp/am-composer-height.2qUD5u`。

- [x] P11.DESKTOP.QUIT.STOP（2026-11-26）退出弹窗自动读取工作状态，仅提供「取消」「停止并退出」。按确认时核对同一服务实例的停止回执，未确认则保留应用。原生界面未响应时也不再超时退出，允许重新发起退出请求。macOS 关闭窗口仍可从 Dock 唤回。
- 验证：前端类型检查和构建、17 项退出与运行时测试、2 项 Rust 退出状态测试通过。隔离 macOS App 实测菜单退出、取消保留原服务、再次确认后同一服务停止一次且应用正常退出。Verified.app 已替换前端与原生程序并复核签名、资源及业务记录，下次启动生效。日志在 `/private/tmp/am-quit-stop.3EFymA`。

- [x] P11.CHAT.SIDEBAR.LOGO（2026-11-26）侧栏沿用原品牌图，32px 图标加白底和 1px 灰色圆角边框。前端构建通过，在 1440px 和 460px 窗口核对图标尺寸、边框和侧栏底色。已更新本机 Verified.app 并复核签名、资源及会话记录，保留当前窗口，下次启动生效。
- 同次排查：study 会话 11:50 的请求在主成员绑定校验时返回 NATIVE_BINDING_CONFIG_CHANGED，确认未启动，分工数为 0。与 10:55 的成功请求相比，成员配置、模型、推理设置和会话代际一致。原绑定仍为 ready；按当前启动环境只读重算不匹配，旧记录未保存各字段摘要，具体变化未证实。未替换绑定或重发。证据在 `/private/tmp/am-resume-logo.SwJfFV`。

- [x] P11.CHAT.BINDING.RETRY（2026-11-26）修复原工具配置不匹配时反复入队的问题。重试先按原绑定的配置、启动环境与兼容规则核对。拒绝时就地说明原因，不增加尝试、队列事件或额度。失败消息支持明确确认后为该成员启用新工具会话，并把同一条消息重新入队；配置/历史隔离校验、预期成员与代际、执行额度和版本冲突仍受检查。
- 验证：构建、Studio 类型和包边界通过。63 项定向回归首轮 61 项通过，本次引入的一项说明文案断言已修复并定向通过；另有一项成员栏旧文案断言在旧基线也失败（`/private/tmp/am-chat-info-ui.dQNIoX/baseline-test.log`）。最后 4 项定向复验通过，含模拟 Codex 原 ID 上下文续聊、配置不匹配不消耗尝试、确认后仅替换该成员并幂等重试同一消息。宽窄窗口核对失败提示与二次确认；原生试用版与后台均已更新并恢复至原 study 会话，运行服务 epoch 549，安装包签名、资源和业务记录校验通过。第 13、14 条只读检查均未通过旧绑定校验，各保留两次未启动记录；未代替用户换会话或重发。日志在 `/private/tmp/am-retry-recovery.1VeYIj`。

- [x] P11.CHAT.CODEX.ORIGINAL（2026-11-26）普通 Codex 成员在配置摘要变化后，可从失败消息核验原生会话、目录、成员代际及服务标识。确认只对这条消息、原调用与当前配置有效。派发时再次核对，沿用原会话 ID 与投递回执。受限历史、执行目录、服务不同、占用或结果未确认的情况仍执行原有规则。
- 验证：真实 study 第 13、14 条的四次失败都发生在工具启动前。试用环境中原生 thread/read 和 thread/resume 均返回原 ID、同一目录和 3 轮已完成历史。旧记录只存摘要，不能定位变化的具体字段。新增定向回归先失败后通过，覆盖旧配置恢复、确认范围与派发时服务变化。成员会话测试 23/23，构建、网页类型、包边界和宽窄窗口验证通过。两组关联测试 42 项中 37 项通过，5 项失败在未修改的 90e990f 逐项复现（4 项历史邀请和 1 项 agy 并发）。全量留到最终验收。
- 安装：试用版 epoch 550。第 13、14 条的确认路径均用内存副本验证。原生窗口在第 14 条打开原会话确认框，消息文件一致，未重发业务内容。证据在 `/private/tmp/am-study-recovery.qHrAUn/`。后续集中验收为 P7.Z。

- [x] P11.CHAT.REQUEST.CONTROLS（2026-11-26）「成员处理中」旁只显示「取消本次请求」。确认后仅结束该请求及其成员分工。输入框保留会话级暂停，已暂停或等待补充的请求保留原继续入口。
- 验证：`npm run build -w @agentmesh/studio-web` 通过。隔离浏览器在宽窄窗口核对取消确认、保留请求、会话级暂停及单条请求继续发出的命令。试用版签名和前端资源已核对，运行窗口保持打开，下次启动加载。证据在 `/private/tmp/am-request-controls.GGkqJu`。

- [x] P11.CHAT.DELEGATION.DETAILS（2026-11-26）回复下的执行详情卡片居中，多项分工失败时按分工显示原因和对应回执。已生成汇总的子调用仅查看回执。邀请弹窗紧凑排列成员设置，让历史表格优先使用剩余空间。
- 验证：study 第 14 条的三项分工均因 NATIVE_BINDING_CONFIG_CHANGED 确认未启动，主成员的原消息和汇总已送达。三位成员与各自上次成功执行的配置摘要和代际一致，旧工具绑定未记录分项差异。开发构建、Studio 类型检查及 3 项定向回归通过。隔离浏览器验证切换回执时延迟返回不会覆盖新选择，1365×768 和 460×620 两种尺寸的邀请历史分别由 2 行增至 8 和 7 行，滚动勾选可用。本机 Verified 试用包已核对签名和资源，下次启动生效。证据在 `/private/tmp/am-delegation-details.egC0NI`。

- [x] P11.CHAT.COMPOSER.WIDTH（2026-11-26）底部消息输入框在聊天列内居中，最大宽度 840px，普通会话、新会话及修改消息共用同一宽度规则。
- 验证：Studio 前端构建通过。隔离浏览器核对宽窗口、460px 窄窗口及展开文件面板，普通输入框宽度分别为 840、440、817px，修改消息与普通输入框对齐，新会话按当前列宽居中。Verified 试用版签名及前端资源校验通过，下次启动生效。证据在 `/private/tmp/am-composer-width.F77zxN`。

- [x] P11.DESKTOP.CLOSE.QUIT（2026-11-26）macOS 红色关窗按钮与应用菜单、Dock 的正常退出请求使用同一确认框。取消回到会话，确认后停止共享服务并退出。手册与 README 已同步。
- 验证：旧试用包在隔离实例复现红钮隐藏驻留、系统退出绕过停止。修复后原生红钮与系统退出均验证取消保留窗口、确认只停一次；再使用包内真实服务从菜单取消、从系统退出并确认，应用退出码 0，代理和服务 PID 均消失，owner 已释放。退出流程 3/3、桌面 Rust 12/12、Studio 与原生构建通过。Verified 试用版签名、原生文件及前端资源校验通过，保留原窗口，下次启动加载。验证日志在 `/private/tmp/am-close-quit.FIjdJl`，整体门禁仍为 P7.Z。

- [x] P11.CHAT.COMPOSER.ALIGN（2026-11-26）聊天记录和底部输入框共用列内左右边距，宽窗、窄窗和展开文件栏时保持两端对齐。消息列两侧各收进 4px，普通与修改消息输入框高度收紧 8px，新会话收紧 6px。
- 验证：Studio 构建通过。Playwright 在 1440px、460px 窗口及展开文件栏三种布局量取消息行和输入框边界，误差小于 1px；普通与修订输入框实测宽度分别为 1138、432、809px，新会话也按所在列留白。Verified 试用版已核对签名、前端资源和原生退出修复的二进制 UUID，下次启动生效。证据在 `/private/tmp/am-composer-align.ev7pJU`，全量仍留到 P7.Z。

- [x] P11.DESKTOP.QUIT.CHILDREN（2026-11-26）确认退出后等待执行器、CLI 工作进程、能力检查和两组目录扫描结束，再关闭桌面代理输入管道。收到代理进程实际退出事件后才关闭窗口。若代理超时，保留窗口供重试，复用已确认的服务停止结果。OpenCode 2.x 及版本未知时使用 `models --standalone`，仅明确识别 1.x 时使用旧参数。
- 现场旧试用版主进程和共享服务已退，macOS 却保留 `exited-with-subordinates` 登记。唯一残留为其模型预读启动的 `opencode serve --service`，定向结束后登记消失。隔离 OpenCode 2.2.6 对照确认两种命令返回相同模型清单，只有旧命令留下常驻服务。
- 验证：Node 定向 62/62、桌面 Rust 13/13、Studio 类型检查、构建及 sidecar 分发验证通过。签名试用包和最终安装位置均经 macOS 原生启动，等待真实模型及思考强度预读完成，验证关窗取消、系统退出确认，主程序、桌面代理、共享服务及所属进程组全部消失，独立 OpenCode 仍运行。另模拟代理延迟超过 10 秒，窗口保留、服务已停，代理退出后点击重试可完成退出。Verified.app 已更新并核对签名、原生文件、前端及运行时资源。证据在 `/private/tmp/am-dock-subordinate.gLfkhy`，全量仍留到 P7.Z。

- [x] P11.CHAT.PROGRESS（2026-11-26）普通排队与运行使用同一居中转圈，移除行内取消排队、取消本次请求及其确认框。保留输入框暂停，以及实际需要补充、恢复或处理失败时的操作。
- 验证：前端构建、类型检查、14 项定向验证通过。浏览器实测 1440px 团队回复及 460px 排队消息的 16px 转圈都在聊天列正中，完成后消失，减少动态效果设置生效。证据在 `/private/tmp/am-chat-spinner.jWl2GA`。下一步核对按轮次切换成员的展示方案，整体门禁仍为 P7.Z。

- [x] P11.CHAT.REPLY.ROUNDS（2026-11-26）每条用户请求一个回复区，按执行的原始请求或明确投递回执归组。协调轮默认选发送时的主 Agent，直接投递默认选实际接收成员；成员多条回复按序保留。切换只影响本轮阅读，分页与轮询保留选择。中间显示协调、排队、处理、复核或汇总阶段；失败与恢复入口仍可查看。无法可靠归属的旧回复按原顺序保留。
- 讨论及验证：已安装 AgentMesh 调用 Opus 5.5（`call-20261126174757`）。根和 Studio 类型检查、前端构建及 25 项定向测试通过。Playwright 在 1440px、460px 验证阶段居中、切换与方向键、跨页和汇总后保持选择；只读重放两份已有会话，6 轮、17 条公开成员回复无遗漏或重复。试用 App 已原子替换前端，签名和安装资源摘要通过，现有窗口保留，下次启动生效。证据在 `/private/tmp/am-reply-rounds.1hVa7z`，整体门禁仍为 P7.Z。

- [x] P11.CHAT.REPLY.TAB.SCROLL（2026-11-26）切换本轮回复成员前保留聊天视口的可见高度与滚动位置，避免短回复收缩或 WebKit 调整焦点时挪动标签栏。主动滚动可继续阅读，发送新消息按原行为回到最新位置。
- 验证：旧版长切短复现标签栏移动 236px。修复后 Playwright 使用 WebKit、Chromium 在 1440px 和 460px 两种窗口测量，鼠标切换与方向键切回的纵向位移均为 0px，轮询期间位置稳定，手动滚动及跨页旧记录合并验证通过。Studio 类型检查、前端构建通过。已更新并重新启动本机 Verified.app，确认新进程载入工作区、资源与构建一致、会话数据摘要一致。证据保存在 `/private/tmp/am-tab-scroll.yX0L89`、`/private/tmp/am-tab-install.ImdnkX`。整体门禁仍为 P7.Z。

- [x] P11.CHAT.REPLY.DISPLAY（2026-11-26）成员菜单增加「折叠成员回复」，默认开启，在菜单关闭后应用。本机按工作空间与会话分别保存布局。折叠标签沿用顶部简称，悬停与键盘聚焦可读全名，标出当轮主成员。关闭折叠按原时间顺序展示各条公开回复。未完成提示与下方详情入口分别居中，详情默认展开，可独立收起与查看各条执行回执。
- 验证：Node 与 Studio 构建通过。三组定向回归首次 43/44，原因提示仍在详情之前，原断言只识别不含 open 属性的标签；更新断言后该文件 27/27。Playwright 在 WebKit 和 Chromium 的 1440px、460px 窗口验证简称、悬停、标签边界、上下居中、乱序返回的两条回执、只读限制、轮询后保持收起、按时间平铺、会话隔离和重开保留偏好；WebKit 复验成员切换的标签纵向位移为 0px。Verified.app 已安装并重启，确认新进程加载工作区、前端资源及会话数据摘要一致。证据在 `/private/tmp/am-reply-display.dgwwzT`。全量保留到 P7.Z。

- [x] P11.CHAT.REPLY.AVATARS（2026-11-26）回复切换改为独立圆形简称头像。选中项使用靛蓝底色，主成员右下标「主」，本轮执行未完成时右上标「!」。悬停和键盘聚焦保留全名提示。
- 验证：Studio 前端构建通过。WebKit 实际渲染四位成员，在 1440px、460px 两种窗口验证简称居中、角标未遮住文字或被裁切、选中态区分、悬停全名和方向键切换。已更新、重启本机 Verified.app，核实新进程加载工作区，前端资源和会话数据摘要一致。截图与检测结果在 `/private/tmp/am-reply-avatars.5vOjdR`。全量仍留到 P7.Z。

- [x] P11.CHAT.REPLY.MEMBER.NAME（2026-11-26）折叠回复在头像下方、正文之前显示所选成员全名，同一成员本轮多条回复共用一行。主成员沿用顶部浅橙头像，选中时加深边框。未完成提示、汇总说明、详情入口与详情卡片沿回复左边缘排布。
- 验证：Studio 类型检查与前端构建通过。WebKit 在 1440px、460px 窗口核对默认成员、两条连续回复只显示一次名字、同简称成员通过鼠标和方向键切换、主头像颜色与顶部一致、详情展开和收起时左边缘对齐，以及平铺模式的发送人。试用版 Verified.app 已更新并重启，核实新进程加载工作区、安装资源与会话数据摘要一致。记录在 `/private/tmp/am-reply-name.SiE6sD`。全量留到 P7.Z。

- [x] P11.CHAT.COORDINATOR.RETRY（2026-11-26）真实 GLM 分工只产生推理片段，150.084 秒后被固定上限终止。会话执行按本轮剩余时长等待，单次最多 5 分钟。OpenCode 2 已初始化的原会话在可核验的同机超时退出后，下次发送仍须通过原生 ID 和目录预检。部分失败明细增加「让主 Agent 重试」，在新一轮先投当前主成员，保留原回复与回执，只允许补未完成的分工。
- 验证：Node 构建、Studio 类型检查通过。协调执行、路由和取消恢复 39/39，新增 OpenCode 原会话超时恢复及会话缺失拒发 2/2，协调界面 12/12。隔离测试覆盖切主、关闭全程协调、重复点击及已完成成员免重派。证据在 `/private/tmp/am-coordinator-recap.r09i4p`。本次不重发真实请求。下一项为主成员汇总两段展示，随后合装重启试用包。

- [x] P11.CHAT.REPLY.SUMMARY（2026-11-26）协调轮最终回复分为两段：第一段是基于已提交回执的「协作小结」，说明主 Agent 的协调、成员实际分工与意见、缺失结果和最终取舍；第二段是完整 Markdown 详细结论。旧记录没有可追溯的主 Agent 取舍字段时，只按真实回执生成保守小结，不补造成员观点；平铺模式仍保留原始分工和各成员回复。
- 验证：Node 与 Studio 构建通过；最终定向复验 58/58（输出协议、协调执行、界面、原生会话恢复）。Playwright WebKit 和 Chromium 在 1440px、460px 验证折叠视图只展示最终两段、成员切换仍可查看原始回复、展开平铺恢复原时间顺序、Markdown 表格正常渲染；超时/缺失成员的「让主 Agent 重试」按钮提交幂等协调重试命令。原 GLM OpenCode 2 会话只做只读 ID/目录预检，没有自动重发。试用包已更新并重启，runtime、SDK、前端资源摘要和工作区数据一致。证据在 `/private/tmp/am-coordinator-recap.r09i4p`。全量仍留到 P7.Z。

- [x] P11.CHAT.ROUND.LEAD（2026-11-26）会话路由 v2：开启全程协调、或多人中包含主成员时由主成员协调；关闭且只选多位非主成员时，由本条第一个收件人协调，也可在成员菜单指定其余任一收件人。协调者参与工作并汇总，只能向本条已选成员分工。预览、落盘、回复标签和部分失败重试均使用本轮协调者；切换主成员或会话开关不改已发轮次。旧 v1 路由及已排队消息不重算。按最新授权通过已安装 AgentMesh 与 Opus 5.5 讨论方案（call-20261126223631），确认逐条冻结协调者、保持各成员队列及历史授权、v1/v2 区分；这是方案审阅，不是 P7.Z 代码外审。
- [x] P11.CODEX.ORIGINAL.BINDING（2026-11-26）原失败是绑定认领阶段的 NATIVE_BINDING_CONFIG_CHANGED，执行未启动、尚未派发。对原记录只读核对：原 Codex 线程 ID、目录身份、provider 均匹配；旧摘要不同，无法从旧记录还原当时的服务地址或账号，具体哪项变化未知。新建的普通 Codex 控制会话在可核验的固定服务与静态凭据下保存私有配置摘要，复用时核对原线程、目录、调用参数和有效路由；空行或整行注释不再单独导致失配。旧记录证据不足时可就地「检查并继续原会话」并确认本次重试，不自动替换线程或重发。受限历史成员仍走隔离会话。
- 验证：Node/Studio 构建和类型检查、包边界、SDK tarball 隔离安装通过；协调执行/路由/修订 54/54、成员选择等前端测试 36/36、成员会话存储 23/23。零历史和部分历史两项夹具初次因默认发给未配置的主成员失败；修正寻址并按消息与被邀请成员核对成功回合后，取消续聊、Codex 隔离与插件刷新三个文件最终 30/30。WebKit 1440px 和 460px 核对协调者预览及提交。仅替换并重启本机 Verified.app，安装资源摘要、签名、原会话业务记录一致；安装态只读复核仍可找到原线程，未重发。证据：/private/tmp/am-round-lead.YCj17d （route-final.log、front-tests.log、native-final.log、marketplace-final.log、browser.log、install-final.log、installed-original.log）。本片未跑全量。

- [x] P11.NATIVE.CONTINUITY（2026-11-26）只读核对 8 次配置不匹配全部在模型启动前，未证明线程丢失。普通 Codex 旧绑定在原摘要相符的成功续聊时补证，补证核对执行前后快照；工具暂不可核实时就地检查，查询失败不重排或重发。普通 Claude Code/OpenCode 同一路径同内容原子重存不再使绑定失效。旧摘要无法核对、目标服务变化或结果未知均不自动换线程。Opus 5.5 首次讨论超时，第二次 call-20261126233513 已成功并采纳，不代替最终外审。
- 验证：4 项先红；最终 5 文件 95/95，两种旧版摘要升级隔离演练 2/2；构建、类型、包边界通过。Verified.app 已更新并重启，历史摘要和安装资源一致，实际原线程仍能读取，未重发用户消息。已记录[根因、验证与限制](docs/reviews/workspace-client/original-session-continuity.md)。

- [x] P11.CHAT.WIDTH（2026-11-27）聊天正文、回复详情及已有会话、修改消息、新会话输入框共用 1008px 宽度上限，随聊天列居中。`npm run build:studio-frontend` 通过；浏览器定向验证 1352px 窗口正文由 1053.75px 收至 1008px；460px 窗口仍为 432px，打开文件栏时仍约 809px，消息与输入框两侧对齐，无横向溢出。仅更新本地 Verified.app 前端并重启回原会话，安装资源与历史摘要核对一致，未跑全量。验证记录：`/private/tmp/am-chat-width.THEx26`。
- 试用反馈微调：共同上限从 1008px 收至 960px，宽屏两侧各再收 24px。前端构建和 4 种布局定向验证通过（460px 窗口仍为 432px，打开文件栏时约 809px）；本地试用版已更新并重启，回到原会话。记录：`/private/tmp/am-chat-width.Ku32ez`。
- 按再次试用反馈，将同一上限从 960px 调至 912px。前端构建及四种布局定向验证通过：宽屏两侧各再收 24px，窄窗和文件栏展开时保持原宽。Verified.app 已更新并重启回原会话。记录：`/private/tmp/am-chat-width.P3yLUw`。

- [x] P11.CHAT.MEMBER.FINDINGS（2026-11-27）协调小结逐位列出成员的具体观点和依据，再说明取舍；旧回复或漏写条目从已交回的公开结果摘录。历史重试仅展示本轮明确引用的已完成结果并标明“沿用上轮”，失败成员不补造意见。只读重放原对话（两份意见、一项失败及其重试）并核对三次收尾提示；构建、Studio 类型、包边界及 5 文件 54 项定向验证通过。已更新本地 Verified.app 并重启回原会话，未重发消息、未跑全量。验证记录：`/private/tmp/am-member-recap.OU5GWe`。

- [x] P11.SESSION.PERMISSIONS（2026-11-27）会话与成员操作权限已接入 runtime、SDK、CLI 和桌面。新会话默认「工作区内执行」，旧会话沿用原设置。成员可跟随或覆盖。三档共享普通文件读取范围，两种执行档共享工具和网络规则，只区分写入范围。`/先出方案` 的分工保持只读，按方案执行时重新判权。作用域不兼容的旧工具会话仅在用户确认后替换。实现范围见[会话权限设计与试用说明](docs/reviews/workspace-client/session-permission-modes.md)。
- 验证：权限与换根集成 31/31，桌面定向 68/68 及浏览器交互通过。SDK 独立打包、干净项目安装和 HTTP/SSE 验证通过。真实 Codex、Claude Code、OpenCode 2 CLI 配合本地 HTTP 模型服务均完成首次调用和同 ID 续聊；混合团队中只读成员写入被拦后，另一成员仍能读取文件并回复。原生协议回归首轮 122/127，5 项旧夹具失败在干净基线重现，修正寻址后定向 5/5。原测试组未整组重跑。
- 验证：受管动作定向 27/27，最终文件来源、外部工作目录和部分写回测试组 24/24。受管终端和文件工具均记录工作区外的真实来源。结果未知时记录已写入路径并停止后续动作。受管 npm 定向 5/5，真实官方源安装及项目测试成功。修复试用 App 自带 Node 找不到 npm 的问题后，安装态真实 `npm test` 通过。完整构建和包边界检查通过。外审经 AgentMesh 调用 Opus 5.5，首次超时；第二次 call-20261127111700 完成，已处理写回回执和结果未知问题。本轮定向验证，整体全量保留到最终门禁。
- 安装：仅更新本机 Verified.app 并重启回原会话。签名、资源摘要、会话历史摘要一致，界面显示「会话操作权限：沿用原设置」。运行时实例从 599 更新为 600。主要日志 `/private/tmp/am-perm-integ-1127/`；三工具原会话续聊日志 `/private/tmp/agentmesh-native-boundary.8BZPSj/oc-roundtrip.log`。

- [x] 权限按钮回显（2026-11-27）。保存后按回执显示所选档位，工作区档统一称「工作区执行」。浏览器逐项选择并检查取消和确认完全访问，定向 4/4 和构建通过。Verified.app 已更新并重启回原会话。验证日志 `/private/tmp/am-mode-label.VNiUnY/`。

- [x] 权限变更提示（2026-11-27）。聊天隐藏会话和成员的操作权限变更，最近动态保留记录。定向分页与展示测试 5/5。更新并重启 Verified.app 后复查原会话，截图中的 4 条提示在聊天中为 0 条，最近动态仍有 4 条。验证日志 `/private/tmp/am-permission-notice.GyH50K/`。

- [x] 旧 Codex 成员切换操作权限后续用原线程（2026-11-27）。仅把原生 CLI 和成员绑定共同核实的这一条线程接入成员历史目录，在同一文件系统上共用原记录。权限变更本身可直接续聊；若同一服务的其他设置也变化，在失败消息上确认后使用当前权限继续原线程。排队和启动分别校验确认，只在实际投递后记住受管配置。不同成员和目录身份、已记录的服务身份不匹配时保持阻止。跨卷时不复制或另建线程。
- 验证：Node 和 Studio 构建、Studio 类型、包边界通过，成员绑定与 Codex 隔离定向 37/37。`node scripts/test-conversation-permission-chat-native.mjs --codex-continuity` 以真实 Codex 0.167.0 和本地模型端点验证同 ID 和同一原生记录、上一轮模型回复、只读写入拒绝、确认过期和重复重试。已更新并重启本机 Verified.app，安装后核对原会话业务记录及试用版实际服务返回的原线程确认信息，失败的 hello 未重发。证据在 `/private/tmp/am-thread-permissions.d6dnbh/`。

- [x] 聊天进度位置（2026-11-27）。排队、协调和成员处理中的提示统一在最后一条聊天或系统记录下方居中展示，完成后移除。27 项定向测试通过，浏览器在 1440px 和 460px 窗口验证居中、记录顺序、切换标签及完成清除。已更新 Verified.app，重启回到原会话。验证日志 `/private/tmp/am-progress-footer.VRMbQm/`。

当前唯一下一步：P7.Z整体独立门禁（包括P11会话权限、本轮协调者、Codex 原会话复用、两段汇总、协调重试及回复解析/续聊修复集中外审）。agy暂缓；真实轻触、P7.Z/P9.SYSTEM及deleted残留等既有独立门禁保持，整体not_ready。用户已批准本节行为，直接实施；每片先定向验证/提交，再进入下一片，不重跑既有全量。

- [x] 成员自动续用原生会话（2026-11-27）。直发、主 Agent 委派和失败重试先按该成员原 ID 与目录核验。Claude、OpenCode 切入受管权限时仅接入该会话历史。对于 Finder 启动后记录的成员，仅在完整配置摘要一致时用同一启动环境投递。只读检查失败保持原绑定可复查，结果不确定的调用仍阻止重复发送。
- 验证：Node、前端构建与包边界通过。六个定向测试文件 66 通过、1 个显式原生用例跳过；最终 Claude 专项含该原生用例与文件大小边界共 6/6。真实 Codex 权限切换续用与 Claude/OpenCode 直发、委派验证通过，同 ID 读回前次助手回复，委派只投递一次。Verified.app 更新重启后，用安装产物在临时目录分别核对现场三个成员原 ID 和 8、8、5 条消息，原会话与绑定文件校验一致。未代发失败的 hello。全量保留至 P7.Z 整体验收。验证记录 `/private/tmp/am-auto-resume.QeK2jU/`。

- [x] 协调者遗漏选中成员（2026-11-27）。群发问候、部分分工或澄清后继续时，为仍在会话且没有分工的选中成员逐一补发回应请求，复核者沿用已有分工，等待真实回复后汇总。右下角主操作按钮由 34px 调为 32px。协调执行、路由、追问和提示定向测试 43/43，隔离 Claude/OpenCode 验证协调者只回复问候后成员仍在原线程回应一次并收到汇总。仅更新重启 Verified.app，现场历史摘要一致。验证记录 `/private/tmp/am-selected-delivery.DjaoQq/`。
