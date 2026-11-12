import { Accordion, Alert, Badge, Button, Group, Loader, Modal, Paper, Select, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { RoomCheckRegistration, RoomExecution, RoomExecutionCapability, RoomExecutionEvidence, RoomOverviewPayload, RoomTaskExecutionConfigInput } from "../../api/rooms.js";
import { StudioApiError } from "../../api/client.js";
import type { RoomWorkspaceController } from "./hooks.js";
import { roomBrowserStorage } from "./storage.js";

type Task = RoomOverviewPayload["tasks"][number];
type ExecutionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const unresolved = (e: RoomExecution) => ["reserved", "running", "awaiting_current", "interrupted"].includes(e.state);
const labels: Record<RoomExecution["state"], string> = { reserved: "已预留", running: "运行中", awaiting_current: "等待宿主处理", succeeded: "执行成功", failed: "执行失败", cancelled: "已结束", interrupted: "中断待核对" };

export function roomTaskExecutionsUnsettled(data: RoomOverviewPayload, task: Task): boolean {
  return (data.executions ?? []).some(e => (e.taskId === task.id || e.memberId === task.ownerId) && unresolved(e));
}
export function roomExecutionTargets(data: RoomOverviewPayload, task: Task, now = Date.now(), capability: "workspace.write" | "check.execute" | "workflow.dispatch" = "workspace.write"): string[] {
  return [...new Set(data.grants.filter(g => g.goalId === task.goalId && g.capability === capability
    && (g.memberId === null || g.memberId === task.ownerId) && g.state === "active" && g.used < g.maxUses
    && (capability !== "workflow.dispatch" || g.memberId === task.ownerId && g.maxUses === 1 && g.used === 0)
    && (g.expiresAt === null || Date.parse(g.expiresAt) > now)).map(g => g.object))];
}
export function roomCheckGrant(task: Task, registeredCheckId: string, now = Date.now()) {
  return { ...roomExecutionGrant(task, registeredCheckId, now), capability: "check.execute" as const };
}
export function roomWorkflowGrant(task: Task, execution: RoomExecution, now = Date.now()) {
  if (!["workflow", "run"].includes(execution.kind) || !execution.referenceId) throw new Error("需要已关联的 Workflow/Run 引用。");
  return { ...roomExecutionGrant(task, execution.referenceId, now), capability: "workflow.dispatch" as const };
}
function workflowControlPending(data: RoomOverviewPayload, task: Task, memberId: string): boolean {
  return data.controlRequests.some(request => {
    if (["applied", "cancelled"].includes(request.state)) return false;
    const operation = request.operation;
    switch (operation.type) {
      case "room.archive": case "coordinator.handoff": return true;
      case "goal.pause": case "goal.cancel": return operation.goalId === task.goalId;
      case "task.pause": case "task.assign": return operation.taskId === task.id;
      case "member.disable": return operation.memberId === data.room.coordinatorId || operation.memberId === memberId || operation.memberId === task.ownerId || operation.memberId === task.reviewerId;
      default: return false;
    }
  });
}
export function roomCanDispatchWorkflow(data: RoomOverviewPayload, task: Task, execution: RoomExecution): boolean {
  return data.softwareEnabled === true && ["workflow", "run"].includes(execution.kind) && !!execution.referenceId
    && ["running", "awaiting_current"].includes(execution.state) && !data.executionDispatches?.includes(execution.id)
    && (!execution.dispatchId || execution.state === "awaiting_current")
    && (!task.suspended || !!execution.dispatchId)
    && data.room.state === "open" && data.room.currentGoalId === task.goalId && execution.goalId === task.goalId && execution.taskId === task.id
    && execution.memberId === task.ownerId && data.members.some(member => member.id === task.ownerId && member.enabled)
    && data.goals.some(goal => goal.id === task.goalId && goal.state === "active") && !["done", "cancelled", "failed", "running"].includes(task.state)
    && !workflowControlPending(data, task, execution.memberId)
    && !data.turns.some(turn => (turn.taskId === task.id || turn.memberId === task.ownerId) && (["queued", "starting", "running", "stopping"].includes(turn.state) || turn.state === "interrupted" && !turn.reconciliation))
    && !(data.executions ?? []).some(other => other.id !== execution.id && (other.taskId === task.id || other.memberId === task.ownerId || other.referenceId === execution.referenceId) && unresolved(other));
}
export function parseRoomCheckRegistration(id: string, command: string, argsJson: string): RoomCheckRegistration {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,159}$/.test(id.trim())) throw new Error("检查标识仅支持字母、数字、点、下划线和连字符。");
  if (!/^(\/|[A-Za-z]:[\\/])/.test(command.trim()) || command.includes("\0")) throw new Error("请填写检查命令的绝对路径。");
  let args: unknown;
  try { args = JSON.parse(argsJson); } catch { throw new Error("参数必须是 JSON 字符串数组，例如 [\"--check\",\"file.js\"]。"); }
  if (!Array.isArray(args) || args.length > 4096 || args.some(value => typeof value !== "string" || value.includes("\0"))) throw new Error("参数必须是 JSON 字符串数组。");
  return { id: id.trim(), command: command.trim(), args, timeoutMs: 60000 };
}
export function roomMatchingChecks(original: RoomExecution, executions: RoomExecution[]): RoomExecution[] {
  if (original.kind !== "restricted" || original.state !== "succeeded" || !original.afterCheckpointId) return [];
  return executions.filter(check => check.kind === "check" && check.state === "succeeded" && check.taskId === original.taskId && check.memberId === original.memberId
    && check.targetPath === original.targetPath && check.beforeCheckpointId === original.afterCheckpointId && !!check.afterCheckpointId && !!check.resultRef);
}
export function roomExecutionGrant(task: Task, target: string, now = Date.now()) {
  if (!task.ownerId || !target.trim()) throw new Error("请选择任务负责人并填写精确目录。");
  return { type: "grant.create" as const, goalId: task.goalId, capability: "workspace.write" as const, object: target.trim(), memberId: task.ownerId, maxUses: 1, expiresAt: new Date(now + 600000).toISOString() };
}

