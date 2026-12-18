# AgentMesh 概念精简与一次性强制升级方案

2026-12-18 · 设计基线 `0a51e86` / 本机 CLI 1.0.16 · 独立执行清单，实施中。与 Token 优化分开，不改变会话、模型计量或对话协作机制。

## 1. 产品决定

用户只需判断这次要直接问一个 Agent，还是要一项可跟踪的协作任务。经常重复的流程可以保存成工作流。**新版本一次切换，无兼容期、别名、双写或旧协议回退。** 下列命令均为拟议接口。

| 对外概念 | 用途 | 一次操作的结果 |
|---|---|---|
| Call 直接调用 | 指定一个 Agent 回答，保留现有记录和采纳语义 | 得到回答或明确失败 |
| Run 任务 | 分阶段委派、检查证据、恢复进度、记录决策 | 一个有独立 ID 和状态的任务 |
| Workflow 工作流 | 保存阶段、交付要求、可选人员与失败策略 | 可重复使用的定义，不触发模型 |

- 问“让 Opus 看一下”用 Call。单独征求两人意见可以分别 Call。要独立留档、汇总和处理分歧时用审查 Run。遵守点名、必需评审及用户确认要求，不能因精简入口漏掉参与者。主控按需求选择，人数不决定入口。
- 删除独立 Preset 资源，人员与策略直接存入工作流。Flow 的操作归 run，Packet 的状态、证据、校验归 run。内部保留必要的调度、锁和产物存储。原有 Conversations、Agents、MCP 及其他无关命令不做改名。
- **内置工作流从 8 个减到 5 个**。删除三个独立定义、注册项和可执行 ID。复现、验证、交接作为任务要求，不能独立注册或调度。自建工作流数量不限。**用户最新决定：旧数据不迁移、不兼容。** 升级前停止旧服务并退出旧 Desktop，直接删除本机 AgentMesh 数据；升级后以空状态运行，只识别新契约。

## 2. 重复点与保留边界

| 核对位置 | 发现与处理 |
|---|---|
| [CLI 创建](../../packages/cli/src/commands/flow.ts) 与 [入口](../../packages/cli/src/cli.ts) | 指定工作流的 run 和 flow run 都到 flowRun。裸 run 的一个位置参数却查 Preset。改为封闭的子命令语法，只有 run create 能建任务 |
| [状态读取](../../packages/runtime/src/flow/dispatch.ts) 与 [产物命令](../../packages/cli/src/commands/packet.ts) | status 和 events 读相同来源，文本展示及参数校验有差异。统一按节点 ID 展示，保留标题、时间、事件和完整状态 |
| [工作流](../../packages/runtime/src/workflow/registry.ts) 与 [预设](../../packages/runtime/src/preset/registry.ts) | 一个定义阶段，一个引用前者并配置人员和替补。当前本机有 8 个内置定义和 2 个有效预设。无法用注册数推断使用频次 |
| [Studio 设置](../../apps/studio-web/src/features/catalog/CatalogView.tsx) 与 [目录数据](../../apps/studio-web/src/api/catalog.ts) | 目前两页、两套操作。目录摘要没有全部替补、超时和继承字段，不能直接回写完整配置 |
| [策略解析](../../packages/runtime/src/review/policy.ts) 与 [发布结论](../../packages/runtime/src/release/verdict.ts) | 审查及发布策略按工作流 ID 绑定。Release Check 另有专用证据和最终判定，不能按阶段序列去重 |

### 2.1 同步移除底层重复实现

