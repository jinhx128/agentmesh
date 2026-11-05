# 工作空间会话客户端方案审查记录

日期：2026-11-05。当前仅方案，不代表产品实现完成。本轮未改产品代码、未运行产品测试、未提交或发布。

> 范围变更说明：下方原五轮讨论中的团队模板、旧数据迁移/兼容、非Git差异方案均已被用户后续决定替代，仅作为历史证据保留。当前方案以文末“最新范围独立审查”及正式方案为准，不将历史审查当成新版批准。

## 第一轮

- AgentMesh packet：workflow-20261105215227。review指定注册Opus5.5（a-4fe00e0b），真实dispatch完成；decide=current。
- 完整方案已作为context-file传入，包含末尾第12节，未截断。
- 结果：4 Must / 5 Should / 2 Nit。全部核对采纳，以下为原始审查。

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

**结论**：方向可以实施。工作空间入口、模板与实例分离、1 人原地升级、自然语言主入口、旧 Call/Run 兼容这几个用户目标都有覆盖。但有 4 个缺口会造成串上下文、文件覆盖或迁移时出现双 owner，修订前不建议进入 P0.1。以下全是对拟议方案的审查，不涉及已实现能力。

下文 `WCC.md` 指 `docs/superpowers/plans/2026-11-05-workspace-conversation-client.md`，行号以该文件为准。

[Must Fix] WCC.md:59 — §2.1 的 ProviderSessionBinding 只用 conversation＋participant＋epoch 作键，没有执行目录（cwd）身份。§6.1（:202）把 `executionRootRef` 放在会话级，P5.1（:360）却说每个工作项各有执行根。Claude 一类 CLI 的原生 session 按 cwd 存放。失败场景：P3/P4 期间单人会话在原 Git 目录建立了 A 的绑定；到 P5 后改用受管 worktree，resume 会找不到 session，或者跑在错误目录。worktree 合入后被删除，也是同样的结果。最小修订：把执行根身份纳入绑定键，执行根变化必须新建 epoch，或者禁止变化。P5 之前，Git 工作空间的会话写入应明确为不可用或只读。

[Must Fix] WCC.md:111,236 — §3.2 只约束上下文组装和 API 过滤。§7 只对 Git 执行要求把控制数据放在目标目录之外。另有三条渠道不经过 HistoryGrant：
- 普通目录下，同一工作空间的 Room 数据。
- provider 的 transcript 存储。
- provider 按 cwd 共享的项目记忆（例如 Claude 的项目级 memory，需实测确认）。

失败场景：U5（:20）的另一实例用 Read/Grep 就能读到私有标记；同目录两个会话的 provider 记忆也会互相串。最小修订：所有执行根都排除 runtime 数据目录和 provider 会话目录，并按会话隔离或关闭 provider 的持久记忆。U5/A3 的验收要包含"成员用工具主动去读"的场景。做不到的部分写进 §3.2 的边界说明，不要声称已防护。

[Must Fix] WCC.md:211-213,296 — "旧 writer 版本门禁"只能写进新代码，已经发布的旧桌面 sidecar 和旧 CLI 不认识新的启动锁和握手。失败场景：用户还开着旧版应用，新 service 同时启动，两个 owner 一起写同一个 Room，或者各自 resume 同一个原生 session。最小修订：P1.2/P2.1 要写明旧二进制必然会遵守的阻断机制，例如它会拒读的 schema 变更或它已有的锁，并确认这个机制真实存在。还要规定新版本之间的版本偏斜策略：GUI 内置 service 与全局 CLI 版本不一致时，只能拒绝并提示，不能各起一个 owner。P2.Z 的故障矩阵加上"新旧版本并存"一项。

[Must Fix] WCC.md:152 对 :237 — §4.2 允许同一工作项内多个成员并行，§7 却只规定"多会话同一根写入排队"。失败场景：B/C 并行步骤在同一执行根同时写文件，A5 要求的"无文件覆盖"就不成立。最小修订：写许可按执行根发放，与会话无关；并行步骤默认只读或排队写，要并行写就各用独立副本或 worktree。

[Should Fix] WCC.md:154,292 — WorkItem 与已有 goal/task 的状态映射、排队项存在哪里、`unknown`/`waiting_user` 对应 goal 的哪个状态，都推给了 P1 合同，但 P1.1 只写了"可选 work 关联"，测试里也没有。另外 §4.1（:140）没写 IntentProposal 由谁产生：如果由默认应答者的原生 session 做分类，会把分类内容写进 A 的历史，它能看到哪些消息也不清楚。最小修订：P1.1 补上状态转换和映射表。router 用独立的无状态调用，上下文按发消息者的可见范围给。用 originMessageId＋kind 做唯一约束，并与 WorkItem 在同一事务内提交，保证崩溃后重跑 router 不会重复建项。

