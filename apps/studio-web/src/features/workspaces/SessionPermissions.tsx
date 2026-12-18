import { Button, Checkbox, CheckIcon, Group, Menu, Modal, Stack, Text } from "@mantine/core";
import { MemberSelect } from "./MemberSelect.js";
import { HelpTooltip } from "./HelpHint.js";
import { useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { conversationErrorMessage } from "./errors.js";

export type SessionPermissionMode = NonNullable<ConversationView["permissionMode"]>;
/** The four levels; "approve-write" is full disk scope with a confirmation before every change. */
export type PermissionLevel = "read-only" | "workspace-write" | "approve-write" | "full-access";
export const permissionLevels = {
  "read-only": { label: "计划", description: "先读、先分析，不改动任何文件", mode: "read-only", confirmChanges: false },
  "workspace-write": { label: "工作区", description: "可改当前工作区里的文件、运行命令", mode: "workspace-write", confirmChanges: false },
  "approve-write": { label: "请求批准", description: "任何位置可写，但每次改动或命令前先问你", mode: "full-access", confirmChanges: true },
  "full-access": { label: "完全访问", description: "可改任何位置的文件，不再逐项确认", mode: "full-access", confirmChanges: false },
} satisfies Record<PermissionLevel, { label: string; description: string; mode: SessionPermissionMode; confirmChanges: boolean }>;
export const levelChoices = Object.keys(permissionLevels) as PermissionLevel[];
/** The level a stored mode plus confirmation flag stands for; a legacy "workspace-write + ask" reads as approve-write. */
export const levelOf = (mode?: SessionPermissionMode, confirmChanges?: boolean): PermissionLevel | undefined =>
  mode === "read-only" ? "read-only" : mode === "workspace-write" ? confirmChanges ? "approve-write" : "workspace-write"
    : mode === "full-access" ? confirmChanges ? "approve-write" : "full-access" : undefined;
export const permissionLabel = (mode?: SessionPermissionMode, confirmChanges?: boolean) => {
  const level = levelOf(mode, confirmChanges);
  return level ? permissionLevels[level].label : "沿用原设置";
};

type Member = ConversationView["participants"][number];
/** Whether the member asks before each change or command; read-only members never change anything. */
export const memberConfirms = (conversation: Pick<ConversationView, "permissionMode" | "confirmChanges">, member: Pick<Member, "permissionMode" | "confirmChanges">) =>
  (member.permissionMode ?? conversation.permissionMode ?? "read-only") !== "read-only" && (member.confirmChanges ?? conversation.confirmChanges ?? false);

export function PermissionMenu({ value, disabled, onChange }: {
  value?: PermissionLevel; disabled?: boolean; onChange: (level: PermissionLevel) => void;
}) {
  const label = value ? permissionLevels[value].label : "沿用原设置";
  return <Menu position="top-start" shadow="md" width={320} withinPortal>
    <Menu.Target><button type="button" className="composer-routing-trigger composer-permission-trigger" disabled={disabled} aria-label={`权限模式：${label}`}>{label}</button></Menu.Target>
    <Menu.Dropdown className="session-permission-menu">
      <Menu.Label>权限模式</Menu.Label>
      {levelChoices.map(level => {
        const selected = level === value;
        return <Menu.Item key={level} className="session-permission-option" aria-current={selected || undefined}
          onClick={() => { if (!selected) onChange(level); }} rightSection={selected && <CheckIcon size={14}/>}>
          <strong>{permissionLevels[level].label}</strong>
          <Text size="xs" c={selected ? "agentmesh.8" : "dimmed"}>{permissionLevels[level].description}</Text>
        </Menu.Item>;
      })}
    </Menu.Dropdown>
  </Menu>;
}

/** What each level turns into in the tool's own permission settings. */
const nativeModes: Record<string, Record<PermissionLevel, string>> = {
  "codex-cli": { "read-only": "Codex 沙箱 read-only", "workspace-write": "Codex 沙箱 workspace-write", "approve-write": "Codex 沙箱 danger-full-access，每次改动前确认", "full-access": "Codex 沙箱 danger-full-access" },
  "claude-code-cli": { "read-only": "Claude 权限模式 plan", "workspace-write": "Claude 权限模式 acceptEdits", "approve-write": "Claude 权限模式 default", "full-access": "Claude 权限模式 bypassPermissions" },
  "opencode-cli": { "read-only": "OpenCode 禁止编辑，写入受沙箱限制", "workspace-write": "OpenCode 允许编辑，只能写工作区", "approve-write": "OpenCode 编辑和命令每次询问", "full-access": "OpenCode 全部允许" },
  "antigravity-cli": { "read-only": "Antigravity 拒绝编辑请求，写入受沙箱限制", "workspace-write": "Antigravity 允许请求，只能写工作区", "approve-write": "Antigravity 每次改动前询问", "full-access": "Antigravity 跳过权限确认" },
};
const memberDropdown = { attributes: { dropdown: { "data-member-config-dropdown": true } } };

/** One option with the tool's own name for it underneath. */
const optionWithNote = ({ option }: { option: { value: string; label: string; note?: string } }) =>
  <div className="permission-select-option"><span>{option.label}</span>{option.note && <small>{option.note}</small>}</div>;

/** `session` is the whole-conversation choice: no "follow team" option, and the caller shows the field label. */
export function MemberPermissionSelect({ value, sessionLevel, toolId, disabled, session, levels = levelChoices, onChange }: {
  value?: PermissionLevel; sessionLevel?: PermissionLevel; toolId?: string; disabled?: boolean; session?: boolean; levels?: PermissionLevel[]; onChange: (level?: PermissionLevel) => void;
}) {
  const native = toolId ? nativeModes[toolId] : undefined;
  const follower = sessionLevel ? `跟随团队（${permissionLevels[sessionLevel].label}）` : "跟随团队";
  const data = [...(session ? [] : [{ value: "follow", label: follower, note: sessionLevel && native?.[sessionLevel] }]),
    ...levels.map(level => ({ value: level, label: permissionLevels[level].label, note: native?.[level] ?? permissionLevels[level].description }))];
  return <MemberSelect label={session ? undefined : "权限模式"} aria-label="权限模式" placeholder="沿用原设置" comboboxProps={memberDropdown} disabled={disabled}
    value={value ?? (session ? null : "follow")} data={data} renderOption={optionWithNote as never} onChange={next => onChange(levels.find(level => level === next))}/>;
}

export function UserExtensionsField({ checked, disabled, onChange }: { checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return <div className="member-settings-extension-field"><Checkbox size="xs" disabled={disabled} checked={checked} onChange={event => onChange(event.currentTarget.checked)}
    label={<span className="member-settings-extension-label">使用我的个人扩展
      <HelpTooltip title="使用我的个人扩展" label="让该成员加载你在这个 CLI 里装的 skills 和个人指令；项目里的规则文件始终生效。">
        <span className="member-settings-help-icon" role="img" tabIndex={0} aria-label="使用我的个人扩展说明" onClick={event => { event.preventDefault(); event.stopPropagation(); }}>?</span>
      </HelpTooltip>
    </span>}/></div>;
}

export function FullAccessConfirmation({ names, onClose, onConfirm }: { names?: string[]; onClose: () => void; onConfirm: () => void }) {
  return <Modal opened={!!names} onClose={onClose} title="允许完全访问？" size="var(--studio-dialog-confirm)">
    <Stack><Text>{names?.length ? `${names.join("、")} 将可以修改工作区外的文件。` : "当前没有成员的写入范围会扩大。"}授权仅限本会话。</Text>
      <Group justify="flex-end"><Button variant="default" onClick={onClose}>取消</Button><Button color="orange" onClick={onConfirm}>确认完全访问</Button></Group>
    </Stack>
  </Modal>;
}

export function fullAccessNames(members: ReadonlyArray<{ name: string; permissionMode?: SessionPermissionMode }>, mode: SessionPermissionMode) {
  return members.filter(member => (member.permissionMode ?? mode) === "full-access").map(member => member.name);
}

/** The member's effective level and reason its last call could not start. */
export function MemberPermissionLimits({ conversation, member, hideSummary = false }: { conversation: ConversationView; member: Member; hideSummary?: boolean }) {
  const level = levelOf(member.permissionMode ?? conversation.permissionMode, member.confirmChanges ?? conversation.confirmChanges);
  const inherited = !member.permissionMode && member.confirmChanges === undefined && member.userExtensions === undefined;
  const messages = conversation.transport?.messages ?? [];
  let failure: string | undefined;
  for (let i = messages.length - 1; i >= 0 && !failure; i--) {
    const turn = messages[i].deliveries?.find(d => d.participantId === member.id);
    if (!turn) continue;
    const attempt = messages[i].attempts?.find(a => a.id === turn.turnId && a.epoch === member.sessionEpoch);
    if (!attempt) continue;
    if (attempt.code === "PROVIDER_AUTH_REQUIRED") failure = "需要重新登录：该工具的登录已失效，请在终端里重新登录后再发消息。";
    else if (attempt.code === "TOOL_VERSION_UNVERIFIED") failure = "当前工具版本缺少所需选项，请更新该 CLI。";
    break;
  }
  return <>
    {!hideSummary && <Text size="xs" c="dimmed">{inherited ? "跟随团队" : "成员设置"} · {level ? permissionLevels[level].label : "沿用原设置"}{level === "approve-write" ? " · 改动前先问" : ""}{member.userExtensions ? " · 使用个人扩展" : ""}</Text>}
    {failure && <Text size="xs" c="orange" role="alert">{failure}</Text>}
  </>;
}

type Update = (command: ConversationCommand, revision?: number) => Promise<unknown>;

function receiptRevision(receipt: unknown): number | undefined {
  return receipt && typeof receipt === "object" && "revision" in receipt && Number.isSafeInteger((receipt as { revision: unknown }).revision)
    ? (receipt as { revision: number }).revision : undefined;
}

export function SessionPermissionControl({ conversation, member, disabled, onCommand }: {
  conversation: ConversationView; member?: Member; disabled?: boolean; onCommand: Update;
}) {
  const [pending, setPending] = useState(false), [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<{ level: PermissionLevel; names: string[]; revision: number; memberId?: string }>();
  const run = async (task: () => Promise<void>) => {
    setPending(true); setError(undefined);
    try { await task(); } catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setPending(false); }
  };
  const apply = (level: PermissionLevel, revision: number, confirmedFullAccess = false, target?: Member) => {
    setConfirm(undefined);
    const spec = permissionLevels[level];
    return run(async () => {
      await onCommand(target
        ? { kind: "member.permission.set", participantId: target.id, permissionMode: spec.mode === "read-only" ? "read-only" : spec.mode, confirmedFullAccess, confirmChanges: spec.mode === "read-only" ? false : spec.confirmChanges }
        : { kind: "permission.set", permissionMode: spec.mode, confirmedFullAccess, confirmChanges: spec.confirmChanges }, revision);
    });
  };
  const select = (level: PermissionLevel, target?: Member) => {
    const spec = permissionLevels[level];
    const before = target ? target.permissionMode ?? conversation.permissionMode : conversation.permissionMode;
    if (spec.mode === "full-access" && before !== "full-access") {
      const names = target ? [target.name] : conversation.participants.filter(p => p.enabled && !p.permissionMode).map(p => p.name);
      setConfirm({ level, names, revision: conversation.revision, memberId: target?.id });
    } else void apply(level, conversation.revision, false, target);
  };
  const followTeam = (target: Member) => run(async () => {
    await onCommand({ kind: "member.permission.set", participantId: target.id, permissionMode: null, confirmChanges: null }, conversation.revision);
  });
  const setExtensions = (target: Member, userExtensions: boolean) => run(async () => {
    await onCommand({ kind: "member.execution.set", participantId: target.id, userExtensions }, conversation.revision);
  });
  const confirmation = confirm && <FullAccessConfirmation names={confirm.names} onClose={() => setConfirm(undefined)}
    onConfirm={() => void apply(confirm.level, confirm.revision, true, confirm.memberId ? member : undefined)}/>;
  if (!member) {
    const level = levelOf(conversation.permissionMode, conversation.confirmChanges);
    return <>
      <PermissionMenu value={level} disabled={disabled || pending} onChange={select}/>
      {confirmation}
      {error && <small role="alert">{error}</small>}</>;
  }
  const level = member.permissionMode === undefined && member.confirmChanges === undefined
    ? undefined : levelOf(member.permissionMode ?? conversation.permissionMode, member.confirmChanges ?? conversation.confirmChanges);
  return <>
    <div className="member-settings-permission-row">
      <div className="member-settings-permission-field"><MemberPermissionSelect value={level} sessionLevel={levelOf(conversation.permissionMode, conversation.confirmChanges)} toolId={member.profile?.toolId}
        disabled={disabled || pending} onChange={next => { if (next) select(next, member); else void followTeam(member); }}/></div>
      <UserExtensionsField checked={!!member.userExtensions} disabled={disabled || pending} onChange={checked => void setExtensions(member, checked)}/>
    </div>
    <MemberPermissionLimits conversation={conversation} member={member} hideSummary/>
    {confirmation}
    {error && <small role="alert">{error}</small>}</>;
}

// Conversation views expose the permission snapshot captured when each turn was claimed.
type TurnSnapshot = { id: string; participantId: string; messageId: string; executionId?: string; delegationId?: string; permissionMode?: SessionPermissionMode; state: string };
export function ActivePermissionNotice({ conversation, onCommand, disabled }: {
  conversation: ConversationView & { turns?: TurnSnapshot[] }; onCommand: Update; disabled?: boolean;
}) {
  const [pending, setPending] = useState<string>(), [error, setError] = useState<string>();
  const notices = (conversation.turns ?? []).flatMap(turn => {
    if (!["starting", "running", "unknown"].includes(turn.state)) return [];
    const member = conversation.participants.find(p => p.id === turn.participantId);
    if (!member) return [];
    const next = member.permissionMode ?? conversation.permissionMode;
    if (turn.permissionMode === next) return [];
    const execution = conversation.executions?.find(e => e.id === turn.executionId);
    const plan = conversation.transport?.messages.some(m => m.planOnly && (m.id === turn.messageId || m.id === execution?.rootMessageId));
    if (plan && turn.permissionMode === "read-only" && turn.state !== "unknown") return [];
    // A step the coordinator marked as not changing files runs read-only by design, not because the setting changed.
    const readOnlyStep = execution?.delegations.some(d => d.id === turn.delegationId && d.writes === false);
    if (readOnlyStep && turn.permissionMode === "read-only" && turn.state !== "unknown") return [];
    const stopping = !!conversation.pendingControl || !!execution?.pendingControl;
    const current = turn.permissionMode ? permissionLabel(turn.permissionMode) : "原权限";
    const nextLevel = levelOf(next, member.confirmChanges ?? conversation.confirmChanges);
    const status = turn.state === "unknown" ? `${member.name} 的调用是否已停止仍待核对，本次授权为${current}。`
      : `${member.name} 本次仍按${current}运行，结束后按${nextLevel ? permissionLevels[nextLevel].label : "原权限"}运行。`;
    const stop = async () => {
      setError(undefined); setPending(turn.id);
      try {
        if (execution) await onCommand({ kind: "execution.control", executionId: execution.id, expectedExecutionRevision: execution.revision, action: "pause" }, conversation.revision);
        else await onCommand({ kind: "pause" }, conversation.revision);
      } catch (failure) { setError(conversationErrorMessage(failure)); }
      finally { setPending(undefined); }
    };
    return <div className="active-permission-notice" key={turn.id} role="status"><span>{status}</span>
      {stopping ? <small>等待停止确认</small> : turn.state !== "unknown" && <Button size="compact-xs" variant="subtle" disabled={disabled || !!pending} loading={pending === turn.id} onClick={() => void stop()}>{execution ? "暂停此请求" : "暂停整个会话"}</Button>}
    </div>;
  });
  return <>{notices}{error && <Text size="xs" c="red" role="alert">{error}</Text>}</>;
}