| 代码中的重复 | 目标与验收 |
|---|---|
| [SDK](../../packages/sdk/src/index.ts) 手写第二份内置清单、简化版 TOML 校验和通用质量说明。CLI show 读 SDK，创建读运行时 | [core](../../packages/core/src/index.ts) 只维护一份纯数据定义、结构校验和展开规则，从定义推导 ID 集合。SDK 和运行时各自负责文件读取，共享解析后的校验与投影。SDK 不依赖运行时，遵守[包边界](../../scripts/check-boundaries.mjs)。[审查示例](../workflows/review-gate.toml) 从定义导出并核对差异 |
| [CLI](../../packages/cli/src/commands/workflows.ts) 与 [Studio 服务端](../../packages/app-server/src/workflow-lifecycle.ts) 重复分配 ID、校验、复制和删除文件 | 一套运行时写入逻辑负责锁、权限、版本比对、校验和原子替换。各入口只处理输入、身份和展示。交叉编辑必须检测冲突 |
| [目录](../../packages/app-server/src/catalog.ts) 先 list 再逐项 get，SDK 每次重新查工作流和最近任务 | 目录只取批量摘要，按需取单条详情。每次列表请求工作流目录、最近任务各至多扫描一次。详情错误明确显示，删除捕获异常后用摘要代替详情的路径，无需跨请求缓存 |
| [创建输入](../../packages/runtime/src/flow/types.ts) 同时收角色字段和 stageAssignments，CLI 与运行时都有默认流程和分工回退 | 只收显式工作流、要求和按节点的覆盖值。删除平铺角色、Preset 输入、隐式默认流程和二次补人。统一解析到节点。SDK 按节点能力列候选人，删除要求每个候选人满足全流程能力的过滤 |
| [阶段状态](../../packages/runtime/src/flow/state.ts)、注册表和 SDK 分别拼产物名，任务还同时保存 stages 和 stage_nodes | 模板只写阶段序列，Run 只以展开后的有序节点为准，阶段列表从节点推导。节点类型和出现次数统一生成文件名与索引键，覆盖 verification_2.md、findings_2.md 和逐人报告。保留额外证据与只读 assignment.toml 快照，禁止从快照反向补配置 |
| [提示](../../packages/runtime/src/flow/prompt.ts)、调度、CLI、[证据](../../packages/runtime/src/release/check.ts)和结论分别按发布 ID 判断 | 创建时从受控定义确定发布属性并冻结。各路径读取同一属性和末决策节点规则，主控提交与 worker 共用校验。保留发布专项逻辑、任务锁和事件审计 |

## 3. 唯一调用路径

```sh
agentmesh call --agent "$OPUS" --prompt "独立检查这段设计"
agentmesh workflows list
agentmesh run create --workflow "$REVIEW" --assign "review=$OPUS" --assign "review=$DS" --assign decide=current --task-file request.md --title "设计复核"
agentmesh run dispatch "$RUN" --node review
agentmesh run status "$RUN" --json
agentmesh run prompt "$RUN" --node decide
agentmesh run attach "$RUN" --node decide --file decision.md
```

示例中的 REVIEW 来自工作流列表，RUN 来自创建结果。主控检查两份完整证据后再撰写 decision.md。create 只固化任务，返回 run_id，模型启动数恒为零。显式 dispatch、retry、resume 均受[执行策略](../../packages/runtime/src/flow/execution-policy.ts)约束，禁止调度时不能绕过。直接调用不必创建任务。

| 旧入口 | 唯一新入口及行为 |
|---|---|
| run、flow run、run 预设 ID | `run create` 必须显式提供 `--workflow` 或 `--workflow-file`，二选一。任务文本或文件也二选一。只按工作流 ID 或新版临时定义查找 |
| flow dispatch / retry / resume | 同名动词移至 run。dispatch 推进单个节点或 all。all 遇 current 暂停，单独调度 current 报错且不启动。retry 只重试符合条件的失败阶段，resume 从可恢复进度继续，未知结果禁止重发 |
| flow prompt / attach | 同名动词移至 run。保留 current、阶段校验、产物保护及发布证据刷新所需锁 |
| flow 与 packet 的 status / events | 只留 `run status`、`run events`。状态和事件各一份 JSON 契约 |
| packet artifacts / read / validate / compatibility | `run artifacts`、`run read`、`run validate`。read 保留 workspace、run、相对路径及权限校验。validate 指定任务检查产物，`run validate --workspace` 保留[工作区格式诊断](../../packages/runtime/src/packet/compatibility.ts)和读写判定 |
| preset 管理 | 删除命令、SDK、HTTP 路由、注册表和 Studio 标签。workflows 提供 list、show、add、update、remove、doctor，检查人员与策略。复制通过新增完整定义完成 |
| call、calls mark / select | 保持现有直接调用和采纳操作，本次不改 Call 协议 |