[Should Fix] WCC.md:115,152 — 默认应答者在执行长任务时，因为同成员 session 串行，普通追问会被阻塞，和 U1/U2"直接聊天"冲突。最小修订：写明忙碌时的行为。可以排队并显示位置，进度类问题走本地事实；或者提供显式的"不打断即时回答"路径。如果走旁路，要说明它的上下文从哪来。

[Should Fix] WCC.md:110 — "按规则补读"没有定义规则。授权缩小也做不到真正撤回，因为原生 session 已经读过。@ 寻址和消息可见性也没有分开。最小修订：HistoryGrant 只允许扩大；要缩小就新建 participant 或 epoch。@B 的消息默认仍然公开，补读给所有在边界内的成员。私密需求按 §3.2 的建议另开会话。

[Should Fix] WCC.md:314 — P2.3 的产出里有 invite，但 HistoryGrant 要到 P3.2 才有，依赖顺序反了。最小修订：把 invite CLI 移到 P3.2。

[Should Fix] WCC.md:119 — 会话状态只有 active/paused/archived，没有 U10 要求的可恢复删除态。paused/archived 对排队中和运行中的工作项怎么处理也没写。最小修订：补一张会话状态与工作项状态的联动表。

[Nit] WCC.md:279 — P0.3 引用了 `Conversation/MemberDetail` 组件，这类新组件要到 P3 才有，应改成现有组件名。

[Nit] WCC.md:400 — A14 的"20并发会话/2执行者"有歧义，需要写清楚是"每会话 2 个执行者"还是"全局 2 个执行槽"。

Summary: 4 Must, 5 Should, 2 Nit

---
_used_: skills=无 · tools=Read

## 主控修订

1. 会话原生绑定加入channel/cwd身份/执行根/profile，控制cwd固定；文件执行根固定，变化明确新epoch；保留worktree避免恢复目录丢失。不是直接把所有历史binding键改掉。
2. 邀请历史约束覆盖所有工具根；禁/隔离provider项目记忆与transcript，增加主动越界Read/Grep测试；无可验证边界的adapter不获得该门禁资格。保留非OS沙箱说明。
3. 核对现有RoomStore.parseFile对schemaVersion非1必拒、CURRENT/index严格schema及旧supervisor进程锁。增加真实旧二进制验证、停旧writer/持旧锁原子提交v2屏障、偏斜不启动第二owner。旧无permit的call/flow不能伪称和新服务协调。
4. 同会话B/C也按资源根单写者，不豁免。
5. WorkItem=Goal同ID投影及状态优先序明确；意图分类无状态且和A历史分离，命令事务以originMessageId/intentSlot唯一生效，防改kind重复执行。
6. 忙成员默认排队、状态查询/控制不等模型；不隐开旁路session。
7. 加入/退出后的公开消息边界、只扩展grant/缩小新epoch明确，@不是私聊。
8. invite CLI移至P3.2；会话deleted映射旧archived，暂停/删除联动表加入；P0现有组件路径/A14全局执行槽含义修正。

下一步：第二版交Opus5.5复审，未把修改本身当作外审已关闭。

## 第二轮执行记录

- packet：`workflow-20261105220303`，同一注册Opus5.5独立review；输入完整第二版及首轮审查。
- 首次dispatch在240秒超时，没有可用结论；原始日志`.agentmesh/restricted/workspace-design-review2-dispatch.log`保留。
- 按计划外审失败策略重试一次，超时上限360秒；重试结果待填，不因首轮意见已修改就认定复审通过。

## 第二轮结果与第三版修订

重试review在360秒上限内成功返回，保留首个timeout attempt。结论1 Must / 5 Should / 1 Nit，原轮多数问题已闭合。原始输出如下：

# Findings

## Accepted

## Rejected

## Needs Decision
- Reviewer a-4fe00e0b failed during review dispatch; decider must classify partial review evidence before completion.

## Raw Review Outputs

### a-4fe00e0b

前轮 4 Must / 5 Should / 2 Nit 已逐项对照第二版。Must 1、Must 4、Should 2 到 5、Nit 1、Nit 2 已闭合。Must 2、Must 3、Should 1 主体已闭合，各剩一个缺口，列在下面。我只读核对了现有代码：`store.ts:12,61` 用 `schemaVersion` 字面量 1 校验 CURRENT 指针和各文件，`supervisor.ts:59` 的 OWNER.json 和 Room 数据都在 `<workspace>/.agentmesh/rooms`，`rooms.ts:333,350-355` 规定 live goal 唯一，且 live goal 必须有一名启用的 coordinator（只有暂停时可以空缺）。以下全部针对计划，不代表已实现。