/** Persist only the request identity and digest, never the prompt or settings.
 * An ambiguous result blocks changed input until the original request is retried. */
export async function submitRoomExecution<T>(storage: ExecutionStorage, scope: string, action: string, input: object, submit: (key: string) => Promise<T>): Promise<T> {
  const storageKey = `agentmesh:room:${scope}:execution-pending:${action}`;
  const bytes = new TextEncoder().encode(JSON.stringify({ action, input }));
  const signature = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  const raw = storage.getItem(storageKey);
  const prior = raw ? JSON.parse(raw) as { signature: string; key: string } : null;
  if (prior && (prior.signature !== signature || typeof prior.key !== "string")) throw new Error("上次执行操作结果未确认，请保持原输入重试该操作，再提交其他执行操作。");
  const key = prior?.key ?? crypto.randomUUID();
  storage.setItem(storageKey, JSON.stringify({ signature, key }));
  try {
    const result = await submit(key);
    storage.removeItem(storageKey);
    return result;
  } catch (error) {
    if (error instanceof StudioApiError && error.kind === "http" && error.status && error.status < 500) storage.removeItem(storageKey);
    throw error;
  }
}
export async function submitRoomExecutionConfig<T>(storage: ExecutionStorage, scope: string, config: Omit<RoomTaskExecutionConfigInput, "idempotencyKey" | "expectedRevision">, revision: number, submit: (input: RoomTaskExecutionConfigInput) => Promise<T>): Promise<T> {
  const pendingKey = `agentmesh:room:${scope}:execution-pending:config`, revisionKey = `${pendingKey}:revision`;
  const savedRevision = storage.getItem(revisionKey);
  const expectedRevision = storage.getItem(pendingKey) && savedRevision !== null ? Number(savedRevision) : revision;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("原配置请求版本无效，请核对保存状态。");
  storage.setItem(revisionKey, String(expectedRevision));
  try { return await submitRoomExecution(storage, scope, "config", { ...config, expectedRevision }, key => submit({ ...config, expectedRevision, idempotencyKey: key })); }
  finally { if (!storage.getItem(pendingKey)) storage.removeItem(revisionKey); }
}

