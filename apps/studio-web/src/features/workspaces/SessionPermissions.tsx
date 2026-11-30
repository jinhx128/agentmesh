import { Button, CheckIcon, Group, Menu, Modal, NativeSelect, Stack, Text } from "@mantine/core";
import { useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import { conversationErrorMessage } from "./errors.js";
import { ChevronIcon } from "./WorkspaceIcons.js";

export type SessionPermissionMode = NonNullable<ConversationView["permissionMode"]>;
const modes = {
  "read-only": { label: "只读", description: "读取本机文件，分析和审查" },
  "workspace-write": { label: "工作区执行", description: "读取本机文件，只修改当前工作空间" },
  "full-access": { label: "完全访问", description: "读取本机文件，也可修改工作区外文件" },
} satisfies Record<SessionPermissionMode, { label: string; description: string }>;
const choices = Object.keys(modes) as SessionPermissionMode[];
export const permissionLabel = (mode?: SessionPermissionMode) => mode ? modes[mode].label : "沿用原设置";

export function PermissionMenu({ value, disabled, onChange }: {
  value?: SessionPermissionMode; disabled?: boolean; onChange: (mode: SessionPermissionMode) => void;
}) {
  return <Menu position="top-start" shadow="md" width={298} withinPortal>
    <Menu.Target><button type="button" className="composer-routing-trigger" disabled={disabled} aria-label={`会话操作权限：${permissionLabel(value)}`}>{permissionLabel(value)}<ChevronIcon open size={14}/></button></Menu.Target>
    <Menu.Dropdown>
      <Menu.Label>会话操作权限</Menu.Label>
      {choices.map(mode => {
        const selected = mode === value;
        return <Menu.Item key={mode} className="session-permission-option" aria-current={selected || undefined}
          onClick={() => { if (!selected) onChange(mode); }} rightSection={selected && <CheckIcon size={14}/>}>
          <strong>{modes[mode].label}</strong>
          <Text size="xs" c={selected ? "workspace.8" : "dimmed"}>{modes[mode].description}</Text>
        </Menu.Item>;
      })}
    </Menu.Dropdown>
  </Menu>;
}

export function MemberPermissionSelect({ value, sessionMode, disabled, onChange }: {
  value?: SessionPermissionMode; sessionMode?: SessionPermissionMode; disabled?: boolean; onChange: (value?: SessionPermissionMode) => void;
}) {
  return <NativeSelect label="成员操作权限" disabled={disabled} value={value ?? "follow"}
    data={[{ value: "follow", label: `跟随会话（${permissionLabel(sessionMode)}）` }, ...choices.map(mode => ({ value: mode, label: modes[mode].label }))]}
    onChange={event => onChange(choices.find(mode => mode === event.currentTarget.value))}/>;
}

export function FullAccessConfirmation({ names, onClose, onConfirm }: { names?: string[]; onClose: () => void; onConfirm: () => void }) {
  return <Modal opened={!!names} onClose={onClose} title="允许完全访问？" size="var(--studio-dialog-confirm)">
    <Stack><Text>{names?.length ? `${names.join("、")} 将可以修改系统允许访问的工作区外文件。` : "当前没有成员的写入范围会扩大。"}授权仅限本会话。</Text>
      <Group justify="flex-end"><Button variant="default" onClick={onClose}>取消</Button><Button color="orange" onClick={onConfirm}>确认完全访问</Button></Group>
    </Stack>
  </Modal>;
}

export function fullAccessNames(members: ReadonlyArray<{ name: string; permissionMode?: SessionPermissionMode }>, mode: SessionPermissionMode) {
  return members.filter(member => (member.permissionMode ?? mode) === "full-access").map(member => member.name);
}

export function MemberPermissionLimits({ conversation, member }: { conversation: ConversationView; member: ConversationView["participants"][number] }) {
  if (!member.permissionMode && !conversation.permissionMode) return null;
  const messages = conversation.transport?.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const turn = messages[i].deliveries?.find(d => d.participantId === member.id);
    if (!turn) continue;
    const attempt = messages[i].attempts?.find(a => a.id === turn.turnId && a.epoch === member.sessionEpoch);
    if (!attempt) continue;
    if (attempt.code === "NATIVE_PERMISSION_CHANNEL_UNAVAILABLE") return <Text size="xs" c="orange">最近一次调用未启动，当前工具无法执行所选权限。请核对工具版本或邀请其他工具。</Text>;
    break;
  }
  return <Text size="xs" c="dimmed">本机文件由受管工具访问，成员不能直接使用原生终端。</Text>;
}

type Update = (command: ConversationCommand, revision?: number) => Promise<void>;
export function SessionPermissionControl({ conversation, member, disabled, onCommand }: {
  conversation: ConversationView; member?: ConversationView["participants"][number]; disabled?: boolean; onCommand: Update;
}) {
  const [pending, setPending] = useState(false), [error, setError] = useState<string>();
  const [memberDraft, setMemberDraft] = useState<{ value?: SessionPermissionMode }>();
  const [confirm, setConfirm] = useState<{ value?: SessionPermissionMode; names: string[]; revision: number }>();
  const apply = async (value: SessionPermissionMode | undefined, revision: number, confirmedFullAccess = false) => {
    setConfirm(undefined); setPending(true); setError(undefined);
    try {
      if (member) await onCommand({ kind: "member.permission.set", participantId: member.id, permissionMode: value ?? null, confirmedFullAccess }, revision);
      else if (value) await onCommand({ kind: "permission.set", permissionMode: value, confirmedFullAccess }, revision);
      setMemberDraft(undefined);
    } catch (failure) { setError(conversationErrorMessage(failure)); }
    finally { setPending(false); }
  };
  const select = (value?: SessionPermissionMode) => {
    const before = member?.permissionMode ?? conversation.permissionMode;
    const after = value ?? conversation.permissionMode;
    if (before !== "full-access" && after === "full-access") {
      const names = member ? [member.name] : conversation.participants.filter(p => p.enabled && !p.permissionMode).map(p => p.name);
      setConfirm({ value, names, revision: conversation.revision });
    } else void apply(value, conversation.revision);
  };
  return <>{member ? <div className="member-permission-form"><MemberPermissionSelect value={memberDraft ? memberDraft.value : member.permissionMode} sessionMode={conversation.permissionMode} disabled={disabled || pending} onChange={value => setMemberDraft({ value })}/>
    <Button size="compact-sm" variant="light" loading={pending} disabled={disabled || !memberDraft || memberDraft.value === member.permissionMode} onClick={() => select(memberDraft?.value)}>应用权限</Button></div>
    : <PermissionMenu value={conversation.permissionMode} disabled={disabled || pending} onChange={select}/>}
    {member && <MemberPermissionLimits conversation={conversation} member={member}/>}
    <FullAccessConfirmation names={confirm?.names} onClose={() => setConfirm(undefined)} onConfirm={() => { if (confirm) void apply(confirm.value, confirm.revision, true); }}/>
    {error && <small role="alert">{error}</small>}</>;
}

// Conversation views expose the permission snapshot captured when each turn was claimed.
type TurnSnapshot = { id: string; participantId: string; messageId: string; executionId?: string; permissionMode?: SessionPermissionMode; state: string };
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
    const stopping = !!conversation.pendingControl || !!execution?.pendingControl;
    const current = turn.permissionMode ? permissionLabel(turn.permissionMode) : "原权限";
    const status = turn.state === "unknown" ? `${member.name} 的调用是否已停止仍待核对，本次授权为${current}。`
      : `${member.name} 本次仍按${current}运行，结束后按${permissionLabel(next)}运行。`;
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
