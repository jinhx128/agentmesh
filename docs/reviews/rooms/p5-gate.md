# P5 Studio 阶段校准

日期：2026-11-02。此门禁用于进入 P6 回归，不代表首版或完整产品发布。

## 需求与证据

- U1/U2：无 Git 资料研究，三个独立 Opus 成员，一次目标输入后自主分工、互问、初稿、退回、修订、复核、主持汇总。10 次调用、零次用户催促，Studio 采纳后完成。合成资料与真实调用分别标明。
- U3：同一群承接第二目标，成员保留；第二目标 19 次调用后完成，前目标、旧资料版本、失败/中断回合和成果历史仍可查看。
- U4/U8：P5.1/2 的浏览器证据覆盖建群、职责、目标、定向消息、队列、预算、任务/目标暂停、主持交接、成员停用、归档恢复、资料修订和提升、决策/精确授权。P5.3 实际运行中插话、暂停、重启与核对恢复，全程从 Studio 操作。
- U5：固定目标/关注栏、成员职责和任务、已确认动作/等待对象。P5.1 覆盖桌面宽度及 390px 布局，不用聊天字数模拟进度。
- U6：会话、任务、关键时间线、成果和详情互相定位；失败动作保留拒绝回执，不冒充已提交成果。
- U7：资料版本、真实来源读取时间/hash、冻结实际输入、下一回合预览、遗漏原因与来源链；旧输入不随资料修订改变。P5.3 短引用映射与实际输入同一快照冻结，解码不绕过原校验。
- U9：根 plan.md、P5.1/2/3 独立审查记录、真实演示记录、截图和本地调用证据共同支撑交接。

详细证据见 `p5.1.md`、`p5.2.md`、`p5.3.md`、`p5-general-studio.md`。最终事实导出 `.agentmesh/p5.3-final-real.json`；两个目标均 completed，无运行中回合，两条中断均显式核对后继续。

## 验证与限制

- P5.3 代码基线全量 1041/1041 通过，`.agentmesh/p5.3-full-verified.log`；该日志早于本次 P5.Z 修复。P5.Z 修复后重跑四组 21/21，完整构建、前端 workspace 类型检查与边界检查均通过；全量回归在 P6.1 重新运行。
- 本轮 P5 UI/context/artifacts/general/references 组合 32/32 通过，`.agentmesh/p5-final-check.log`。最终事实检查脚本通过；前端 workspace 阶段构建记录 `.agentmesh/p5-gate-frontend.log`。
- 首次三轮真实尝试失败均保留，不计成功演示；第四轮自主目标完整通过。恢复场景中一次 consult 越权提交被拒绝，正常 execute 随后提交修订，不扩大权限、不自动重放。
- 只验证配置中的 Opus provider，不由该结果推定其他 provider 可用。当前只开放禁用工具的文本协作；软件目录执行、Room CLI/SDK、workflow 自动衔接属于 P7。
- P6.1 尚需大规模固定样例、Desktop 与跨端/故障回归；本阶段没有把浏览器证据冒称 Desktop 实测。README、根 index.html、Studio 手册和产品变更说明在 P6.2 统一更新。
- 旧程序对新可选索引/快照字段的严格读取可能拒绝；回退前保存工作区，不让不识别格式的旧程序改写数据。

## 审查与结论

P5.3 代码与最终真实证据已由 `/root/room_contract_review` 独立只读复核 LGTM。阶段复核提出 0 Must、2 Should：多交付项入口缺失、切页筛选丢失。两项均接受，修复如下：

- 创建目标支持添加/删除交付项，逐项填写名称、类型、必需和独立复核要求；创建后在成果区逐项采纳。运行中暂不支持修改交付清单，表单已明确说明。
- 会话成员/任务与时间线类别/参与者按 workspace、room、goal、view 分别持久化；损坏或不可用的本地存储回退为空筛选。新增持久化、隔离和异常测试，先红日志 `.agentmesh/p5-gate-red.log`；构建及 P5 阶段四组测试 21/21，日志 `.agentmesh/p5-gate-build.log`、`.agentmesh/p5-gate-tests.log`。

浏览器固定样例验证（本次不调用模型，不与 P5.3 的真实提供方证据混淆）：

1. 在 Studio 创建“方案与实施文档联合交付”，新增两项，添加第三项为空时不可提交，删除后可创建。持久状态确认 proposal/document、必需标志与复核标志均按表单保存。
2. 通过同一 RoomService 的用户命令提交两份固定 Markdown，分别验收两个任务。本样例创建时明确关闭独立复核，不伪造模型审查。
3. Studio 采纳第一份后，第二份仍待交付，目标完成按钮禁用；采纳第二份后才可确认完成。完成后历史目标保留两份指定版本、正文及用户验收记录。
4. 设置会话“主持＋选型建议”、时间线“成果＋你”，切页再返回均保留；换到另一群筛选为空，返回原群恢复；刷新后重新打开协作群，原目标和筛选仍恢复。空闲目标与已完成目标筛选各自独立。

固定工作区位置、初始与最终状态：`.agentmesh/p5-gate-ui-location.json`、`.agentmesh/p5-gate-mixed-evidence.json`、`.agentmesh/p5-gate-mixed-final.json`；页面截图：`screenshots/p5-gate-mixed-create.png`、`p5-gate-first-accepted.png`、`p5-gate-mixed-complete.png`、`p5-gate-filters-restored.png`。P5.3 代码提交为 `bd212ec`。修复后最终测试日志 `.agentmesh/p5-gate-tests-final.log`；前端 workspace 构建 `.agentmesh/p5-gate-frontend-final.log`。

AgentMesh `workflow-20261102175454` 使用 independent 模式；current 只转录独立 reviewer 的结论，既有 Opus CLI 超时不计审查成功。本次修复已独立复核 LGTM，2 Should 全部关闭；审查者核对代码、测试日志、四张截图与原始持久状态，未自行运行测试。

阶段判断 `ready`，可进入 P6.1；产品保持 `not_ready`。本次修复和证据随 P5.Z 提交，唯一下一步 P6.1。