export function ExecutionPanel({ data, controller: c, task }: { data: RoomOverviewPayload; controller: RoomWorkspaceController; task: Task }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const [kind, setKind] = useState<"workflow" | "run" | "call">("run"), [referenceId, setReferenceId] = useState("");
  const [target, setTarget] = useState<string | null>(task.nativeExecution?.target ?? null), [settingsPath, setSettingsPath] = useState(task.nativeExecution?.settingsPath ?? ""), [prompt, setPrompt] = useState("");
  const [configuredCheckId, setConfiguredCheckId] = useState(task.nativeExecution?.registeredCheckId ?? "");
  const [evidence, setEvidence] = useState<Record<string, string>>({});
  const scope = `${data.workspace.id}:${data.roomId}:${task.id}`;
  const capabilityKey = `agentmesh:room:${scope}:execution-capability`;
  const [capabilityId, setCapabilityId] = useState<string | null>(() => {
    try { return typeof window !== "undefined" ? roomBrowserStorage.getItem(capabilityKey) : null; } catch { return null; }
  });
  const [capability, setCapability] = useState<RoomExecutionCapability | null>(null), [capabilityError, setCapabilityError] = useState<string | null>(null);
  useEffect(() => {
    if (!capabilityId) return;
    let active = true, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await c.api.executionCapability(capabilityId);
        if (!active) return;
        setCapability(next); setCapabilityError(null);
        if (next.status === "running") timer = setTimeout(() => void poll(), 1000);
      } catch (failure) { if (active) {
        if (failure instanceof StudioApiError && failure.status === 404) { setCapabilityError("原工具验证记录已不可用，请重新验证。"); setCapabilityId(null); setCapability(null); try { roomBrowserStorage.removeItem(capabilityKey); } catch { /* The in-memory state still allows a new probe. */ } }
        else { setCapabilityError("验证状态读取失败，正在重新连接。"); timer = setTimeout(() => void poll(), 1000); }
      } }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [c.api, capabilityId, capabilityKey]);
  const [pendingStart, setPendingStart] = useState(() => {
    try { return typeof window !== "undefined" && !!roomBrowserStorage.getItem(`agentmesh:room:${scope}:execution-pending:start`); } catch { return false; }
  });
  const executions = (data.executions ?? []).filter(e => e.taskId === task.id);
  const editable = data.room.state === "open" && data.room.currentGoalId === task.goalId && !["completed", "cancelled", "failed"].includes(data.goals.find(g => g.id === task.goalId)?.state ?? "failed");
  const targets = roomExecutionTargets(data, task);
  const pendingTurn = data.turns.some(t => (t.taskId === task.id || t.memberId === task.ownerId) && (["queued", "starting", "running", "stopping"].includes(t.state) || t.state === "interrupted" && !t.reconciliation));
  const canStart = editable && data.goals.find(g => g.id === task.goalId)?.state === "active" && data.members.some(m => m.id === task.ownerId && m.enabled) && !task.suspended
    && !["done", "cancelled", "failed", "running"].includes(task.state) && !pendingTurn && !roomTaskExecutionsUnsettled(data, task);
  const disabled = busy || c.busy, verifying = !!capabilityId && (!capability || capability.status === "running");
  let pendingConfig = false;
  try { pendingConfig = typeof window !== "undefined" && !!roomBrowserStorage.getItem(`agentmesh:room:${scope}:execution-pending:config`); } catch { /* Submission reports storage failures. */ }
  const run = async (operation: () => Promise<unknown>, errorMessage?: string) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(null);
    try {
      await operation();
      try { await c.refresh(); } catch { setError("操作已提交，状态刷新失败；请刷新页面查看结果。"); }
    } catch (failure) { setError(errorMessage ?? (failure instanceof Error ? failure.message : "执行操作结果未确认，请保持原输入重试。")); }
    finally { locked.current = false; setBusy(false); try { setPendingStart(!!roomBrowserStorage.getItem(`agentmesh:room:${scope}:execution-pending:start`)); } catch { /* Submission already reports persistence failures. */ } }
  };
  const submit = (action: string, input: object, operation: (key: string) => Promise<unknown>) => run(() => submitRoomExecution(roomBrowserStorage, scope, action, input, operation));
  const probe = () => run(async () => {
    if (!task.ownerId) return;
    const input = { memberId: task.ownerId, settingsPath: settingsPath.trim() };
    const next = await submitRoomExecution(roomBrowserStorage, scope, "capability", input, key => c.api.probeExecutionCapability({ ...input, idempotencyKey: key }));
    roomBrowserStorage.setItem(capabilityKey, next.id); setCapability(next); setCapabilityId(next.id); setCapabilityError(null);
  }, "受限文件工具验证未确认，请保持原配置路径重试。");
  return <Paper withBorder p="sm"><Stack gap="xs"><Title order={5}>任务执行</Title>
    <Text size="xs">执行成功不等于任务已验收；检查执行结果和成果后，仍需明确验收任务。</Text>
    {task.nativeExecution && <Text size="xs" className="room-prewrap">成员执行配置：目录 {task.nativeExecution.target}；固定检查 {task.nativeExecution.registeredCheckId}。</Text>}
    {task.executionRequest && <Text size="xs">成员已请求目录执行：{task.executionRequest.id}。运行时会在回合退出后核对授权并执行，失败需人工核对。</Text>}
    {error && <Alert color="red">{error}</Alert>}
    {!executions.length && <Text size="sm" c="dimmed">尚未关联执行</Text>}
    {executions.map(execution => <Paper key={execution.id} withBorder p="xs"><Stack gap="xs">
      <Group><Badge color={execution.state === "interrupted" ? "orange" : execution.state === "succeeded" ? "green" : "gray"}>{labels[execution.state]}</Badge><Text size="sm">{execution.kind}</Text></Group>
      <Text size="xs" className="room-prewrap">执行 ID：{execution.id}；引用 ID：{execution.referenceId ?? "尚未启动"}</Text>
      {execution.targetPath && <Text size="xs" className="room-prewrap">目录：{execution.targetPath}</Text>}
      {(execution.beforeCheckpointId || execution.afterCheckpointId || execution.resultRef) && <Text size="xs">执行前检查点：{execution.beforeCheckpointId?.slice(0, 12) ?? "未捕获"} · 执行后检查点：{execution.afterCheckpointId?.slice(0, 12) ?? "未捕获"} · 结果 hash：{execution.resultRef?.slice(0, 12) ?? "未捕获"}</Text>}
      {execution.state === "awaiting_current" && <Alert color="orange">原执行等待宿主处理 current 阶段；请在原宿主完成 prompt / attach 后刷新状态，再明确授权后续调度。</Alert>}
      <Group><ExecutionEvidenceButton executionId={execution.id} controller={c} />{!["restricted", "check"].includes(execution.kind) && <Button size="xs" variant="light" disabled={disabled} onClick={() => void run(() => c.api.refreshExecution(execution.id))}>刷新执行状态</Button>}
        {["restricted", "check"].includes(execution.kind) && ["reserved", "running"].includes(execution.state) && <Button size="xs" color="orange" variant="light" disabled={disabled} onClick={() => void run(() => c.api.stopExecution(execution.id))}>停止执行并等待退出</Button>}</Group>
      {data.softwareEnabled && ["run", "workflow"].includes(execution.kind) && <WorkflowDispatchPanel data={data} task={task} execution={execution} controller={c} disabled={disabled} run={run} scope={scope} />}
      {(execution.state === "interrupted" || (["restricted", "check"].includes(execution.kind) || execution.dispatchId && !data.executionDispatches?.includes(execution.id)) && ["reserved", "running"].includes(execution.state)) && <><Alert color="orange">仅在原宿主无法停止或已退出时使用人工核对。先确认原进程已退出并检查执行结果；服务端会拒绝仍有活动写入进程的核对。核对后仍需恢复和验收任务。</Alert><Textarea label="执行核对说明" maxLength={8192} value={evidence[execution.id] ?? ""} disabled={disabled} onChange={event => setEvidence({ ...evidence, [execution.id]: event.currentTarget.value })} />
        <Button size="xs" color="orange" disabled={disabled || !evidence[execution.id]?.trim()} onClick={() => { const input = { evidence: evidence[execution.id].trim() }; void submit(`reconcile:${execution.id}`, input, key => c.api.reconcileExecution(execution.id, { ...input, idempotencyKey: key })); }}>记录核对并结束未知执行</Button></>}
    </Stack></Paper>)}
    {data.softwareEnabled && <SoftwareCheckPanel data={data} task={task} controller={c} disabled={disabled} run={run} scope={scope} editable={editable} />}
    {editable && task.ownerId && <><Group grow><Select label="现有执行类型" data={[{ value: "workflow", label: "Workflow" }, { value: "run", label: "Run" }, { value: "call", label: "Call" }]} value={kind} disabled={disabled} onChange={value => { if (value) setKind(value as typeof kind); }} /><TextInput label="现有引用 ID" value={referenceId} disabled={disabled} onChange={event => setReferenceId(event.currentTarget.value)} /></Group>
      <Button size="xs" variant="light" disabled={disabled || !referenceId.trim()} onClick={() => { const input = { taskId: task.id, kind, referenceId: referenceId.trim() }; void submit("link", input, key => c.api.linkExecution({ ...input, idempotencyKey: key })); }}>关联现有执行</Button></>}
    {(editable || pendingStart) && <Accordion><Accordion.Item value="start"><Accordion.Control>启动受限目录执行</Accordion.Control><Accordion.Panel><Stack gap="xs">
      <Text size="xs">仅支持独立的普通非 Git 目录及 Read/Edit 文件工具。{data.softwareEnabled ? "软件交付须经主机检查、文件报告和独立复核后明确采纳。" : "软件交付验收尚未开放。"}先验证工具，再手动授权本次目录写入；已有证书仍由服务端核验。结果不明时请保持原输入重试，系统不会自动重新启动。</Text>
      {pendingStart && <Alert color="orange">上次启动结果未确认。请填写原输入重试同一请求；不同输入会被拒绝。</Alert>}
      <TextInput label={pendingStart ? "原请求的精确目录" : "普通目录的绝对路径"} value={target ?? ""} disabled={disabled} onChange={event => setTarget(event.currentTarget.value)} />
      {targets.length > 0 && <Select label="也可选择已有授权目录" data={targets} value={targets.includes(target ?? "") ? target : null} disabled={disabled} onChange={setTarget} />}
      <TextInput label="执行配置文件路径" description="仅填写本机配置文件路径，无需粘贴配置内容。" value={settingsPath} disabled={disabled || verifying} onChange={event => setSettingsPath(event.currentTarget.value)} />
      {data.softwareEnabled && <><TextInput label="成员执行使用的注册检查标识" description="填写下方主机检查区中已注册的检查标识。" value={configuredCheckId} disabled={disabled} onChange={event => setConfiguredCheckId(event.currentTarget.value)} />
        <Text size="xs">保存后成员只能请求此目录和固定检查。保存不会授权或执行；仍须手动授予目录写入与检查执行权限。成员请求并退出回合后，运行时依次执行、检查、生成报告和独立复核，最后仍由用户验收。</Text>
        {pendingConfig && <Alert color="orange">上次配置保存结果未确认，请保持原输入重试。</Alert>}
        <Button size="xs" variant="light" disabled={disabled || !target?.trim() || !settingsPath.trim() || !configuredCheckId.trim() || !pendingConfig && (!editable || task.state === "running" || pendingTurn || roomTaskExecutionsUnsettled(data, task))} onClick={() => void run(async () => {
          await submitRoomExecutionConfig(roomBrowserStorage, scope, { target: target?.trim() ?? "", settingsPath: settingsPath.trim(), registeredCheckId: configuredCheckId.trim() }, task.revision, input => c.api.configureTaskExecution(task.id, input));
        }, "成员执行配置保存未确认或条件不满足，请保持原输入重试；保存不会自动授权或执行。")}>{pendingConfig ? "重试原配置保存请求" : "保存为成员执行配置"}</Button></>}
      <Group><Button size="xs" variant="light" disabled={disabled || verifying || !editable || !task.ownerId || !settingsPath.trim()} onClick={() => void probe()}>验证受限文件工具</Button>
        {verifying && capabilityId && <Button size="xs" color="orange" variant="light" disabled={disabled} onClick={() => void run(async () => { await c.api.cancelExecutionCapability(capabilityId); setCapability(await c.api.executionCapability(capabilityId)); }, "取消验证未确认，请重试取消并检查验证状态。")}>取消工具验证</Button>}</Group>
      {capability && <Text size="xs">{capability.status === "running" ? "工具验证进行中；关闭详情不会取消验证。" : capability.status === "succeeded" && capability.eligible ? "受限文件工具验证通过；启动时仍会核对配置及证书。" : capability.status === "cancelled" ? "工具验证已取消。" : "受限文件工具验证未通过，请检查配置后重新验证。"}</Text>}
      {capabilityError && <Alert color="orange">{capabilityError}</Alert>}
      <Text size="xs">授权仅用于当前目标、任务负责人及填写的精确目录，最多使用一次，10 分钟后过期，仅允许 Read/Edit；点击授权不会启动执行。</Text>
      <Button size="xs" variant="light" disabled={disabled || !editable || !task.ownerId || !target?.trim() || targets.includes(target.trim())} onClick={() => void run(async () => { const command = roomExecutionGrant(task, target ?? ""); const pending = c.pending?.command; if (pending?.type === "grant.create" && pending.goalId === command.goalId && pending.memberId === command.memberId && pending.capability === command.capability && pending.object === command.object && pending.maxUses === 1) await c.retry(); else await c.send(command, task.goalId); })}>授权本次目录写入</Button>
      <Textarea label="执行要求" value={prompt} disabled={disabled} maxLength={262144} onChange={event => setPrompt(event.currentTarget.value)} />
      <Text size="xs">最长执行时间：10 分钟。任务或负责人已有活动调用时不能启动。</Text>
      <Button disabled={disabled || !pendingStart && (!canStart || verifying || !target || !targets.includes(target.trim())) || !target?.trim() || !settingsPath.trim() || !prompt.trim()} onClick={() => { if (!target) return; const input = { taskId: task.id, target: target.trim(), settingsPath: settingsPath.trim(), prompt: prompt.trim(), timeoutMs: 600000 }; void submit("start", input, key => c.api.startExecution({ ...input, idempotencyKey: key })); }}>{pendingStart ? "重试原启动请求" : "启动目录执行"}</Button>
    </Stack></Accordion.Panel></Accordion.Item></Accordion>}
  </Stack></Paper>;
}