[Must Fix] WCC.md:236,240,251 对 :277 — §6.1 一处要求沿用原数据目录、在原路径提交 v2，另一处又要求控制数据统一放在 executionRoot 外。普通目录或 Git 原目录一旦作为执行根，`.agentmesh/rooms` 就在根内，两条规定冲突，U5 隔离和迁移只能满足一个。最小修改：二选一写死。一种是原地保留，把"置于根外"改为"根内控制目录由工具 deny 规则排除，并用越界读取探针验证"。另一种是迁移时把数据移到根外，原路径只留 v2 墓碑指针。

[Should Fix] WCC.md:277 — 写法是"自动记忆关闭或按会话隔离"。同一原目录被多个会话当执行根时 cwd 相同，provider 的项目记忆无法按会话隔离。最小修改：共享 cwd 时强制关闭 provider 写入的自动记忆。另写明仓库里已提交的 CLAUDE.md/AGENTS.md 属于正常项目输入，不算泄露。

[Should Fix] WCC.md:77,115 — 现有约束要求 live goal 有启用的 coordinator。计划只交接默认应答者，没提 coordinator。减员到一人、或单人会话的 A 不是 coordinator 时，状态校验会失败。最小修改：P1.1 写明 participant 与 coordinator 的映射，减员时同事务交接 coordinator，并补测试。

[Should Fix] WCC.md:175,181 — 映射表没有考虑会话级状态。会话处于 pausing/paused/deleting 而 Goal 仍是 active 时，界面会显示 running。另外 paused、waiting_user、ready_for_user 都算 live goal，等用户采纳期间新交办会一直排队。最小修改：映射表加入"会话冻结优先于 running"。同时写明 live goal 阻塞队列时界面怎么提示，以及用户有哪些推进操作。

[Should Fix] WCC.md:163 — `intentSlot` 没有定义。如果编号来自分类器输出，重跑分类可能编号不同，导致重复建项。最小修改：首版唯一键只用 originMessageId，slot 只能来自结构化 slash。

[Should Fix] WCC.md:251,253 — 旧版应用在迁移后仍可新建 v1 Room，计划只覆盖了已迁移的实例。最小修改：新服务把这类 Room 标记为"待迁移、只读"，等旧 writer 确认退出后再转换，并加入 P1.2 的测试。

[Nit] WCC.md:129,211 — 意外崩溃或重启后，没有未知状态的排队工作是自动续派还是等用户确认，计划没写。系统关机时退出确认会被绕过，也没写。最小修改：在关窗恢复表补上这两行。

Summary: 1 Must, 5 Should, 1 Nit

---
_used_: skills=无 · tools=Read, Bash（只读 grep/sed）

### 核对结论

- 接受控制存储原路径与执行根外约束冲突：选择外置唯一authority，原路径仅v2墓碑；搬迁有journal，全部验证前不开放工具。保留ID/native locator，不能保留第二可写库。
- 共享cwd明确关闭provider自动持久记忆；批准的CLAUDE.md/AGENTS.md作为项目规则正常输入。
- 单人自动内部coordinator，多人减员/交接同事务更新coordinator与默认应答者。
- WorkItem状态投影加入会话控制优先；paused/待用户验收占liveGoal槽，队列明确提示并提供继续/补充/采纳/取消/另开会话。
- 原消息生效唯一键只用conversationId+originMessageId，首版一条消息一个顶层意图；不接受模型slot决定去重。
- 迁移后旧版另建v1会话仅只读待迁移；不启动新owner，工具继续排除全部.agentmesh。
- 意外崩溃/系统关机后的既有队列默认冻结，用户明确继续；关GUI而service活着则继续，两者分清。

下一步：第三版只读复审。

## 第三轮结果与第四版修订

packet workflow-20261105221701，Opus5.5真实review成功。原始结果：

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

经核对，这一版还有 1 个 Must Fix 和 3 个 Should Fix。前两轮列出的问题都已覆盖。我按要求只读审查，没有改动文件。补充一处已核实的事实：当前成员会话的控制 cwd 在 `~/.local/share/agentmesh/room-member-sessions` 下（`member-session.ts:32`），不在 workspace 里面，所以迁移不会让旧 native session 的 cwd 留在执行根内。以下行号指 `docs/superpowers/plans/2026-11-05-workspace-conversation-client.md`。