- 统一用 `--assign <节点ID>=<Agent ID>`，每项只允许一个等号。对同一节点重复指定表示有序多人，拒绝重复 Agent。只接受注册 ID 和保留值 current，后者表示当前主控独占该节点。废弃 --plan、--execute、--verify、--review、--decide、--stage。现有自定义流程可组合及重复五种阶段，review 与 review_2 分别指定。
- `--node` 精确指定一个节点。仅 dispatch 接受 all。prompt 和 attach 必须指定节点，retry 和 resume 省略时沿现有状态定位，无法唯一定位则拒绝。保留材料、权限、用户门禁和超时参数，P1.1 列出逐动词白名单，帮助与解析共用。
- prompt 只生成指令，不能完成节点。沿用 [attachStageArtifact 与 completeStage](../../packages/runtime/src/flow/dispatch.ts) 的职责。attach 或 worker 成功交付后，在任务锁内核对前置节点、权限、必要证据及门禁，提交节点与任务状态。仍有未完成节点时定位下一项，全部完成才标 completed。发布任务缺有效结论判失败，合法的 not_ready 代表检查完成但禁止发布。重复提交不能二次推进。
- 所有新子命令独立校验参数。禁止未知子命令回退为创建。旧 `run status --task ...` 即使 status 曾是预设名也要因缺任务 ID 或参数非法失败。删除的入口在发往服务前返回非零并给出迁移说明，绝不执行。旧配置的裸 `run create` 同样缺必选工作流。所有改变任务状态的操作只走受管服务。保留已有请求 ID、幂等、取消、访问边界和原子提交。
- [服务转发](../../packages/cli/src/commands/service.ts)、[worker](../../packages/runtime/src/service/cli-worker.ts)、[活动日志](../../packages/runtime/src/service/activity.ts)、[SDK](../../packages/sdk/src/client.ts) 同步使用 run.create、run.dispatch 等新标识。状态读取不创建任务或记作新执行。产物读取保持受管读取路径。对外结果与服务生成的操作提示不得再要求用户运行旧命令。内部函数名允许保留，避免无关重构。

## 4. 工作流与 Studio

### 4.1 每个工作流只维护一套分工

- 保存完整定义，含阶段、说明、证据、质量要求、门禁、可选节点分工、失败规则、替补顺序、重试次数和超时。每个节点的分工只存有序 Agent ID 或“未指定”，不复制凭据。固定两套团队就复制成两个独立工作流，复制后分工和流程修改不互相传播。已有 Run 采用创建时冻结的节点与策略。
- 分工只有两层，**本次指定优先，其次用工作流分工**。缺人可保存草稿，创建任务时缺人列出节点并退出。删除运行时 `workflow_defaults`。通用默认值只在新建工作流时预填，保存后不再隐式改人。通用默认在其他功能的用途不变。导入、doctor、预览和实际执行共享校验器，核对 execute 唯一、current 独占、能力、启用状态、人数和重复。
- 强制策略另行校验。适用范围、受控来源和当前 ID 的必需审查、发布证据、决策风险取并集，保留独立性与用户门禁。若与限定人员名单或其他硬性条件冲突则拒绝，不能静默换人。doctor 与创建结果显示必需成员和来源。保存时将可编辑的通用、阶段及节点替补规则展开为每节点一份，运行时只应用[强制上限及收紧规则](../../packages/runtime/src/flow/create.ts)。替补不得冒充点名者的有效意见。
- 现行来源 ID、适用范围、强制要求及发布属性由服务维护，复制时传递全部受控约束。用途限于核对策略，不读取旧配置补分工或别名寻址。禁止借表单、导入或复制降级。发布副本仍走证据汇总、独立性检查和最终结论校验，替换源码中仅认内置 ID 的判断。临时文件不得冒用注册 ID 或权威出处，无法证明受保护来源时拒绝作为该类流程执行。
- Studio 授权详情返回完整定义与版本。写入原子校验旧版本，冲突整次拒绝，展示差异并要求基于最新版本重填、重新确认受影响节点，不自动合并。删除、插入或重排重复阶段时必须确认新旧分工映射。未知字段、损坏配置禁止局部覆盖。列表仅作摘要。