export function WorkflowDispatchPanel({ data, task, execution, controller: c, disabled, run, scope }: {
  data: RoomOverviewPayload; task: Task; execution: RoomExecution; controller: RoomWorkspaceController; disabled: boolean; scope: string;
  run: (operation: () => Promise<unknown>, errorMessage?: string) => Promise<void>;
}) {
  if (!data.softwareEnabled || !["run", "workflow"].includes(execution.kind)) return null;
  const owned = data.executionDispatches?.includes(execution.id) ?? false, canDispatch = roomCanDispatchWorkflow(data, task, execution);
  const hasGrant = !!execution.referenceId && roomExecutionTargets(data, task, Date.now(), "workflow.dispatch").includes(execution.referenceId);
  const action = `dispatch:${execution.id}`;
  let pending = false;
  try { pending = typeof window !== "undefined" && !!roomBrowserStorage.getItem(`agentmesh:room:${scope}:execution-pending:${action}`); } catch { /* Submission reports storage errors. */ }
  return <Stack gap="xs"><Alert color="orange">此操作会调度已有 Workflow 的原生 provider 工具权限，在团队工作区运行，可能写文件或执行命令。它不使用受限 Read/Edit 文件工具配置。</Alert>
    <Text size="xs" className="room-prewrap">团队工作区：{data.workspace.path}；原执行引用：{execution.referenceId ?? "未记录"}。授权仅用于当前目标、负责人及此引用，最多一次，10 分钟有效；本次调度最长 10 分钟。授权不会自动启动。</Text>
    {owned ? <><Text size="xs">本服务正在管理此 Workflow 调度。</Text><Button size="xs" variant="light" color="orange" disabled={disabled} onClick={() => void run(() => c.api.stopExecution(execution.id), "停止调度结果未确认，请查看执行证据并重试。")}>停止 Workflow 调度并等待退出</Button></> : <Group>
      <Button size="xs" variant="light" disabled={disabled || !canDispatch || hasGrant} onClick={() => void run(async () => {
        const grant = roomWorkflowGrant(task, execution), prior = c.pending?.command;
        if (prior?.type === "grant.create" && prior.goalId === grant.goalId && prior.memberId === grant.memberId && prior.capability === grant.capability && prior.object === grant.object && prior.maxUses === 1) await c.retry();
        else await c.send(grant, task.goalId);
      }, "Workflow 调度授权未确认，请重试原授权。")}>授权本次原生 Workflow 调度</Button>
      <Button size="xs" disabled={disabled || !pending && (!canDispatch || !hasGrant)} onClick={() => void run(async () => {
        const input = { timeoutMs: 600000 };
        await submitRoomExecution(roomBrowserStorage, scope, action, input, key => c.api.dispatchExecution(execution.id, { ...input, idempotencyKey: key }));
      }, "Workflow 调度未确认或当前不可启动，请核对原宿主状态并重试原请求。")}>{pending ? "重试原 Workflow 调度请求" : "启动已有 Workflow 原生调度"}</Button>
    </Group>}
    {pending && <Text size="xs" c="orange">上次调度结果未确认。重试会使用原请求身份，不会自动发起新的调度。</Text>}
    {!owned && !canDispatch && !pending && <Text size="xs" c="dimmed">当前任务、目标或执行状态不允许调度；请先刷新状态并处理活动工作或中断结果。</Text>}
  </Stack>;
}

