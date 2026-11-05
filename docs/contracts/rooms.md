# 协作群合同 v1

本合同由 `packages/core/src/rooms.ts` 导出，根 `plan.md` 为范围与进度事实源。Schema 校验数据形状和引用；它不是授权器。RoomService 在可信调用身份、目标代际、对象版本和当前授权下执行写入。P1–P3 已具备持久状态、资料、上下文、成果复核、受控调用、自动调度和显式恢复；P4 接入 HTTP/SSE；P5 接入 Studio 全局视图、聊天、上下文、成果、决策及全过程，并完成真实提供方双目标自主交付与恢复验收。目标创建前可编辑多项交付，创建后逐项采纳；运行中尚不支持改写交付清单。P6跨端/规模、入口文档与阶段独立复核已完成；通用Studio首版阶段ready，P7已增加共享许可、检查点、客户端及受限文件软件闭环；支持范围限经验证Read/Edit、独立普通目录和用户登记检查，正式发布/跨平台限制保持明确。

## 身份、版本与不可变字段

- Member.id 是群内实例，agentId 是注册配置引用；两个成员可引用同一 agentId。`user` 保留为本地用户身份。
- 每个实体的 id、所属群（存储位置）、goalId 不可修改；Turn 的 attemptId、启动快照和成员身份，ArtifactVersion 的正文/哈希/来源/作者/基线，Review 的目标版本和作者均不可覆写。更正通过新实体/版本留下因果关系。
- Task/Goal/Member/ContextEntry 的 revision 分别递增。追加聊天不会使任务 expectedRevision 失效。Room.revision 是事务版本，Room.sequence 是已提交事件水位；二者不要求相等。viewSequence 取已提交 sequence 内的 max，不能代表成员已读。
- 复核保留 `assignmentRevision`，按提交当时的指派校验；换复核者不得重写或丢弃历史。任务验收保存 `acceptance`（验收者、criteria 副本、成果/消息/决定引用、sequence），协调任务可用答复或决定验收。目标完成保存不可变 `completion` 引用；后续资料过期只加需复核标记，不使完成历史不可读。
- Task.reviewBaselineRevision 指向最近一次修改验收条件或负责人/复核者时的任务 revision。旧复核仍保留，只有 assignmentRevision 不早于该基线且版本/复核者匹配的复核可用于当前验收；普通聊天或任务进度不推动基线。历史 v1 记录默认基线为 0。
- 复核使用数值 `criteriaVersion`，与 Goal.criteriaVersion 一致（替代设计示例中的字符串 criteriaVersionId）。接受版本必须存在且属于该目标；来源过期或缺乏对应版本复核不能完成目标。
- Schema 可识别 `check.request` 和 workspace ReviewTarget，P7 前执行器统一返回 unsupported。原生 trace 来源尚未启用，不得写入有效状态；自报来源保留 self_reported 标签。

## 动作权限与证据

下列权限都需要活跃目标、当前代际与有效回合；用户控制命令不以 agent 自报身份授权。

| 动作 | 可请求者 | 提交前证据/限制 |
| --- | --- | --- |
| message.send | 用户、已启用成员 | 群内接收者、同目标任务/回复，普通 notification 不唤醒 |
| task.propose | 用户、成员 | 候选方案；被主持采纳并具备负责人后才可调度 |
| task.assign / dependencies.update | 用户、获授权主持 | 对象 revision；成员可用、复核独立、同目标无环；运行中先停止 |
| task.update | 负责人、用户、获授权主持 | 状态图 + task criteria 对应证据；done 不能仅凭请求写入 |
| context.propose | 成员 | kind/来源、同目标；提议不自动变成用户硬约束或群知识 |
| material.request | 成员 | 精确 locator 的 Grant、次数/有效期、大小和地址策略；无目标禁止 |
| artifact.submit | 任务负责人（或用户） | 受控正文/路径、来源、冻结输入；旧 baseVersion 产生分叉 |
| review.submit | 指派的独立复核者 | 同任务、确切成果版本、当前验收版本；不能复核自己的成果 |
| decision.record | 用户、授权范围内的主持 | scope 与 Grant 匹配；user_scope 仅用户可采纳 |
| decision.request | 成员 | 同目标 blockedTaskIds，问题/选项有记录 |
| goal.propose_completion | 主持 | 只提出完成；运行时检查交付、复核、任务、决策和中断 |
| check.request | P7 授权成员 | 首版 unsupported；后续仅已登记检查及资源许可 |