[Must Fix] 2026-11-05-workspace-conversation-client.md:287 — §7 只规定“多个会话共享同一 cwd”时强制关闭自动记忆，没覆盖同一会话内成员之间的情况。场景：A 单人时在固定执行根里用执行 channel 工作，provider 按 cwd 写入自动记忆。之后 B 只拿到部分 HistoryGrant 加入，B 的执行 channel 用同一个 executionRoot，原生加载了 A 的记忆，于是看到边界前未授权的内容。这直接违反 U4/A3 和 P5.1 的验收。建议把触发条件改成“同一 cwd 上可见范围不同的 participant 或 epoch”，并在 P5.1 增加对应的越界探针。

[Should Fix] 2026-11-05-workspace-conversation-client.md:166 — 意图分类器能看到用户可见的全部上下文，它生成的 `proposedSteps/explanation` 是新写出来的文本，不对应任何 messageId。§3.2 按来源 ID 过滤拦不住这类文本。场景：用户让 B 按之前说的方案做，分类器根据边界前的消息写出步骤正文，派给 B。需要明确：派给某成员的步骤文本，只能由该成员可见的来源生成，否则先请求扩展授权。

[Should Fix] 2026-11-05-workspace-conversation-client.md:168 — 没有规定同一会话里分类与提交的顺序。场景：M1“帮我做 X”还在分类，M2“补充：用 Python”先提交了。M2 找不到 M1 的工作项，就绑到旧工作项或新建一项，导致补充落错或重复建项。需要按消息 sequence 串行提交，或让提交带上 expectedRevision，并且后一条消息必须等前一条生效后才提交。

[Should Fix] 2026-11-05-workspace-conversation-client.md:454 — A14 设定全局只有 2 个 provider 执行槽，但没说意图分类调用是否占用这两个槽。场景：两个槽都被长任务占着时，用户用自然语言说“停掉它”。这句话需要先过分类器，分类器排在它要停的那个任务后面，和 §3.2（121 行）“停止不等模型”的要求矛盾。需要给分类器预留独立槽，或者在分类前先做本地控制词预判。

[Should Fix] 2026-11-05-workspace-conversation-client.md:348 — 迁移旧多人 Room 要生成 legacy HistoryGrant（119 行），但 HistoryGrant 合同到 P3.2（380 行）才定义，而 P1.2 迁移、P2 实际切换都排在 P3.2 之前。这是阶段依赖矛盾。建议把 HistoryGrant 的 schema 和 legacy-full 语义前移到 P1.1。

Summary: 1 Must, 4 Should, 0 Nit

---
_used_: skills=无 · tools=Read, Bash

### 主控处理

全部采纳。所有受管channel关闭provider自动持久记忆，保留显式native对话会话，包含同会话不同participant/epoch；生成步骤/摘要继承全部输入来源的可见范围，不因变成新文本绕过HistoryGrant；普通意图按消息sequence解释/提交，明确既有对象的控制通道可优先；配置两个工作执行槽加一个独立意图分类槽，10秒分类超时给可操作按钮而不按关键词强执；HistoryGrant schema与legacy-full语义前移P1.1，P3.2才开放邀请交互。原始review开头称3Should，但结尾和正文列4Should，以正文和Summary 1Must/4Should为准。

## 第四轮定向审查

packet workflow-20261105222617，真实Opus5.5成功返回，1 Must / 3 Should。原始输出：

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

Not LGTM. All five revisions are in the text, but one closure is incomplete and three Should items remain. Nothing below was run; it is a text check of context.md.

**Status of the five prior findings**
- **Shared-cwd auto memory:** the rule is right, but the check that proves it does not come until P5.1. See the Must below.
- **Classifier-generated text:** closed by §3.2:136. Visibility comes from all inputs, not from the model's own account.
- **M1 create / M2 supplement order:** closed by §4.1:194.
- **Full work slots starving classification:** closed for the 2 work slots. A new contention point follows from it (second Should).
- **HistoryGrant schema after migration:** the schema is now in P1.1:372, but P1.2 does not use it (third Should).

[Must Fix] context.md:409 — P3.2 opens partial-history invites. Per §3.4:172, A, B and C share the per-conversation control cwd. P3.2's checks cover only message, task and generated-text leaks. The check that B cannot learn A's hidden marker through provider auto memory is only in P5.1:441, three phases later. Some providers write memory in the background without tools, so a no-tools channel is not proof. Minimal fix: copy the same-cwd/new-epoch auto-memory check from P5.1 into P3.2. If a provider fails it, refuse partial invites for that provider or give each participant/epoch its own control cwd.