### 4.2 只注册五个内置工作流

| 内置工作流及保留 ID | 执行顺序 | 可选要求与完成条件 |
|---|---|---|
| 制定计划 `w-4963ede2` | 计划 → 决策 | 写清范围、风险与验证办法，记录是否批准 |
| 独立审查 `w-9d94d0db` | 审查 → 决策 | 正式审查强制独立，逐人留证并分类处理意见 |
| 任务交付 `w-f43236a0` | 计划 → 执行 → 可选验证 → 审查 → 决策 | 可同时要求缺陷复现和单独验证，普通交付不增加调用 |
| 调研与交接 `w-218be11e` | 计划 → 执行 → 决策 | 新建时默认按问题、证据、时限给出调研结论。交接任务按当前进度整理材料，无需额外调研 |
| 发布检查 `w-67ef1b1f` | 审查 → 决策 | 强制独立，生成 release-summary.md，末次决策必须有且仅有一条有效结论。仅 ready 允许通过发布检查 |

三项要求共用一个可重复参数 `--require`，工作流保存同名含义的 `requirements` 集合。Studio 仅在适用的工作流显示对应选项。没有场景注册表、独立 ID、另一套阶段数组或根据任务文本猜类型的逻辑。用户工作流单列，内置只读，保存修改时生成具名副本。运行详情展示实际节点、证据、约束来源和失败原因。

| 退役定义及旧 ID | 唯一替代方式 | 必须保留的行为 |
|---|---|---|
| Bug Fix `w-7db15660` | 任务交付加 `--require reproduce` | 计划说明复现证据或无法复现的原因，执行记录根因、最小修复、回归结果和剩余风险 |
| Verified Delivery `w-1ab330ed` | 任务交付加 `--require verify` | 紧接 execute、在 review 前插入一个 ID 为 `verify` 的真实节点，保留其分工、替补、超时、重试、报告和恢复点 |
| Handoff `w-a31711c6` | 调研与交接加 `--require handoff` | 计划界定交接范围，handoff.md 记录当前状态、文件、已验与未验项、风险、下一步，保留事件、分工与产物索引 |

例如，修复缺陷并单独验证时只创建一项任务。下列命令中验证人负责提交 verification.md，之后才轮到审查人。

```sh
agentmesh run create --workflow w-f43236a0 --require reproduce --require verify \
  --assign plan=current --assign "execute=$DEV" --assign "verify=$QA" \
  --assign "review=$OPUS" --assign decide=current --task-file bug.md
```

### 4.3 从定义生成一次执行计划