用户直接上传成果时 authorId=user，turnId/contextSnapshotId=null，来源引用仍校验；不伪造模型调用快照。

自由文本协调任务由用户显式采纳，成员不能用任意聊天证明自由文本条件成立。用户可事先通过task.completion.set声明精确questionId/responderId或pending DecisionRequest；只有匹配本任务、代际、有效来源且未取消的答复/已解决决定才能自动验收。criteria修改清空旧条件；标题/优先级修改不影响条件。自动completeTask还校验活跃目标、成员、依赖、暂停、等待、控制和退出证据；任何验收不能重开done/cancelled或绕过未核对中断。

artifact.submit仅在本任务execute回合由负责人提交，用户可上传；正文256 KiB以内、md/txt/json且JSON有效。逻辑成果绑定任务，baseVersion与当前主线不符保留分叉；目标采纳和任务验收均拒绝旧head/分叉/过期成果。输出路径使用建群保存的目录身份和runtime版本ID，独占写入不覆盖；blob为权威正文，失败事务可能留下无引用副本。成员显式来源只认实际渲染输入，不借artifact/message来源链冒称读取上游私有正文。

review必须来自指派的独立review回合，快照必需包含目标正文，绑定目标版本、criteriaVersion和reviewBaselineRevision；Review保存turnId/contextSnapshotId。复核依据变化使旧pass失效，任务和成果验收及目标完成使用统一选择器。完成记录同时保存必需中间任务采用的复核，不把中间成果写成最终交付。成果提交/复核不能覆盖用户等待或中断状态。普通示例文本始终unexecuted，代码块检测不能由false压制；运行时生成的完整文件检查报告可为verified_files，并绑定执行/check/result/checkpoint，不由成员artifact.submit自报。

资料读取由 RoomMaterialService 执行。用户 provide 明确授权一批完整 locator，并可恢复缺资料请求；模型 material.request 不自动授予联网权限。每跳 Grant 在短事务中重查/计次，网络只连接已验证的公网地址；授权/目标在等待 DNS 期间变化时连接前再次拒绝。单请求10 MiB/30秒/3跳，UTF-8文本、JSON/HTML作为数据，空正文/非法编码明确失败。本地路径限workspace，读取子进程用固定目录句柄逐级验证cwd；macOS/Linux开放，Windows未验证且禁用此入口。

MaterialRequest.revision 支持显式补料后的新读取代际；clientRequestId按goal/member幂等，实体ID由运行时生成。shareWithGoal只能由用户provide设置。成员读取结果不自动共享；用户资料生成目标级material条目且verification仍unverified，完整正文只存MaterialVersion blob。原始字节hash/正文引用、实际完成时间和最终URL保存在不可变MaterialVersion。目标或任务关闭后的迟到结果只留版本证据，不发唤醒事件。

排队目标允许保存pending资料但激活前不得读取；禁止导入.agentmesh/.git内部路径。请求记录实际reader进程身份，recoverInterrupted只处理已退出读者，不抢活动IO，不退回已消耗次数。missingLocator指向精确缺失跳转，用户补料或显式grant恢复原请求；批量共享授权可恢复多个成员，次数仍为总预算。

用户命令另外覆盖创建/排队目标、成员维护、预算扩充、任务/目标暂停恢复取消、Grant、决策回应、上下文采纳/移除/提升、成果采纳、中断核对、归档恢复。暂停/撤销无需陈旧快照阻塞，但在提交时校验最新目标和进程状态。用户或主持豁免任务必须记录接受者/理由，不能豁免必需交付项。

## 状态转换证据