[Should Fix] context.md:190,194,480 — Every natural-language message across all conversations shares 1 global classification slot with a 10s limit. With 20 conversations, as in A14, ordinary chat can wait about 200s. Because §4.1 serializes by sequence, one timeout also blocks later messages in that conversation. A natural-language stop can still starve behind other conversations' chat. Minimal fix: fair queuing per conversation plus a maximum queue wait, after which the message goes to manual object selection. Add classification queue wait to what A14 records.

[Should Fix] context.md:376-377 — P1.2 does not produce or verify the legacy-full HistoryGrant. That covers boundarySequence = the migrated max sequence and full visibility for existing members. P1.1:373 also has no test for the HistoryGrant schema or join/left boundaries. Minimal fix: add both to the deliverables and checks of those two slices.

[Should Fix] context.md:136,188 — Classifier input includes summaries of all candidate work items. Since output inherits visibility from every input, most proposals will be blocked from B and need regeneration. Minimal fix: the runtime records the actual input set, which is only the current message and the chosen target's fields.

Summary: 1 Must, 3 Should, 0 Nit

---
_used_: skills=无 · tools=execute_bash, read_file

### 第五版处理

- 控制cwd明确每workspace/conversation/participant/epoch独有，非成员共用；P3.2部分邀请开放前即做禁自动记忆真实探针，未通过不开放。
- 分类队列按会话公平轮询、最多单头竞争、排队20秒上限，超限可选择/重试/撤销，后续关联指令不能静默跳过；统计queue wait。
- P1.1增加HistoryGrant schema/join/left测试；P1.2产出legacy-full并逐成员比对迁移最大sequence和可见范围。
- classifier输入缩到当前消息/明确引用和选定目标字段，候选仅ID/非敏感标题/状态，不先喂所有工作项摘要；runtime记录实际输入集合，生成给成员的内容另按可见来源构建。

最后仅核对此4条关闭，不将范围审查误称产品测试。

## 第五轮定向确认与最终处理

packet workflow-20261105223133，Opus5.5真实review成功。四项重点修订确认闭合；最后一条Should是普通意图串行文字不一致。原始输出：

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

1. P3.2 provider 自动记忆测试：已闭合。L30 和 L74 都要求在部分历史邀请开放前，用真实 provider 做专属 participant/epoch cwd 及自动记忆关闭的探针。探针不通过就拒绝该 provider，不等到 P5。
2. 分类槽公平性和等待上限：已闭合。L49 定了按会话 round-robin、20 秒上限、超限后让用户选择、重试或撤销，A14 也记录超限率。
3. legacy-full HistoryGrant：已闭合。P1.1 定义 schema 和边界，P1.2 产出 grant，并做逐项比对和幂等测试。
4. 分类器输入范围：已闭合。L45 限定了输入来源并要求记录实际来源。

[Should Fix] context.md:49 — 原文“阻塞后续依赖它的普通意图”和 L53 的“普通意图按 sequence 串行”冲突，因为 M1 没解释出来之前判断不了谁依赖它。建议改成“阻塞同会话后续普通意图”。

Summary: 0 Must, 1 Should, 0 Nit

以上只是对方案文本的核对，不代表实现已验证。

---
_used_: skills=无 · tools=Read

### 最终主控核对

已逐字按建议把“阻塞后续依赖它的普通意图”改成“阻塞同会话后续所有普通意图”，明确不能先猜依赖或跳过。与下一段“每会话普通意图按消息sequence串行”一致；明确对象的结构化控制仍旁路。这是表述收敛，无新增设计，主控自审后关闭；没有再冒称获得第六轮整文LGTM。

全部已接受设计意见已写回正式方案，无被拒绝的已确认问题。方案状态为可供用户确认，产品实现not_ready。主要新增实施风险均转为明确前置门禁/实际测试；是否实现需用户另行授权。

文档检查：章节1–12连续；25个唯一slice；P0–P6均有阶段Z；无TODO/TBD或尾空格；源码事实核对涉及RoomStore schema拒绝、supervisor owner、私有native cwd及当前coordinator/liveGoal约束。未运行产品测试，未修改产品代码、用户数据，未commit/push/发布。

## 最新范围独立审查（2026-11-05）