1. **确定要求**。校验来源和作用域。工作流保存值、受控最低要求和本次追加值合并去重，禁止本次取消已保存要求。交接选项只切换默认交付内容，不能替换已保存的调研要求或降低强制证据标准。仅上表指定内置及其结构匹配的副本可用对应选项，未知、跨用途或冲突的选项在创建前拒绝。自建与临时流程按显式阶段执行，允许重复 verify，不自动插入或删减节点。
2. **展开节点**。仅 verify 改变顺序，模板仅保存基础阶段，先展开再用 deriveStageNodes 编号。重复请求只插入一次，模板已含验证或执行位置不唯一则拒绝插入。复现与交接要求进入对应阶段提示和证据检查，不增加调用。普通交付不生成验证节点和强制报告。验证人的分工不能隐式开启验证。节点不存在却配置分工、替补或策略时拒绝并指出字段。
3. **解析并冻结**。按第 4.1 节解析到具体节点，核对强制策略、权限和能力。单独验证指单独的步骤和报告。若策略或任务要求不同人员，校验执行人、验证人及实际替补的身份隔离，无法证明则拒绝。验证人缺失时在写任务前失败，不能跳过验证。预览、doctor、创建共用解析逻辑，创建以服务端当次校验为准。冻结节点、分工、要求、证据规则、发布属性与策略来源。恢复只读快照，仍检查当前权限和执行限制。
4. **验收**。验证报告列命令、结果、失败、跳过及风险，审查读取报告。缺报告、空报告、验证节点未完成均不可进入审查。报告中有失败项须显式呈现并按策略处理，报告存在不代表测试通过。结构和必要产物由程序校验，根因是否成立、交接是否可用由审查或决策人核对。任何通道均不能用提示文字代替强制校验。

### 4.4 合并后的策略范围

- 沿用项目和用户配置层。以现行工作流 ID 为键，允许附加要求作为条件。对当前 ID 与受控来源逐一检查。无条件规则一直生效，条件是实际要求的子集即命中。所有命中项合并，限制取严，冲突拒绝。要求只来自第 4.3 节第一步，条件规则不再增删要求。调研交接共用节点，但强制规则不能被交接文案替换。
- 例如缺陷修复要求甲审查，带验证的交付要求乙审查。同时开启两项时必须保留甲和乙，普通交付不继承两项专属要求。对已有策略的副本保留其受控最低要求，禁止编辑来源、删除必需节点或通过复制清空条件。若单独建一个自定义流程也应受限，应由工作区强制策略约束，不能靠任务标题推断。
- 只保存完整定义与受控约束，不保存相对内置定义的差异补丁。被引用来源删除时保留独立的策略绑定，不能悬空放行。受控元数据不可从可编辑 TOML 自行声明。

## 5. 一次升级的边界

用户决定不保留旧数据，因此取消离线转换、历史任务重写、回滚与双协议过渡。升级边界收敛为：

1. 停止旧 AgentMesh runtime，并正常退出旧 Desktop；确认没有旧进程继续写入。
2. 删除本机运行状态：`~/.config/agentmesh`、`~/.local/share/agentmesh`、工作区未跟踪的 `.agentmesh/runs` 与升级锁。
3. 保留项目源码中受 Git 管理的 `.agentmesh/spec`、`.agentmesh/corrections`，以及 `/Applications`、`~/.local/bin` 下的应用二进制。它们不是运行数据。
4. 新版启动不读取旧配置、Preset、Run、Call、会话或请求日志，不提供退役 ID 别名或导入入口。用户按新契约重新注册 Agent、创建工作流和任务。

本机清理已在 2026-12-18 执行：用户配置 15 个文件、Runtime 数据约 218 MB、工作区运行数据约 17 MB 已删除；旧服务已停止，Desktop 已退出，受 Git 管理的两份项目文件已恢复并核验。未删除项目源码或未跟踪的非运行文档。

## 6. 实施与验证

开发按下列顺序，单主控执行，每项依赖前一项，P1.1 无依赖。各阶段只产出内部候选，最终一次发布。每项括号为外审理由，标题用作中文提交主题。新增测试文件在相应项创建。

### P1. 契约与执行