| 对象与转换 | 权限及必要条件 |
| --- | --- |
| Task.todo → ready / waiting_dependency / waiting_user | 用户/授权主持采纳；负责人、依赖、输入已校验 |
| ready → running | 仅调度器；唯一负责人 Turn 与任务同事务开始，预算预留成功 |
| running → ready / waiting_* / in_review | 仅结束事务；回合退出、动作回执与 disposition 匹配 |
| running → done / in_review → done | 运行时；任务验收证据成立，需独立复核时精确绑定版本 |
| in_review → needs_revision | 指派复核者提交 revise，保留对应版本与 findings |
| needs_revision / waiting_* → ready | 运行时重新检查等待对象/依赖、目标和 suspended；非任意消息唤醒 |
| running → failed / interrupted | 执行证据/恢复核对；不确定副作用不得自动重跑 |
| failed / interrupted → ready | 用户核对、明确继续，创建新 attempt；不能复用旧 epoch |
| 非终态 → cancelled | 用户/获授权主持；先停止活动回合；保留历史与交付义务 |
| done / cancelled | 终态，不原地重开；创建后继任务 |
| Goal.queued → active | 运行时，群内无其他当前目标且旧回合已退出 |
| active → waiting_user / ready_for_user | 运行时根据结构化阻塞/交付条件；不是队列空即完成 |
| active / waiting_user / ready_for_user → paused | 用户控制，先 stopping，确认退出后 paused |
| paused / waiting_user → active | 用户继续或所登记等待事项完成；预算及中断重新校验 |
| 非终态 Goal → completed | 必需交付 accepted + 精确版本复核 + 无必需决策/未决任务/活动或中断回合 |
| 非终态 Goal → cancelled / failed | 控制或不可恢复错误；关闭代际并取消未投递工作 |
| Turn.queued → starting → running | 原子预留预算/冻结上下文；另存调用 intent 后启动，以真实进程启动证据进入 running；排队继续提升时重查条件并冻结新输入 |
| starting / running → stopping → cancelled / interrupted | 外部停止、退出证据；未知副作用用 interrupted |
| running → succeeded / failed | 已验证最终通道与退出状态；成功退出不等于业务完成 |

Task.suspended 与业务状态正交：停止确认前仍 running + stopping，干净退出后 ready 且 suspended；未知副作用为 interrupted。咨询/复核 Turn 可引用 taskId，但不持该任务的负责人执行身份。

控制请求持久化为 waiting_stop / waiting_reconcile / waiting_assignment / applied / cancelled。停止按实时目标、成员和群范围拦截后来新增的工作；冲突同时检查目标、任务和回合，包含无任务的主持回合。改派/交接目标成员在请求处理期间不能停用。失效接手者进入待安置，新的同目标安置显式取代旧请求；确认进程退出的事实不会因为接手者失效而回滚。停用主持后 coordinatorId=null，目标暂停，主持交接不清除用户局部暂停。

RoomSupervisor 取得本机单所有者后先恢复孤立回合与材料，再开始调度。未确认进程组退出则保留 stopping；只能对已核实本机 PID/启动标识的进程发送 TERM/KILL。外部主机、身份未知或原 leader 不在但进程组仍存在时不猜测退出。恢复原因与 recoveryRef 在等待停止前持久化，后续 tick 与晚到结果不能把重启未知结果改成干净取消；确认退出后进入 interrupted 并推进 waiting_reconcile。进程组控制不等于操作系统沙箱。

turn.reconcile 仅用户可执行一次。continue 创建新 attempt，重新预留额度并保留旧回合；queued 继续占用成员与并发许可，启动前重查目标代际、控制、依赖、指派及复核版本，重新冻结当前输入。依赖等变化使继续不再适用时取消未启动 attempt，释放成员供普通任务调度；时长耗尽同样取消排队继续。原始已核对动作回执、用户核对证据在同任务/成员/目标代际内作为必需输入保留，连续恢复也不能遗漏；无目标答复只关联原问题。必需回执超上下文预算时明确失败，不静默裁掉。

授权待办使用 ActionRequest，不能凭“当前没有 Grant”推测计数。当前可执行授权请求仅 task.manage 和有限的 decision.adopt；新增 URL 走资料补料流程，不逐条生成授权弹窗。Grant 必须匹配目标、对象、成员、次数和期限；目标结束同时关闭请求、撤销授权及排队工作。