- 用户明确：统一会话，创建时单人/团队，随后可增减成员；无团队模板；可切主而保留旧任务；可折叠文件面板，仅Git变更；无旧数据兼容但保留新版外部调用。
- 代码核对：当前core全局coordinator不满足切主不影响旧工作，本版改为会话primary与每WorkItem协调授权分离。
- 完整稿重整为12节、7阶段、26个唯一slice（含7个Z门禁）、18项验收。`git diff --check`与结构/占位/尾空格检查通过；核对package脚本，未运行产品测试。
- AgentMesh doctor认证探针通过；注册reviewer：a-4fe00e0b，Claude Code Opus 5.5 Xhigh。独立review packet：workflow-20261105233047，完整文档作为context-file。当前等待实际结果。

### 最新范围首轮结果与处理

实际review完成（fresh/hermetic，exit 0）：1 Must / 3 Should / 3 Nit。主控按源码及原文核对后全部接受。

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

这是方案审查，不是实现验证。我对照了计划文件 `docs/superpowers/plans/2026-11-05-workspace-conversation-client.md` 和当前代码。代码事实与方案描述一致：`packages/core/src/rooms.ts:319,333,350-352,615` 确实只有全局 `coordinatorId`、`role=coordinator` 和唯一的 `liveGoal`。已确认的几项决定之间没有发现冲突：团队不是模板、单人/团队只在创建时区分、切主不打断已有任务、只有 Git 有变更、无旧数据兼容、自然语言为主而 slash 辅助。问题集中在下面几个缺口。

[Must Fix] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:132 — 切主后，发给新主 B 的“补充/暂停旧工作”这类消息没有说明交给谁。场景是 A 正在协调 WorkItem1，此时切主到 B，用户未加 @ 发出“给刚才的任务再加 X”。按 :128 这条消息的接收者冻结为 B，但 WorkItem1 的协调权仍在 A（:125）。"由 runtime 按用户权限与目标 ID 处理" 没有回答三个问题：是否唤醒 B，补充内容送进 A 的 session 还是由 B 转述，B 是否消耗调用。如果实际由 B 处理，就等于切主偷偷换了负责人，违反 U5，A16 也没法写出确定的预期。建议写明：分类命中已有 WorkItem 时，用户控制按用户权限生效，内容投递给该工作的 coordinator，B 只作为消息接收记录、不被唤醒。同时，:125 只规定了单个 “@B 交办”，而 :348 要测“多对象”，多个 @ 交办时由谁协调没有定义。可以定为由 primary 协调，或要求用户澄清。

[Should Fix] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:142 — 执行根的确定和普通目录执行都排在 P5.1（:363），但 P4.1–P4.Z（:345–:357）已经要求真实 provider 完成单人小任务、多人成果和 B/C 并行。P4 阶段带写入的 Task 用哪个执行根，靠现有许可还是新的写串行，方案没有说。这是阶段依赖缺口。二选一即可：P4 只做只读/问答类任务并在 P4.Z 写明；或把“首次执行根确定 + 同根写串行”的最小部分前移到 P3 或 P4.1。

[Should Fix] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:217 — “不实现旧 reader” 和 :223、P2.1（:309）的 “检测旧 sidecar/进程/许可，旧未知 permit 不被忽略” 互相矛盾。检测旧许可必须读旧格式，按现在的写法 P2.1 无法实现。建议明确写一个例外：只读的旧锁/许可/进程探测器，列出它读哪些路径和格式；不读取旧会话内容，也不写入。

[Should Fix] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:207 — U10 要求保留外部调用，但方案没给出现有 CLI 的保留/移除清单。`packages/cli/src/commands` 目前有 rooms、sessions、workflows、reviewers、packet、studio、workspaces 等命令，方案只列了新增命令和 call/flow。需要补三点：
- 每个现有命令是保留还是移除；移除后给出什么明确的错误提示。
- flow/workflow 现在把 packet 写在项目的 `.agentmesh/runs` 下。这与 :215 “控制正文不放业务执行根”、与 “call/flow 接入服务” 是什么关系，要说明。
- D.3（:240 前后）要求每个 slice 都用 AgentMesh review/decide 外审。要写明实施期间用的是已安装的旧版还是开发中的新版，避免改造做到一半把审查通道本身弄坏。

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:201 — 服务重启后冻结的队列算不算“排队工作”，会决定 5 分钟空闲退出是否触发。建议明确冻结队列不阻止退出，这样和“有暂停记录可退出”一致。

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:411 — A16 建议补一句：切主后 B 收到的新交办，如果唯一工作槽被 A 的旧工作占着（:183），会排队并显示在等 A。否则验收时容易把“新默认给 B”理解成 B 立即开工。

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:285 — P0.3 的失败关联 UI 做在旧 rooms 的 Conversation/MemberDetail 组件里，而这些组件 P3 会替换掉。建议写明 P0.3 的能力要在 P3 或 P4 迁入新的统一时间流，并在对应验收里核对。