function ExecutionEvidenceButton({ executionId, controller }: { executionId: string; controller: RoomWorkspaceController }) {
  const [opened, setOpened] = useState(false), [version, setVersion] = useState(0);
  const [value, setValue] = useState<RoomExecutionEvidence | null>(null), [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!opened) return;
    let active = true; setValue(null); setError(null);
    void controller.api.executionEvidence(executionId).then(result => {
      if (active) {
        if (result.execution.id !== executionId) setError("返回的执行身份不匹配，请重试。");
        else setValue(result);
      }
    }).catch(() => { if (active) setError("读取执行证据失败，请重试。"); });
    return () => { active = false; };
  }, [controller.api, executionId, opened, version]);
  return <><Button size="xs" variant="subtle" onClick={() => setOpened(true)}>查看执行证据</Button>
    <Modal opened={opened} onClose={() => setOpened(false)} title="执行证据" size="var(--studio-dialog-detail)" classNames={{ content: "studio-dialog-detail" }}><Stack gap="sm">
      {error ? <Alert color="red">{error}<Button size="compact-xs" variant="subtle" onClick={() => setVersion(previous => previous + 1)}>重试读取</Button></Alert> : value ? <ExecutionEvidenceView value={value} /> : <Loader size="sm" />}
    </Stack></Modal></>;
}
const evidenceObject = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const evidenceText = (value: unknown) => typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "未记录";
function EvidencePreview({ label, value }: { label: string; value: unknown }) {
  const preview = evidenceObject(value);
  return <Stack gap="xs"><Title order={6}>{label}</Title>{preview.truncated === true && <Text size="xs" c="orange">内容已截断，仅展示已捕获的文本预览。</Text>}
    {typeof preview.content === "string" && preview.present !== false ? <pre className="room-code">{preview.content || "（空）"}</pre> : <Text size="xs" c="dimmed">未捕获此文本。</Text>}
  </Stack>;
}
export function ExecutionEvidenceView({ value }: { value: RoomExecutionEvidence }) {
  const evidence = evidenceObject(value.evidence), call = evidenceObject(evidence.call), summary = evidenceObject(evidence.summary), lifecycle = evidenceObject(evidence.lifecycle);
  const artifacts = Array.isArray(evidence.artifacts) ? evidence.artifacts : [];
  const stages = evidenceObject(summary.stage_status);
  return <Stack gap="sm"><Text size="xs">{value.kind} · {value.execution.id} · {labels[value.execution.state]}</Text>
    <Text size="xs">以下为保存的执行证据，执行成功不等于任务或软件交付已验收。</Text>
    {value.evidence === null ? <Alert color="gray">尚无保存的执行结果。</Alert> : value.kind === "call" ? <>
      <Text size="sm">调用状态：{evidenceText(call.status)}；退出码：{evidenceText(call.exit_code)}；实际模型：{evidenceText(call.model)}</Text>
      <EvidencePreview label="调用输入" value={evidence.prompt} /><EvidencePreview label="调用输出" value={evidence.output} /><EvidencePreview label="标准错误输出" value={evidence.stderr} />
    </> : ["run", "workflow"].includes(value.kind) ? <>
      <Text size="sm">运行状态：{evidenceText(summary.run_status)}；当前阶段：{evidenceText(summary.current_stage)}</Text>
      {Object.entries(stages).map(([stage, state]) => <Text size="xs" key={stage}>{stage}：{evidenceText(state)}</Text>)}
      <Title order={6}>运行成果</Title>{!artifacts.length && <Text size="xs" c="dimmed">没有已记录成果。</Text>}
      {artifacts.map((item, index) => { const artifact = evidenceObject(item); return <Paper key={index} withBorder p="xs"><Text size="sm">{evidenceText(artifact.name)}</Text><Text size="xs" className="room-prewrap">{evidenceText(artifact.path)}</Text>{typeof artifact.content === "string" && <EvidencePreview label="成果预览" value={artifact} />}</Paper>; })}
    </> : <>
      <Text size="sm">记录结果：{evidenceText(evidence.status)}；退出码：{evidenceText(evidence.exitCode ?? lifecycle.exitCode)}</Text>
      <Text size="xs">进程退出确认：{evidenceText(lifecycle.closeConfirmed)}；进程组退出：{evidenceText(evidence.processGroupGone ?? lifecycle.processGroupGone)}</Text>
      <Text size="xs" className="room-prewrap">结果 hash：{value.execution.resultRef ?? "未捕获"}</Text>
      <Text size="xs">受管执行仅展示保存的检查点、结果摘要及诊断 hash；完整文件报告在成果区查看。</Text>
    </>}
    {value.evidence !== null && <Accordion><Accordion.Item value="raw"><Accordion.Control>查看原始结构化证据</Accordion.Control><Accordion.Panel><pre className="room-code">{JSON.stringify(value.evidence, null, 2)}</pre></Accordion.Panel></Accordion.Item></Accordion>}
  </Stack>;
}