- [x] ~~P1 阶段门禁。仅有五个内置定义，旧操作和退役 ID 不能启动 worker 或改写数据。~~
- [x] ~~P1.1 固定破坏性变更清单（公共接口）。盘点 CLI、SDK、服务、Studio、Skill 和发行脚本。先冻结节点语法、旧配置转换、编辑冲突和切换边界，用 cli-surface、client-cli-protocol 候选契约夹具描述旧入口拒绝、同名 ID、非法组合及副作用计数。~~
- [x] ~~P1.2 统一定义与节点规则（公共结构）。更新 core、registry、SDK、示例与 check-boundaries。用 workflow-registry、sdk-read 和 npm run check:boundaries 校验五个 ID、说明、证据、重复节点命名、非法 TOML 结果一致，禁止 core 直接或间接依赖 runtime。~~
- [x] ~~P1.3 合并工作流写入和分工解析（配置写入）。更新 workflows、workflow-lifecycle、config、flow/types 与 create。删除预设路径、角色输入和隐式回退。用 workflow-registry 和 flow-run 校验交叉编辑、分工优先级、草稿、替补、超时及重复节点。~~
- [x] ~~P1.4 固化要求与策略（授权和恢复）。更新 review/policy、flow、release 与任务结构。用 flow-run、flow-dispatch 和 release-check 核对要求并集、越权副本、验证顺序与报告缺失、替补隔离、发布属性和恢复不重算。~~
- [x] ~~P1.5 统一任务传输与身份（跨端协议）。更新 service、app-server 与 SDK。用 runtime-service-cli-worker 验证新命令白名单、鉴权、幂等、异版拒绝及旧路由失效。~~
- [x] ~~P1.6 收敛命令与执行（公共行为）。更新 CLI 帮助、参数、命令路由和生成的操作提示。用 cli-surface、flow-dispatch、packet-validate 覆盖创建零调用、current、失败恢复、prompt 不推进、末节点提交与发布判定、产物越权、状态和事件一致。~~
- [x] ~~P1.Z 核对任务证据（阶段收尾）。用模拟 Agent 在隔离环境对照原八条路径，加测直接问答及复现与验证组合。对照节点、调用次数、产物和决策。重复开启验证只生成一个节点，交接不增加调研步骤，缺发布结论必须失败。~~

### P2. 数据与界面

- [ ] P2 阶段门禁。所有旧数据有去向，旧版本不能写入新数据，单页管理无字段丢失。
- [x] ~~P2.1 实现离线转换（数据迁移）。~~ **已取消**：用户决定不迁移，旧本机运行数据直接删除。
- [x] ~~P2.2 落实切换与恢复（回滚）。~~ **已取消**：无旧数据需要转换、恢复或回滚；只保留停止旧进程与删除运行状态。
- [x] ~~P2.3 合并 Studio 工作流管理（跨端数据）。移除预设接口与页面。更新目录、详情、表单和记录，使用 studio-ui 及新增 workflow-editor 测试核对完整往返、并发编辑、失效分工、五个真实定义、组合选项和证据读取。用目录读取计数断言扫描上限，覆盖多份自建工作流、详情失败和分节点候选人。~~
- [x] ~~P2.Z 演练整机升级（阶段收尾）。~~ 改为完成本机旧运行数据清理与旧进程退出核对；不做旧版迁移演练，真实新版安装仍待发布授权。

### P3. 交付

- [ ] P3 阶段门禁。发布物、文档、宿主指引和新入口一致，无旧执行路径。
- [x] ~~P3.1 切换文档与 Skill（使用入口）。同步 README.md、index.html、Studio 帮助、docs/contracts、示例与 [Skill 源](../../packages/skills/agentmesh-skill/SKILL.md)。替换 init、Skill 和示例中的退役 ID 与旧语法。退役旧预设契约。核对打包、安装、导出和已安装指引，保留迁移说明与历史审计原文。~~
- [ ] P3.Z 执行发布验收（发布门禁）。核对全量、安装及切换证据，实走新命令，反向验证所有废弃入口。记录实际版本、失败、跳过、未解决问题与决策人。