Summary: 1 Must, 3 Should, 3 Nit

---
_used_: skills=无 · tools=execute_bash, read_file


处理：
- M1：区分addressedParticipantId和effectiveRecipient；补充旧工作直达其coordinator，新主不唤醒/不消耗成员调用；控制runtime直接处理。多@交办按用户显式指定或首@确定协调者，不额外唤醒主。
- S1：P4明确禁工具文本协作，文件执行等P5门禁。
- S2：仅为阻止旧写者允许只读探测3类进程/许可元数据，列出路径/schema，不导入旧业务数据。
- S3：逐项核对cli.ts命令族，补保留/移除及错误清单；新版packet均外置；实施外审固定已安装0.3.5，与开发版隔离，新通路P6验证后再切。
- N1：冻结/等待用户队列不阻止空闲退出，未知活动进程仍阻止。
- N2：A16明确新主独立交办等待旧工作槽，不承诺立即开工。
- N3：P3.1迁入P0.3失败证据与恢复交互并回归五类失败。

无拒绝项。上述修订交独立复审，首轮裁决not_ready仅代表原稿需修订，不是实施测试。

### 最新范围第二轮结果

packet workflow-20261105233914，真实独立review成功；上轮7项全部确认闭合。新发现0 Must /2 Should /2 Nit，主控全部核对接受。

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

这是方案审查，不涉及实现验证。上轮 1 Must / 3 Should / 3 Nit 全部已闭合：

- **M1 切主后补充/控制旧工作**：`:125`、`:127`、`:129`、`:132`、`:133` 区分了 addressed 和 effectiveRecipient；补充直达原 coordinator，新主不被唤醒；控制由 runtime 处理；多个 @ 时取显式协调者或第一个 @。`:373` 和 A16 的测试与之对应。
- **S1 P4 阶段依赖**：`:184` 和 P4.Z（`:383`）限定 P4 只做禁工具的文本协作，文件执行等 P5。
- **S2 旧 reader 矛盾**：`:246` 只读探测的路径与源码一致，分别在 `packages/runtime/src/invocations/resource-permits.ts:60`、`packages/runtime/src/rooms/server-discovery.ts:33`、`packages/runtime/src/rooms/supervisor.ts:59`。
- **S3 CLI 保留清单**：`:216`–`:232` 覆盖了 `packages/cli/src/cli.ts:152-335` 的全部命令族，`:289` 固定使用 0.3.5 外审。
- **N1/N2/N3**：分别闭合于 `:204`、`:436`、`:354`–`:355`。

通读后的新问题如下：

[Should Fix] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:132 — 补充只处理了“交接”这一种竞态，没处理工作在补充送达前就结束的情况。场景：A 正在 WorkItem#1 的最后一轮；补充 X 已提交，正等“A 的下一安全回合”；这时 A 的本轮输出触发自动完成（`:190`“问答有最终输出可自动完成”），工作变为 succeeded，X 从未被消费，卡片却写着“已补充到工作#1，由A处理”。暂停、取消与补充并发时也一样，而且分类命中一个已终态工作项时怎么办也没定义。建议写明两点：完成判定要求已提交的补充都已被协调者回合确认消费，否则保持未完成，或把该补充标为“未送达”并让用户选择重开或新交办；目标工作已终态时不静默写入。同时在 P4.1（`:373`）的验证中加入“补充与完成/取消并发”。

[Should Fix] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:363 — P3.3 要求“工作责任交接”以及“移除仍承担工作的旧主需交接或取消”，但创建 WorkItem 的入口要到 P4.1/P4.3 才有。P2.3（`:344`）只有 create/send/status/events/delete/restore。P4.2（`:376`）又列了一次“转交工作 authority fencing”，两处归属重复。P3.3 用什么造出“承担工作的成员”、在哪一阶段交付交接原语都不清楚。建议：P3.3 只交付交接原语，用 runtime 结构化命令或测试 fixture 建立 WorkItem 来验证；P4.2 只负责协作链路中的交接和迟到动作的 fencing，并在 P4.2 依赖中注明复用 P3.3 原语。

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:373 — “控制不唤醒模型”与 `:174` 冲突：`:174` 规定明确目标的自然语言停止可以走分类控制路径，而分类本身是一次模型调用。建议改为“控制不唤醒任何成员 session”，只有结构化控制才零模型调用。

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:408 — `:289` 规定 P6 专门验证新 review/decide 通路后才切换，且不覆盖 `/opt/homebrew/bin/agentmesh`。但 P6.1 的“真实安装”没说安装到哪里，也没有哪个 slice 明确负责“验证新 review/decide 通路并切换外审”。P6.Z（`:415`）的独立 review/decide 也没写用哪个版本。建议在 P6.1 写明安装到独立前缀或 app bundle，并指定由哪一步完成切换验证。