## 概览与关注计数

概览从同一已提交 revision 确定性投影，前端不调用模型推测进度。历史回放样例位于 `tests-node/fixtures/rooms/general-team.json`。

| 计数 | 进入 | 清除 |
| --- | --- | --- |
| decisions | 当前目标 pending DecisionRequest | resolved / cancelled 或目标关闭 |
| grants | 当前目标等待有效授权的请求 | 授权/拒绝/请求取消 |
| blockedTasks | 当前目标未结束任务的等待项或待安置控制，按任务去重 | 等待/安置解决或任务结束，暂停单独展示 |
| failures | 当前目标未处理的失败任务/投递 | 用户处理、重派或目标关闭 |
| interrupted | 尚未核对的中断回合 | 有证据的 reconcile |
| budget | 任一调度预算耗尽 | 用户扩充且重新检查可运行 |
| unreadChanges | 已提交关键事件 sequence 高于本地 viewSequence | 前端实际显示后推进游标 |

回放：主持负责 synthesis；研究员 compare 等复核员回复；复核员 verify 等用户 decision-1。两位专员使用同一 agentId，各自状态/职责隔离。snapshot-1 使用 source-v1，明确列出运行后才更新的 source-v2；proposal 同时保留 version-1 和分叉 version-2，旧复核不能自动覆盖新版本。

下一回合预览与冻结快照独立。快照列出真实注入正文 blob、版本来源、省略理由与实际字节数；宿主附加上下文 unknown 不伪装为完整可见，unknown token 不显示估计数值。

P2.4提供RoomContextService.preview/prepare/readTurnContext。四层输入、必需约束和触发引用连同格式计入UTF-8字节预算；可选项整项省略并说明。正文写入blob前脱敏，inputRefs/redactions的位置按最终文本UTF-16 code-unit记录。prepare只保存正文，claim同事务校验成员/任务/目标版本、代际及适用输入/策略指纹并冻结快照，无关聊天不使输入失效。

目标上下文默认128 KiB；用户budget.update可扩充maxContextBytes至8 MiB，runtime显式maxBytes仍是硬上限。超预算明确失败，不截断必需项。依赖验收的成果和协调问答正文实际进入下游；已解决DecisionRequest作为不可变用户输入，不冒充recorded decision。

ContextEntry保留kind、verification、冲突和原版本来源。只有用户可提升选定内容为群知识，不能把旧目标全部带入新目标。被明确采纳的用户硬约束/决定不会因引用过期自动消失，而是显示依据变化；普通过期历史消息不注入新快照。来源完整仅代表捕获引用链，不代表事实正确或宿主全部上下文可见。

每份快照保存来源版本指纹。成果来源和冻结快照共同决定失效，当前任务使用当前验收或最近输入/版本，终态不重开。依赖任务的验收消息/记录决定或成果来源同时进入下游快照，传递版本失效但不注入上游私有正文；失效依赖阻止新准备和认领，明确豁免后不再引用被放弃的依据。旧快照正文和来源不改写。

## 输入与响应

Studio 的 `/api/rooms` 提供 GET 列表、POST 建群；`/api/rooms/:id` 下提供 overview、history、events、commands、view-cursor、members/:id、context、context-preview、turns/:id/context、artifacts/:id/versions/:id。使用既有本机鉴权；scope/current/workspace 与 workspace_id 选择工作区。创建时不指定 workspaceId 则使用受管普通目录，不要求 Git。

overview 与 history 返回 revision/cursor；SSE 的 room.events 数据为 history 页，id 为已发 cursor，断线后带 after 或 Last-Event-ID 补读。使用 fetch Authorization header，拒绝 URL token。历史不裁剪；超出 head 的 cursor 返回409/cursor_reset_required，由客户端重取快照。订阅只读，不影响成员消息投递。查看游标仅由显式 PUT view-cursor 推进。