export function SoftwareCheckPanel({ data, task, controller: c, disabled, run, scope, editable }: {
  data: RoomOverviewPayload; task: Task; controller: RoomWorkspaceController; disabled: boolean; scope: string; editable: boolean;
  run: (operation: () => Promise<unknown>, errorMessage?: string) => Promise<void>;
}) {
  const [checks, setChecks] = useState<RoomCheckRegistration[]>([]), [loadError, setLoadError] = useState<string | null>(null);
  const [id, setId] = useState(""), [command, setCommand] = useState(""), [args, setArgs] = useState("[]"), [inputError, setInputError] = useState<string | null>(null);
  const [registeredCheckId, setRegisteredCheckId] = useState<string | null>(null), [originalId, setOriginalId] = useState<string | null>(null);
  const [reports, setReports] = useState<Record<string, string>>({});
  useEffect(() => {
    let active = true;
    void c.api.executionChecks().then(value => { if (active) { setChecks(value.checks); setLoadError(null); } }).catch(() => { if (active) setLoadError("读取注册检查失败，请重试。"); });
    return () => { active = false; };
  }, [c.api]);
  const executions = (data.executions ?? []).filter(e => e.taskId === task.id);
  const originals = executions.filter(e => e.kind === "restricted" && e.state === "succeeded" && e.memberId === task.ownerId && e.afterCheckpointId);
  const original = originals.find(e => e.id === originalId), registration = checks.find(check => check.id === registeredCheckId);
  const checkGrants = roomExecutionTargets(data, task, Date.now(), "check.execute");
  const hasGrant = !!registration && checkGrants.includes(registration.id);
  const action = `check:${originalId}`;
  let pendingCheck = false;
  try { pendingCheck = typeof window !== "undefined" && !!roomBrowserStorage.getItem(`agentmesh:room:${scope}:execution-pending:${action}`); } catch { /* Submission reports storage failures. */ }
  const blocked = roomTaskExecutionsUnsettled(data, task) || data.turns.some(t => (t.taskId === task.id || t.memberId === task.ownerId) && (["queued", "starting", "running", "stopping"].includes(t.state) || t.state === "interrupted" && !t.reconciliation));
  const reviewerReady = !!task.reviewerId && task.reviewerId !== task.ownerId && data.members.some(member => member.id === task.reviewerId && member.enabled);
  const register = () => {
    let input: RoomCheckRegistration;
    try { input = parseRoomCheckRegistration(id, command, args); setInputError(null); } catch (failure) { setInputError(failure instanceof Error ? failure.message : "请检查注册内容。"); return; }
    void run(async () => {
      const result = await c.api.registerExecutionCheck(input);
      setChecks(prior => [...prior.filter(check => check.id !== result.check.id), result.check]); setRegisteredCheckId(result.check.id); setLoadError(null);
    }, "注册检查失败，请确认命令路径和检查标识；已注册标识不能替换。");
  };
  return <Paper withBorder p="xs"><Stack gap="xs"><Title order={5}>软件检查与文件报告</Title>
    <Text size="xs">检查会由主机运行你选择的本机命令，不由受限模型调用。仅注册你已确认的命令及参数；注册不会运行命令。检查成功后生成报告，等待独立复核，之后仍须明确采纳交付。</Text>
    {editable && <Accordion><Accordion.Item value="register"><Accordion.Control>注册主机检查命令</Accordion.Control><Accordion.Panel><Stack gap="xs">
      <TextInput label="检查标识" value={id} disabled={disabled} onChange={event => setId(event.currentTarget.value)} />
      <TextInput label="检查命令的绝对路径" value={command} disabled={disabled} onChange={event => setCommand(event.currentTarget.value)} />
      <Textarea label="命令参数（JSON 字符串数组）" value={args} disabled={disabled} onChange={event => setArgs(event.currentTarget.value)} />
      <Text size="xs">单次检查最长 60 秒；修改命令或参数须使用新的检查标识。</Text>
      {inputError && <Alert color="orange">{inputError}</Alert>}
      <Button size="xs" variant="light" disabled={disabled || !id.trim() || !command.trim()} onClick={register}>注册此检查命令</Button>
    </Stack></Accordion.Panel></Accordion.Item></Accordion>}
    {loadError && <Alert color="orange">{loadError}<Button size="compact-xs" variant="subtle" disabled={disabled} onClick={() => void run(async () => { const result = await c.api.executionChecks(); setChecks(result.checks); setLoadError(null); }, "读取注册检查失败，请重试。")}>重新读取</Button></Alert>}
    {editable && <><Select label="成功的目录执行" data={originals.map(e => ({ value: e.id, label: `${e.id.slice(0, 8)} · ${e.targetPath ?? "未知目录"}` }))} value={originalId} disabled={disabled} onChange={setOriginalId} />
      <Select label="已注册的主机检查" data={checks.map(check => ({ value: check.id, label: check.id }))} value={registeredCheckId} disabled={disabled} onChange={setRegisteredCheckId} />
      {registration && <Text size="xs" className="room-prewrap">命令：{registration.command}；参数：{JSON.stringify(registration.args)}；最长 {registration.timeoutMs / 1000} 秒</Text>}
      <Text size="xs">单独授权当前目标和任务负责人使用所选检查一次，10 分钟有效。点击授权不会运行命令。</Text>
      <Button size="xs" variant="light" disabled={disabled || !task.ownerId || !registration || hasGrant} onClick={() => void run(async () => {
        if (!registration) return;
        const grant = roomCheckGrant(task, registration.id), pending = c.pending?.command;
        if (pending?.type === "grant.create" && pending.goalId === grant.goalId && pending.memberId === grant.memberId && pending.capability === grant.capability && pending.object === grant.object && pending.maxUses === 1) await c.retry();
        else await c.send(grant, task.goalId);
      }, "检查授权未确认，请重试原授权。")}>授权本次检查执行</Button>
      {pendingCheck && <Alert color="orange">上次检查启动结果未确认，请选择原执行和原检查重试，不会创建新的检查请求。</Alert>}
      <Button size="xs" disabled={disabled || !original || !registration || !pendingCheck && (!hasGrant || blocked)} onClick={() => void run(async () => {
        if (!original || !registration) return;
        const input = { registeredCheckId: registration.id };
        await submitRoomExecution(roomBrowserStorage, scope, action, input, key => c.api.runExecutionCheck(original.id, { ...input, idempotencyKey: key }));
      }, "检查启动结果未确认或条件不满足，请检查授权和活动执行；重试时保持原选择。")}>{pendingCheck ? "重试原检查请求" : "运行所选主机检查"}</Button></>}
    {!reviewerReady && <Text size="xs" c="orange">生成报告前须为此任务指派可用的独立复核者。</Text>}
    {originals.flatMap(original => roomMatchingChecks(original, executions).map(check => {
      const reportId = reports[check.id] ?? data.artifacts.find(artifact => artifact.executionBinding?.executionId === original.id && artifact.executionBinding?.checkResultRef === check.resultRef)?.id;
      return <Paper key={`${original.id}:${check.id}`} withBorder p="xs"><Stack gap="xs"><Text size="xs">检查 {check.id.slice(0, 8)} 已通过，绑定目录执行 {original.id.slice(0, 8)} 的检查点 {original.afterCheckpointId?.slice(0, 12)}。</Text>
        {reportId ? <Text size="xs">文件报告已生成：{reportId}。请在成果区查看，等待独立复核；这不代表交付已采纳。</Text> : <Button size="xs" disabled={disabled || !editable || blocked || !reviewerReady} onClick={() => void run(async () => {
          const input = { checkExecutionId: check.id };
          const result = await submitRoomExecution(roomBrowserStorage, scope, `report:${original.id}:${check.id}`, input, key => c.api.executionReport(original.id, { ...input, idempotencyKey: key }));
          setReports(prior => ({ ...prior, [check.id]: result.artifactVersionId }));
        }, "文件报告生成未确认或条件不满足，请核对检查点和独立复核者后重试。")}>生成文件报告并提交独立复核</Button>}
      </Stack></Paper>;
    }))}
  </Stack></Paper>;
}