Summary: 0 Must, 2 Should, 2 Nit

---
_used_: skills=无 · tools=execute_bash, read_file


处理：补充投递引入pending/consumed/undelivered及终态事务竞争，未消费不自动完成，暂停保留、取消/失败转未送达，terminal-first待选择新交办或撤销；P3.3交付交接原语并用结构化fixture验证，P4.2只复用集成；控制明确不唤醒成员而NL分类仍计费；P6.1独立prefix/App安装并验证新版外审通路，P6.2/P6.Z再切换。下一轮仅核对四项及相邻矛盾。

### 最新范围第三轮定向确认与定稿

packet workflow-20261106001040，真实fresh/hermetic独立review成功；前轮4项均关闭，结果0 Must /0 Should /2 Nit。

# Findings

## Accepted

## Rejected

## Needs Decision

## Raw Review Outputs

### a-4fe00e0b

本次只审查方案文档，没有做任何实现验证。上轮新增的四项都已关闭，只剩两处措辞歧义。

**四项核对**
1. **补充与终态的竞态**：`:134-135` 规定补充和终态判定在同一工作事务内串行处理。补充有 pending、consumed、undelivered 三种状态，记为 consumed 必须有处理回执。还有 pending 补充时不能自动完成，暂停时补充保持 pending，取消或失败时转为 undelivered。终态先提交时，后到的补充进入"待选择"，不会重开已结束的工作。P4.1（`:375`）有对应的验证项。已关闭。
2. **交接原语的归属**：P3.3（`:364`）只用结构化 fixture 交付交接原语，并写明"只在此实现一次"。P4.2 依赖 P3.3 并复用这个原语，没有另建状态机。已关闭。
3. **控制与模型调用**：`:375` 改成"控制不唤醒任何成员 session（结构化控制零模型调用，NL仍计分类）"。它和 `:131`、`:133`、4.1 节、A16 一致。已关闭。
4. **P6 外审通路**：P6.1（`:410`）写明 CLI 装到独立 prefix、桌面装到独立 App bundle、数据目录隔离，不覆盖正式安装。新通路通过后才在 P6.2 和 P6.Z 用作外审工具，P6.Z（`:418`）也指明使用这个新版本。这些和第 9 节第 3 条一致。已关闭。

**剩余问题**

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:135 — "若取消/删除先后与补充相遇"里的"先后"包括取消先提交的情况。下一句"若成功/失败/取消终态先提交，随后补充……进入待选择"也覆盖这个情况。于是取消先提交、补充后到时，可以读成 undelivered，也可以读成"待选择"。建议把第一句改成"取消/删除提交时已存在的 pending 补充转 undelivered"，后到的补充统一走 terminal-first 待选择。

[Nit] docs/superpowers/plans/2026-11-05-workspace-conversation-client.md:410 — "先由固定旧版reviewer审P6.1；另用新版CLI……验证"的写法，可以理解为旧版审查发生在新通路验证之前。这和本轮请求说的"新版通路经旧版审查通过后才切换"顺序不一致。建议写明顺序：先完成新通路验证，把证据（二进制路径、版本、hash）放进 P6.1 的审查材料，再由旧版 reviewer 审查，通过后切换。

Summary: 0 Must, 0 Should, 2 Nit

---
_used_: skills=无 · tools=execute_bash, read_file


最终主控处理：
- 取消/删除只将“提交时已存在的pending”转undelivered，终态/删除先发生时后到补充统一待选择，消除两条规则重叠。
- P6.1先验证新版通路并归档二进制路径/版本/hash，再由固定旧版工具调用reviewer审查，通过后P6.2/P6.Z切换；消除先审后测歧义。

两处均按reviewer原建议修正文案，主控比对相邻条款关闭，不新增结构，不再冒称第四轮整文LGTM。所有已接受意见处理，无拒绝/未解决设计发现。设计交付ready仅指方案可供后续实施；产品实现not_ready，所有P0–P6未执行。

文档检查：12节、12需求、18验收、26唯一slice、7个Z；链接/占位符/尾空格及git diff --check通过。只改主方案、审查日志和根plan索引；无业务代码、用户数据、提交、安装或发布改动。