commands 接收 RoomCommandRequest 和下述 Studio 展示适配命令，不接收调用方 actor。accepted 返回200，对象版本过期和幂等键内容冲突返回409，业务拒绝/unsupported 返回422，格式错误400，JSON 超2 MiB为413。message.send 不要求全群 expectedRevision；同一对象的编辑仍校验其当前版本。建群的 idempotencyKey 绑定请求内容，重复不会创建多个团队。

rooms.enabled=false 阻止新调用并持久执行停止协议；已有局部控制不影响全目标停止覆盖，用户核对未知结果后各控制仍按原语义生效，历史继续可读。重新开启配置后需要显式恢复已暂停目标。输出目录用 room.output.configure 显式更新，要求停止/核对全部回合并匹配 expectedOutputPath。

用户命令外层明确携带 goalId/goalGeneration（群级和空闲聊天为 null），提交时核对绑定对象；不根据处理当时的当前目标猜测。成员身份与目标范围来自可信 Turn。

完整 finalText 严格解析为 RoomTurnResult，UTF-8 最多 256 KiB、16 个动作，拒绝重复 action id 和额外身份字段。不从日志截取 JSON，不截断执行。动作按 (attemptId, actionId) 幂等，逐项事务提交，失败之后明确 skipped；只有零成功且无未知副作用的格式/旧版本错误允许一次修正，正常计费与计数。

goalId=null 的直接答复仍有 Turn/快照，只允许 actions=[]、done、无 nextStep/waitingOn。该解析器拒绝越权信封；调用层仍应保留原文，并向用户显示需要发起目标，不能把解析错误吞掉。

`ROOM_WAKE_EVENTS` 固定业务触发：目标激活→主持、任务 ready→负责人、送审→复核者、revise→负责人、交付就绪→主持、依赖/资料/决定→登记等待者、定向消息→接收者。显示通知和查看游标不入此表。

RoomScheduler 以业务对象/版本产生和合并待办，原子认领后才调用 provider；单成员最多一个 queued/活动回合，未核对中断仍阻止该成员工作。无目标只执行一次直接答复，完整协作需要明确目标。活动时长预算排除暂停/等待用户，达到时长硬停；调用额度包含未启动的预留，收尾额度仅主持用于汇总且禁止执行协作动作。空队列、成功退出或主持的完成提议均不能替代交付和任务验收。

受管调用仅允许匹配当前 CLI/配置/模型且未过期的能力证据。每个 attempt 使用独立 cwd，凭据环境与注册工作区解析分离；实际 stdin 为冻结正文，最终回答与日志隔离。首版仅使用禁用工具的文本成员，由 runtime 读取授权资料和保存成果；原生工具、业务目录修改和软件执行仍属 P7。当前已实测 provider 为 P3.1 记录的 Claude profile，证据有效期 24 小时，过期需要重新探针，不据旧报告永久放行。

## Studio 控制与调用证据（P5.1）

turn.interrupt仅用户可执行，绑定turnId/expectedEpoch及目标代际；同事务保存调整消息并停止指定回合，不暂停其他任务。退出未知仍须turn.reconcile。turns/:id/evidence同时展示协议与同attempt权威动作回执，protocolComplete=false表示最终协议尚未完整归档，不等于无副作用。overview.activity仅取真实记录的启动/结束和配置/观察模型。message-status按消息sequence批量刷新投递状态，不用原发送事件推断后续回执。

members/:id/capability的GET读取有效证据、POST以幂等键启动最多四次合成调用；cancel只控制本Studio拥有的活动操作。相同工作区/注册Agent跨实例去重，未确认进程组退出保持stop_unconfirmed并阻止再次启动。逐调用保存spawn前意图、进程身份和退出事实，重启不以Studio退出推断子进程退出。当前版本缺失进程身份的崩溃窗口保守保留占用，需人工核对，不提供一键强行释放。

客户端持久pending命令必须原key原内容重试；草稿确认按版本清理，晚回执不删除新草稿。409 cursor reset清两类快照并废弃旧请求；旧历史不回退最新投递状态。浏览器存储失败时阻止无法可靠记录身份的新提交。

## Studio 来源与验收视图（P5.2）