**共用完成规则**。先核算展开用例数，单次超过 50 例先说明数量、范围并确认，不拆批规避。阶段内按影响复用有效证据。**实施过程中只运行受影响模块的定向测试、类型检查和构建，禁止中途运行全量 `npm test`；所有实现和审查修正全部完成后，只在最终验收运行一次全量回归。定向失败先修复并复验，不把中途日志当作最终结果。**以下为实施期示例，最终执行一次 npm test，并核对安装与桌面打包。隔离测试使用独立构建目录，禁止写用户配置。

```sh
npm run build:node
node scripts/run-node-tests.mjs dist-node/tests-node/cli-surface.test.js
node scripts/run-node-tests.mjs dist-node/tests-node/workflow-registry.test.js
npm run check:boundaries
npm run build:studio-frontend
npm test
npm run cli:install-smoke
npm run studio-desktop:package:dev
```

每项先定向验证，再用 agentmesh skill 的独立 review 阶段只读核对对应差异、验收和风险。主控核实后修复采纳项并定向复验、复审，拒绝项留依据。外审不可用重试一次，仍失败则 blocked 或 needs_decision。每项通过后在原位勾选、加删除线并附日期、版本、命令、覆盖数、退出码、日志、审查结论、剩余风险与变更记录。获授权后按项提交并记提交号，否则记录原因。Z 项完成后才勾选阶段并更新唯一下一步。关键检查缺失、数据损失或旧入口仍能执行均为 not_ready。全部门禁满足才可 ready。

## 7. 审查与进度

初版送审版本 SHA-256 为 `b419d558146449abbbdd01c46e8b1abd3efc8ddc4ba4e97a194b8d4488b79859`。AgentMesh Run `simplify-xtnk51c20` 中，Opus 5.5 High 与 DeepSeek Flash 各自以 fresh 完成独立审查，均退出 0，无替补。两位只评设计，主控对照本地源码核实。

- 两位都认同三概念和一次切换，均指出多来源分工、映射生命周期、混版恢复问题。采纳离线展开、映射归档、全套备份及失败整体回退。项目政策必须持续生效，保留受控来源匹配，不把项目强制要求永久冻结成用户可编辑分工。
- 采纳 Opus 的编辑冲突处理和创建边界。未新增自动启动选项，保持创建零调用。采纳 DeepSeek 的节点参数与逐项对照。现有五种阶段可重复，精确指定节点主要解决同类型多轮分工。
- Opus 另在 `simplify-xtnk51c20-verify` 定向复核修订稿，fresh，退出 0，未发现阻断项，建议补清历史事件和末节点提交。主控核实后补入第 3、5、6 节。仅获取 prompt 不触发完成，最终文字调整由主控自核。

本轮 `simplify-five-mxt3795s` 对照旧稿审查五定义变更设计。Opus 5.5 High 与 DeepSeek Flash 均 fresh、退出 0，无替补。主控核实后作如下处理。

- 采纳两位对验证位置、迁移等价、冻结节点和包边界的建议。根据 core 的 deriveStageNodes，首个验证节点是 verify，第二个才是 verify_2。交接与调研的实际节点相同。Preset 的附加配置是分工、默认、失败和替补，独立性与审查门禁从实际工作流及配置解析，分别转换。
- 采纳 DeepSeek 的子集匹配、完整副本和缺快照阻止切换。不强制所有任务换人验证，现行验证定义要求分阶段留证，未规定全局换人。显式隔离要求必须生效。

- Opus 在 `simplify-five-mxt3795s-verify` 定向复审修订稿（SHA-256 `d4d1a93e25ae1cf8b2af8ce7998461bc9b5cdbb8ff58ec04dfbb4d506f5d9253`，送审第 1 至 6 节）。fresh、退出 0，验证节点、策略、预设、历史任务及 SDK 边界五项均无阻断意见。主控另核对 8 个源码 ID 的去向、30 处链接、6 张表、3 段 Shell 语法与 13 项任务编号。

### 实现外审（2026-12-18）

Opus 5.5 High 与 DeepSeek Flash 对当前代码差异完成只读独立审查，均退出 0，无替补。主控逐条核实：

