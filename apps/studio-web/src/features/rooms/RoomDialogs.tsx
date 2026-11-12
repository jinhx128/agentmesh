import { Alert, Badge, Button, Checkbox, Group, Modal, MultiSelect, NumberInput, Paper, Select, Stack, Text, Textarea, TextInput } from "@mantine/core";
import type { RoomState } from "@agentmesh/core";
import { useEffect, useState } from "react";
import type { StudioAgentSummary } from "../../api/agents.js";
import type { RoomOverviewPayload, RoomTurnEvidence } from "../../api/rooms.js";
import { CapabilityPanel } from "./CapabilityPanel.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { roomStatusLabel } from "./model.js";

type Props = { mode: string; data: RoomOverviewPayload; controller: RoomWorkspaceController; agents: StudioAgentSummary[]; onClose: () => void };
const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean);
export function RoomActionDialog(props: Props) {
  const { mode, onClose } = props;
  const title = mode === "delete-room" ? "删除团队（可恢复）" : mode === "restore-room" ? "恢复团队" : mode === "cancel-goal" ? "取消当前目标" : mode === "goal" ? "创建协作目标" : mode === "budget" ? "扩充目标预算" : mode === "settings" ? "团队设置" : mode.startsWith("member:") ? "成员职责与管理" : mode === "add-member" ? "邀请成员" : mode.startsWith("reconcile:") ? "核对中断回合" : mode === "add-task" ? "新增任务" : "调整任务";
  return <Modal opened onClose={onClose} title={title} size="var(--studio-dialog-form)"><Stack gap="md">
    {props.controller.error && <Alert color="red">{props.controller.error}</Alert>}
    {mode === "delete-room" || mode === "restore-room" ? <TeamLifecycleForm {...props} /> : mode === "cancel-goal" ? <CancelGoalForm {...props} /> : mode === "goal" ? <GoalForm {...props} /> : mode === "budget" ? <BudgetForm {...props} /> : mode === "settings" ? <SettingsForm {...props} /> : mode.startsWith("reconcile:") ? <ReconcileForm {...props} /> : mode.startsWith("member:") || mode === "add-member" ? <MemberForm {...props} /> : <TaskForm {...props} />}
  </Stack></Modal>;
}
function CancelGoalForm({ data, controller: c, onClose }: Props) {
  const [goal] = useState(() => data.goals.find(g => g.id === data.room.currentGoalId));
  return <Stack><Text>取消“{goal?.title}”会停止活动回合、取消未完成任务并释放目标授权。已保存的会话、成果和核对记录继续保留，后续排队目标将接续。</Text><Button color="orange" disabled={!goal || c.busy} onClick={() => goal && void c.send({ type: "goal.cancel", goalId: goal.id }, goal.id).then(ok => { if (ok) onClose(); })}>取消此目标</Button></Stack>;
}
function GoalForm({ data, controller: c, onClose }: Props) {
  type Delivery = RoomState["goals"][number]["deliveries"][number];
  const draft = (): Delivery => ({ id: crypto.randomUUID(), title: "", kind: "proposal", required: true, reviewRequired: true, state: "draft", acceptedVersionId: null });
  const [title, setTitle] = useState(""), [request, setRequest] = useState(""), [criteria, setCriteria] = useState("明确结论、依据和局限");
  const [deliveries, setDeliveries] = useState<Delivery[]>(() => [draft()]);
  const edit = (id: string, patch: Partial<Delivery>) => setDeliveries(rows => rows.map(row => row.id === id ? { ...row, ...patch } : row));
  return <Stack gap="sm"><Text size="sm">{data.room.currentGoalId ? "当前目标完成或取消后，新目标会自动接续。" : "给出目标和验收要求，主持将按成员职责组织协作。"}</Text>
    <TextInput label="目标标题" required value={title} onChange={e => setTitle(e.currentTarget.value)} /><Textarea label="目标说明" required minRows={4} value={request} onChange={e => setRequest(e.currentTarget.value)} />
    <Textarea label="验收要求（每行一条）" required value={criteria} onChange={e => setCriteria(e.currentTarget.value)} />
    <Text size="sm" fw={600}>交付清单</Text>
    {deliveries.map((delivery, index) => <Paper withBorder p="sm" key={delivery.id}><Stack gap="xs">
      <TextInput label={`交付项名称 ${index + 1}`} placeholder={index === 0 ? "默认使用目标标题" : "例如：实施文档"} required={index > 0} value={delivery.title} onChange={e => edit(delivery.id, { title: e.currentTarget.value })} />
      <Select label={index === 0 ? "交付类型" : `交付类型 ${index + 1}`} value={delivery.kind} allowDeselect={false} onChange={value => edit(delivery.id, { kind: (value ?? "proposal") as Delivery["kind"], ...(value === "software" ? { reviewRequired: true } : {}) })} data={[{ value: "proposal", label: "方案 / 决策建议" }, { value: "research", label: "研究 / 分析" }, { value: "document", label: "文档" }, { value: "custom", label: "自定义成果" }, { value: "software", label: data.softwareEnabled ? "软件交付（检查与独立复核）" : "软件执行（尚未开放）", disabled: !data.softwareEnabled }]} />
      <Checkbox label={`必需交付 ${index + 1}`} checked={delivery.required} onChange={e => edit(delivery.id, { required: e.currentTarget.checked })} /><Checkbox label={`需要独立复核 ${index + 1}`} checked={delivery.kind === "software" || delivery.reviewRequired} disabled={delivery.kind === "software"} onChange={e => edit(delivery.id, { reviewRequired: e.currentTarget.checked })} />
      {delivery.kind === "software" && <Text size="xs">软件交付必须经过主机检查、完整文件报告和独立复核，不能关闭复核要求。</Text>}
      {deliveries.length > 1 && <Button variant="subtle" color="red" size="compact-xs" onClick={() => setDeliveries(rows => rows.filter(row => row.id !== delivery.id))}>移除交付项 {index + 1}</Button>}
    </Stack></Paper>)}
    <Button variant="light" onClick={() => setDeliveries(rows => [...rows, draft()])}>添加交付项</Button>
    <Button loading={c.busy} disabled={!title.trim() || !request.trim() || !lines(criteria).length || deliveries.some((d, i) => i > 0 && !d.title.trim() || d.kind === "software" && !data.softwareEnabled) || data.room.state === "archived"} onClick={() => void c.send({ type: "goal.create", title: title.trim(), request, criteria: lines(criteria), deliveries: deliveries.map(d => ({ ...d, title: d.title.trim() || title.trim(), reviewRequired: d.kind === "software" || d.reviewRequired })) }, null).then(ok => { if (ok) onClose(); })}>创建目标</Button>
    <Text size="xs" c="dimmed">创建前可编辑交付清单，创建后在成果区逐项采纳。运行中暂不支持修改清单；资料和共同约束可在上下文补充。代码示例按未执行文本展示。</Text>
  </Stack>;
}
function BudgetForm({ data, controller: c, onClose }: Props) {
  const [goal] = useState(() => data.goals.find(g => g.id === data.room.currentGoalId)!);
  const [calls, setCalls] = useState(goal.budget.maxCalls), [minutes, setMinutes] = useState(goal.budget.activeDurationMs / 60000), [concurrency, setConcurrency] = useState(goal.budget.maxConcurrency), [context, setContext] = useState((goal.budget.maxContextBytes ?? 131072) / 1024);
  return <Stack gap="sm"><Text size="sm">只扩充当前目标的预算，已经使用的调用仍计入。暂停和等待用户的时间不计入活动时长。</Text>
    <NumberInput label="最大调用数" value={calls} min={goal.budget.maxCalls} onChange={v => setCalls(Number(v))} allowDecimal={false} /><NumberInput label="活动时长（分钟）" value={minutes} min={goal.budget.activeDurationMs / 60000} onChange={v => setMinutes(Number(v))} /><NumberInput label="最大并发成员" value={concurrency} min={goal.budget.maxConcurrency} max={32} onChange={v => setConcurrency(Number(v))} allowDecimal={false} /><NumberInput label="每回合上下文（KiB）" min={(goal.budget.maxContextBytes ?? 131072) / 1024} max={8192} value={context} onChange={v => setContext(Number(v))} />
    <Button loading={c.busy} onClick={() => void c.send({ type: "budget.update", goalId: goal.id, expectedRevision: goal.revision, maxCalls: calls, activeDurationMs: Math.round(minutes * 60000), maxConcurrency: concurrency, maxContextBytes: Math.round(context * 1024) }, goal.id).then(ok => { if (ok) onClose(); })}>授权扩充预算</Button>
  </Stack>;
}
function MemberForm({ mode, data, controller: c, agents, onClose }: Props) {
  const [member] = useState(() => data.members.find(m => m.id === mode.slice(7))), [agentId, setAgentId] = useState<string | null>(member?.agentId ?? agents.find(a => !a.disabled && a.adapter === "claude-code-cli")?.id ?? null);
  const [name, setName] = useState(member?.name ?? ""), [responsibility, setResponsibility] = useState(member?.responsibility ?? ""), [replacement, setReplacement] = useState<string | null>(null);
  const save = () => c.send(member ? { type: "member.edit", memberId: member.id, expectedRevision: member.revision, name, responsibility } : { type: "member.add", agentId: agentId!, name, responsibility }, null);
  return <Stack gap="sm">{member ? <><Badge>{member.role === "coordinator" ? "主持" : "专员"}</Badge><Text size="xs" c="dimmed">独立实例 {member.id} · 注册 Agent {member.agentId}</Text></> : <Select label="注册 Agent" searchable data={agents.filter(a => !a.disabled).map(a => ({ value: a.id, label: `${a.label} · ${a.model ?? a.adapter}` }))} value={agentId} onChange={setAgentId} />}
    <TextInput label="成员昵称" value={name} onChange={e => setName(e.currentTarget.value)} /><Textarea label="职责" minRows={3} value={responsibility} onChange={e => setResponsibility(e.currentTarget.value)} />
    {member && <CapabilityPanel controller={c} memberId={member.id} storageKey={`${data.workspace.id}:${member.agentId}`} supported={agents.some(a => a.id === member.agentId && a.adapter === "claude-code-cli" && !a.disabled)} />}
    <Button loading={c.busy} disabled={!agentId || !name.trim() || !responsibility.trim() || member?.enabled === false} onClick={() => void save().then(ok => { if (ok) onClose(); })}>{member ? "保存职责（下回合生效）" : "加入团队"}</Button>
    {member?.enabled && <><Text size="sm" fw={600}>主持与任务交接</Text>{member.role !== "coordinator" && <Button variant="light" disabled={c.busy} onClick={() => void c.send({ type: "coordinator.handoff", memberId: member.id }, null).then(ok => { if (ok) onClose(); })}>交接主持给此成员</Button>}
      <Select label="停用后的任务接手人" clearable placeholder="无待办时可不选择" data={data.members.filter(m => m.enabled && m.id !== member.id).map(m => ({ value: m.id, label: m.name }))} value={replacement} onChange={setReplacement} />
      <Text size="xs" c="dimmed">运行中的回合先停止；未知结果需核对。仍有任务而未选接手人时，会保留待安置状态。停用主持后目标会暂停。团队至少保留 2 名启用成员。</Text><Button color="orange" variant="light" disabled={c.busy || data.members.filter(m => m.enabled).length <= 2} onClick={() => void c.send({ type: "member.disable", memberId: member.id, ...(replacement ? { reassignTo: replacement } : {}) }, null).then(ok => { if (ok) onClose(); })}>停用并安置任务</Button></>}
  </Stack>;
}
function TaskForm({ mode, data, controller: c, onClose }: Props) {
  const [task] = useState(() => data.tasks.find(t => t.id === mode.slice(5))), [title, setTitle] = useState(task?.title ?? ""), [criteria, setCriteria] = useState(task?.criteria.join("\n") ?? "结论清楚，依据可追溯");
  const [ownerId, setOwnerId] = useState<string | null>(task?.ownerId ?? null), [reviewerId, setReviewerId] = useState<string | null>(task?.reviewerId ?? null);
  const [priority, setPriority] = useState(task?.priority ?? 0), [dependsOn, setDependsOn] = useState<string[]>(task?.dependsOn ?? []);
  const members = data.members.filter(m => m.enabled).map(m => ({ value: m.id, label: m.name }));
  return <Stack gap="sm"><TextInput label="任务标题" value={title} onChange={e => setTitle(e.currentTarget.value)} /><Textarea label="验收要求（每行一条）" value={criteria} onChange={e => setCriteria(e.currentTarget.value)} />
    {task && <NumberInput label="优先级（数字越大越优先）" value={priority} onChange={value => setPriority(Number(value))} allowDecimal={false} />}
    <Button loading={c.busy} disabled={!title.trim() || !lines(criteria).length || task?.state === "running"} onClick={() => void c.send(task ? { type: "task.edit", taskId: task.id, expectedRevision: task.revision, title, criteria: lines(criteria), priority } : { type: "task.propose", title, criteria: lines(criteria), dependsOn, ...(ownerId ? { ownerId } : {}) }, task?.goalId ?? data.room.currentGoalId).then(ok => { if (ok) onClose(); })}>{task ? "保存任务要求" : "创建任务"}</Button>
    <MultiSelect label="依赖任务" value={dependsOn} onChange={setDependsOn} data={data.tasks.filter(t => t.goalId === (task?.goalId ?? data.room.currentGoalId) && t.id !== task?.id).map(t => ({ value: t.id, label: t.title }))} />
    {task && <Button variant="light" disabled={c.busy || task.state === "running"} onClick={() => void c.send({ type: "task.dependencies.update", taskId: task.id, expectedRevision: task.revision, dependsOn }, task.goalId).then(ok => { if (ok) onClose(); })}>保存依赖关系</Button>}
    {task?.state === "running" && <Text size="xs" c="orange">先暂停任务并等待退出，再修改验收要求。</Text>}
    <Select label="负责人" clearable data={members} value={ownerId} onChange={setOwnerId} />{task && <><Select label="独立复核者" clearable data={members.filter(m => m.value !== ownerId)} value={reviewerId} onChange={setReviewerId} /><Text size="xs" c="dimmed">改派运行中的任务会先停止原回合，确认后再交给新的负责人。</Text><Button variant="light" disabled={!ownerId || ownerId === reviewerId || c.busy} onClick={() => void c.send({ type: "task.assign", taskId: task.id, expectedRevision: task.revision, ownerId: ownerId!, ...(reviewerId ? { reviewerId } : {}) }, task.goalId).then(ok => { if (ok) onClose(); })}>提交改派</Button></>}
  </Stack>;
}
function SettingsForm({ data, controller: c, onClose }: Props) {
  const [output, setOutput] = useState(data.room.outputPath), [expectedOutput] = useState(data.room.outputPath);
  const [confirmLifecycle, setConfirmLifecycle] = useState(false);
  return <Stack gap="sm"><Text size="sm">工作区：{data.workspace.path}</Text><TextInput label="成果输出目录" value={output} onChange={e => setOutput(e.currentTarget.value)} /><Text size="xs" c="dimmed">目录须已存在。全部回合停止并核对后才可修改；旧成果仍保留原版本。</Text>
    <Button disabled={c.busy || !output.trim() || data.room.state === "archived"} onClick={() => void c.send({ type: "room.output.configure", expectedOutputPath: expectedOutput, outputPath: output }, null).then(ok => { if (ok) onClose(); })}>保存输出目录</Button>
    <Text size="sm" fw={600}>团队与历史</Text>{confirmLifecycle ? <TeamLifecycleForm data={data} controller={c} onClose={onClose} mode={data.room.state === "archived" ? "restore-room" : "delete-room"} /> : <Button color="orange" variant="light" disabled={c.busy} onClick={() => setConfirmLifecycle(true)}>{data.room.state === "archived" ? "恢复团队" : "删除团队（可恢复）"}</Button>}
  </Stack>;
}
export function TeamLifecycleForm({ data, controller: c, mode, onClose }: Pick<Props, "data" | "controller" | "mode" | "onClose">) {
  const restore = mode === "restore-room";
  const pendingDelete = data.controlRequests.some(request => request.operation.type === "room.archive" && !["applied", "cancelled"].includes(request.state));
  const commandType = restore ? "room.restore" : "room.archive";
  const retry = c.pending?.command.type === commandType;
  return <Stack gap="sm"><Text fw={600}>{data.room.title}</Text><Text>{restore ? "恢复团队到正常列表，保留原有历史和成果；已取消的目标不会自动重新执行。" : "停止活动回合、取消未完成目标，移出列表；历史和成果文件保留，可从已删除团队恢复。"}</Text>
    {pendingDelete && <Alert color="orange">删除请求已提交，正在等待活动执行退出或人工核对；完成前仍显示在正常列表。</Alert>}
    <Group justify="flex-end"><Button variant="default" onClick={onClose}>取消</Button><Button color={restore ? "blue" : "red"} loading={c.busy} disabled={c.busy || !retry && (restore ? data.room.state !== "archived" : data.room.state === "archived" || pendingDelete)} onClick={() => void (retry ? c.retry() : c.send({ type: commandType }, null)).then(ok => { if (ok) onClose(); })}>{retry ? "重试确认原操作" : restore ? "确认恢复团队" : "确认删除团队（可恢复）"}</Button></Group>
  </Stack>;
}
function ReconcileForm({ mode, data, controller: c, onClose }: Props) {
  const turn = data.turns.find(t => t.id === mode.slice(10)), [evidence, setEvidence] = useState("");
  const [details, setDetails] = useState<RoomTurnEvidence | null>(null), [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => { let active = true; if (turn) void c.api.turnEvidence(turn.id).then(next => { if (active) setDetails(next); }).catch(error => { if (active) setLoadError(String(error)); }); return () => { active = false; }; }, [c.api, turn?.id]);
  if (!turn) return <Text>回合已不存在，请刷新。</Text>;
  return <Stack gap="sm"><Badge color="orange">{roomStatusLabel(turn.state)}</Badge><Text size="sm">{turn.interruptionReason ?? "旧回合结果未知，需要核对后继续。"}</Text><Text size="xs">成员：{data.members.find(m => m.id === turn.memberId)?.name} · 回合 {turn.id}</Text>
    {loadError && <Alert color="red">{loadError}</Alert>}
    {details && <>{!details.protocolComplete && <Alert color="orange">最终协议尚未完整归档。以下是已落盘的动作回执，不能据此推断旧回合没有其他输出；请结合实际成果和副作用核对。</Alert>}<Text size="sm">退出证据：{details.result ? `退出码 ${details.result.exitCode ?? "未知"}；进程结束${details.result.closeConfirmed ? "已确认" : "未确认"}；子进程${details.result.processGroupGone ? "已退出" : "未确认"}` : "尚无已保存的退出结果"}</Text><Text size="sm">已记录动作回执 {details.actions.length} 条</Text>{details.actions.map(action => <Text size="xs" key={action.actionId}>{action.actionId} · {action.receipt.status} · {action.receipt.reason}</Text>)}<Text size="xs" className="room-prewrap" mah={240} style={{ overflow: "auto" }}>{details.output ?? "没有可展示的最终输出"}</Text></>}
    <Text size="sm">继续会创建新的回合并重新计入预算；旧回合、已提交动作和核对记录会保留。</Text><Textarea label="核对依据（必填）" minRows={4} placeholder="记录检查过的动作、输出和副作用，以及继续或放弃的依据" value={evidence} onChange={e => setEvidence(e.currentTarget.value)} /><Group grow>{(["continue", "abandon"] as const).map(resolution => <Button key={resolution} variant={resolution === "continue" ? "filled" : "light"} color={resolution === "continue" ? "blue" : "orange"} disabled={!details || !evidence.trim() || c.busy} onClick={() => void c.send({ type: "turn.reconcile", turnId: turn.id, resolution, evidence }, turn.goalId).then(ok => { if (ok) onClose(); })}>{resolution === "continue" ? "已核对，继续" : "已核对，放弃旧回合"}</Button>)}</Group></Stack>;
}