上下文、成果、决策与授权、全过程四个视图与会话/成员/任务互相连接。来源详情读取精确版本；消息通过 messages/:id 获取，不依赖消息恰好位于已加载的分页。trace/self_reported 明示未完整捕获。共同资料区别群、目标、任务范围，显式提升才能跨目标继承。历史目标只读，保留运行时明确允许的群知识提升。

HTTP JSON 和 SSE 在展示边界统一脱敏，存储正文和原始 hash 不变。显示值不能用作原始对象身份：decision.choose 按 decisionId/expectedRevision/optionIndex 转换成核心 decision.respond；grant.approve 按 requestId 精确绑定原请求的目标、成员、能力和对象；context.revise_saved_sources 按条目 ID/版本保留原来源；decision.replace 按旧决定保留原 scope/来源。HTTP 转换后仍走既有用户权限、代际、实体 revision 和幂等检查。上述命令只供 Studio 适配，不加入成员动作协议。

POST materials/provide 使用运行时原子登记，不在 HTTP 内同步读网络。新提供 locators 是目标级精确来源授权；失败请求通过 retryRequestId/expectedRevision 在事务内解析原来源，重复同键在 revision 改变后仍返回原回执。GET materials/:versionId 返回读取时间、原始 hash、脱敏正文及标记。

overview 增加 reviews 和按 goalId 索引的 completionIssues，完成条件沿用核心投影。成果采纳绑定指定当前主版本及有效独立复核，最新 revise 或 stale 不能回找旧 pass；目标完成独立检查所有必需交付、任务、决定和未结束回合。任务详情提供用户选择证据验收和有理由豁免，done+stale 仍可明确豁免；豁免不自动解除交付义务。

下一回合预览不启动调用；实际上下文读取冻结快照，展示四层输入、省略原因、字节、token unknown、宿主上下文 unknown，不展示内部推理。成果 Markdown 作为安全文本/结构渲染，代码围栏不执行；比较和下载保持精确版本，下载的是已脱敏展示正文。

## P7 执行与软件检查扩展

可选executions集合兼容无该集合的旧v1数据。restricted/check/legacy引用状态不代表任务验收；未结束或未知执行计入成员占用与控制等待。用户配置task.nativeExecution后，任务负责人可execution.request；回合退出后服务仅消费精确目录/检查授权，依次执行检查与报告，独立复核仍使用真实文本回合。

软件交付要求运行时完整文件报告、当前检查点和独立复核。task.accept/task.update(done)/artifact.accept/review.submit/goal.propose_completion及成功回执重放均核对当前目录和写代次，漂移拒绝采纳并标旧报告失效。普通材料或模型文本不能伪造executionBinding。

CLI/SDK与短期成员凭据见room-clients诊断文档；注册check为用户主机操作，不是模型任意shell。执行目录与Room权威数据隔离，当前拒绝.git、根.agentmesh、软硬链接、特殊文件及无法完整捕获输入；这是合作运行时校验而非同用户OS沙箱。
## 已关联工作流的用户调度

认证宿主可对已关联workflow/run调用`POST executions/:id/dispatch`，请求含`idempotencyKey`与`timeoutMs`。调度要求当前目标/负责人/精确referenceId的单次`workflow.dispatch`授权；不创建新packet，不允许文本成员自报授权。原生provider沿用其权限并在群工作区运行，可能写文件和执行命令，不属于受限Read/Edit证书路径。

可选dispatchId保存Room调度归属；overview.executionDispatches仅列当前服务拥有的活动job。每次provider尝试（含fallback、复核重试和fanout汇总）锁内复验范围并计预算，预留未启动也计费额但不虚增startedCalls。所有同cwd的provider写者共用资源许可。控制/目标代际/成员/时限变化仅取消自己的AbortSignal并等待真实child退出；重启未知调度不自动重放或以旧packet成功释放占用。

current返回awaiting_current，原宿主attach后后续调用需要新授权；最终current完成可在run锁内安全刷新终态。人工核对managed未知状态必须同时取得run锁及工作区许可，不能绕过存活写者；晚到finish保留已核对终态。workflow成功本身不产生软件验收证据。