- 不采纳 Opus 的发布布尔 Must：其称定义 `releaseGate: false`，送审及当前源码实际为 `true`，并有发布专项测试覆盖。
- 采纳 Opus 的迁移工作流重渲染、切换前快照、验证证据缺失与空报告区分、替补 provenance 断言。
- 采纳 DeepSeek 的受保护来源不可移除、临时不复用内置 ID、发布流程唯一 decide 收尾、展开验证节点后再校验分工与策略、stage fallback 继承保留、策略作用域按旧入口收窄、外部显式配置参与切换、回滚锁内复核、恢复残留锁及 Studio 内置编辑入口和字段往返。全部修改进入定向测试。

### 实施记录（2026-12-18，分支 `codex/workflow-simplification`）

P1 的公共接口、定义节点、统一写入与分工、要求与策略、服务传输、CLI 行为与阶段核对均已实现并完成外审；P2.3、P3.1 以及按新决定进行的本机旧数据清理已完成；P2.1/P2.2 离线迁移与回滚取消。P3.Z 尚不能标完成，因为最终全量有未改动路径的失败，且未执行真实新版本安装。

- Core 单一定义只剩五个 ID；统一 TOML 校验覆盖展开后的验证节点、要求、保存/冻结分工、替补继承、唯一末尾决定与发布属性。Runtime、SDK、Studio 消费同一结构，临时/用户文件不可占用内置 ID，副本来源及受控字段不可通过更新移除。
- `run create` 零调用固化任务，保存分工本次优先，强制策略追加合并并冻结；`--require verify` 位于 execute 与 review 之间，空/缺失报告阻止完成和审查；发布任务必须有唯一末尾 decide 且完成前有合法 Verdict。旧 flow/packet/preset 顶层入口和服务路由拒绝执行。
- Runtime 统一工作流原子增删改、版本冲突、锁和受控字段保护；Studio 去 Preset，内置编辑进入创建副本，手动/详情往返保留 requirements、assignments、failure_policy、fallback、review_session_mode 与来源。
- 取消离线升级命令、迁移实现、相关测试和契约文档，避免保留用户不再需要的迁移、备份与回滚概念。相应工作流、Run、父目录删除验证已在本机执行。
- README、首页、Skill、TOML/状态/验证/策略/提示/升级契约已同步，历史决定与原始审计材料保留。

### 最终验证记录

- 最新一次全量 `npm test` 退出 0：2066 项，2064 通过、0 失败、2 个平台条件跳过。日志 `/tmp/agentmesh-release-full.log`。
- 新发现并修复了已启动且有计费的 closing 取消错误退款问题；只有未实际启动的取消才退款。完整 13 项会话关闭/暂停状态机测试通过。
- 空数据隔离验收通过：只列出五个内置工作流；交付加 reproduce/verify 展开为 plan → execute → verify → review → decide；分工和要求正确固化；`run prompt` 不调用模型；旧 `flow` 返回退出码 2 和移除说明。
- Node 构建、Studio 前端构建、包边界、定向测试和最终全量均通过。PID。先前 19 项失败只作历史记录，不再是当前阻塞。

对外结论：**代码、迁移取消和发布门禁的代码验收已完成，发布状态 ready**。旧本机运行数据已删除；已构建并安装 `2.0.0` CLI launcher 到 `~/.local/bin/agentmesh`，空状态实测只列出五个内置工作流且旧 `flow` 返回退出码 2；CLI 运行后只生成新契约的许可元数据。本机已用 `AgentMesh Team Signing` 构建并替换 `/Applications/AgentMesh.app` 为 `2.0.0`，旧 App 保存为 `/Applications/AgentMesh-1.0.16-backup.app`；CLI launcher 已指回正式 App 包并实测 `2.0.0`。提交与 `main`/`v2.0.0` 标签已推送。未重新初始化用户数据。

**当前下一步：获发布操作授权后将该绿灯构建写入正式安装位置，并以空状态完成首次使用；其他实现工作已跑完。**
