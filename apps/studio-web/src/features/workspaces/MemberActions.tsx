import { Button, Group, Menu, Modal, Stack, Text, Tooltip } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { SessionPermissionControl } from "./SessionPermissions.js";
import { memberInitial, memberProfile, type MemberChoice } from "./model.js";
import { useToolCatalog } from "./useToolCatalog.js";
import { MemberEditor } from "./NewConversation.js";
import { conversationErrorMessage } from "./errors.js";
import { ConversationErrorNotice } from "./ConversationErrorNotice.js";
import { contextLevelLabel } from "../agents/context-level.js";
import { isSuggestedName, suggestMemberName } from "../member-name.js";
interface Impact {
    revision: number;
    pendingMessageIds: string[];
    workItemIds: string[];
    executionIds?: string[];
    coordinationMessageIds?: string[];
    activeOrUnknown: boolean;
}
type MemberView = ConversationView["participants"][number];
/** Reopening settings shows the saved pending configuration, not the older active one. */
export function memberSettingsProfile(member: MemberView | undefined): MemberChoice | undefined {
    const shown = member?.pendingConfig?.profile ?? member?.profile;
    if (!shown || !member) return undefined;
    const suggested = isSuggestedName(member.name, shown.toolId, shown.model, shown.reasoningEffort, true);
    return {
        ...shown,
        name: suggested ? suggestMemberName(shown.toolId, shown.model, shown.reasoningEffort) : member.name,
        nameCustomized: !suggested,
    };
}

/** Saving the shown (possibly pending) value is idempotent on the runtime. */
export function memberConfigCommand(member: MemberView, profile: MemberChoice): ConversationCommand {
    const name = profile.name.trim();
    return { kind: "member.config", participantId: member.id, expectedEpoch: member.sessionEpoch,
        ...(name && name !== member.name ? { name } : {}), profile: memberProfile(profile) };
}

export function pendingMemberConfigText(member: MemberView | undefined): string | undefined {
    if (!member?.pendingConfig || !member.profile) return undefined;
    const effort = (value: string) => value === "none" ? "工具默认" : value;
    return `已保存待应用：模型 ${member.pendingConfig.profile.model} · 思考强度 ${effort(member.pendingConfig.profile.reasoningEffort)} · 上下文 ${contextLevelLabel(member.pendingConfig.profile.contextLevel)}；当前生效：模型 ${member.profile.model} · 思考强度 ${effort(member.profile.reasoningEffort)} · 上下文 ${contextLevelLabel(member.profile.contextLevel)}。`;
}

export function MemberSettingsDialog({ conversation, client, onCommand, participantId, intent = "settings", onClose }: {
    conversation: ConversationView;
    client: StudioApiClient;
    onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
    participantId?: string;
    intent?: "settings" | "remove";
    onClose: () => void;
    onLocateMessage?: (messageId: string) => boolean;
}) {
    const [impact, setImpact] = useState<Impact>(), [error, setError] = useState<string>();
    const [confirmPrimary, setConfirmPrimary] = useState<{ id: string; name: string }>();
    const { tools } = useToolCatalog(client);
    const [profile, setProfile] = useState<MemberChoice>(), [busy, setBusy] = useState(false);
    const removeRef = useRef<HTMLButtonElement>(null);
    const enabled = conversation.participants.filter(p => p.enabled), target = enabled.find(p => p.id === participantId);
    const primaryBusy = conversation.primaryChange?.allowed === false;
    const primaryReason = conversation.primaryChange?.reasons[0];
    const primaryReasonText = primaryReason?.code === "RESULT_UNKNOWN" ? "结果待核对，暂不能切换"
        : primaryReason?.code === "STOP_PENDING" ? "正在停止，暂不能切换" : "请先完成或取消当前请求";
    useEffect(() => {
        setImpact(undefined);
        setError(undefined);
        setConfirmPrimary(undefined);
        const member = conversation.participants.find(p => p.id === participantId);
        setProfile(memberSettingsProfile(member));
    }, [participantId, conversation.id]);
    useEffect(() => {
        let live = true;
        if (participantId) {
            void client.getJson<Impact>(`/api/v1/conversations/${encodeURIComponent(conversation.id)}/members/${encodeURIComponent(participantId)}/impact?workspaceId=${encodeURIComponent(conversation.workspaceId)}`)
                .then(value => { if (live)
                setImpact(value); }).catch(failure => { if (live)
                setError(conversationErrorMessage(failure, { reading: true })); });
        }
        return () => { live = false; };
    }, [participantId, conversation.id, conversation.revision]);
    useEffect(() => {
        if (intent !== "remove" || !target || !impact) return;
        const frame = requestAnimationFrame(() => {
            removeRef.current?.scrollIntoView({ block: "nearest" });
            removeRef.current?.focus({ preventScroll: true });
        });
        return () => cancelAnimationFrame(frame);
    }, [intent, participantId, impact]);
    const execute = async (command: ConversationCommand) => {
        setBusy(true);
        setError(undefined);
        try {
            await onCommand(command, impact?.revision);
            onClose();
        }
        catch (failure) {
            setError(conversationErrorMessage(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const choices = enabled.filter(p => p.id !== participantId).map(p => ({ value: p.id, label: p.name }));
    const activeRequests = (impact?.executionIds?.length ?? 0) + (impact?.coordinationMessageIds?.length ?? 0);
    const pendingMessages = impact?.pendingMessageIds.length ?? 0;
    const removalBlocked = !impact || impact.activeOrUnknown || !!impact.workItemIds.length || activeRequests > 0 || pendingMessages > 0 || choices.length === 0 || (target?.id === conversation.primaryParticipantId && (primaryBusy || choices.length > 1));
    const removalHint = !impact ? undefined
        : impact.activeOrUnknown ? "暂不能移除：活动调用或结果尚未核对"
        : impact.workItemIds.length ? "暂不能移除：先转交或取消承担的工作"
        : activeRequests > 0 ? "暂不能移除：先取消或完成进行中的请求"
        : pendingMessages > 0 ? "暂不能移除：先处理完待处理消息"
        : choices.length === 0 ? "至少保留一位成员"
        : target?.id === conversation.primaryParticipantId && primaryBusy ? "暂不能移除：当前主 Agent 状态未就绪"
        : target?.id === conversation.primaryParticipantId && choices.length > 1 ? "暂不能移除：请先切换主 Agent"
        : undefined;
    const switchingPrimary = target?.id === conversation.primaryParticipantId;
    return <>
    <Modal opened={!!target && !!participantId} onClose={onClose} title="成员设置" size="var(--studio-dialog-form)" classNames={{ content: "member-settings-modal", header: "member-settings-header", body: "member-settings-body" }}>
      <div className="member-settings-scroll">
      <div className="member-settings-identity">
        <span className="member-settings-avatar" aria-hidden="true">{target?.name.slice(0, 1)}</span>
        <strong title={target?.name}>{target?.name}</strong>
        <div className="member-settings-identity-actions">
          {primaryBusy && <span className="member-settings-primary-hint" role="status">{primaryReasonText}</span>}
          {switchingPrimary && <span className="member-settings-primary">主 Agent</span>}
          {switchingPrimary ? (choices.length > 0 && <Menu position="bottom-end" withinPortal>
            <Menu.Target><Button size="compact-sm" variant="light" disabled={primaryBusy} loading={busy}>切换</Button></Menu.Target>
            <Menu.Dropdown>{choices.map(choice => <Menu.Item key={choice.value} onClick={() => setConfirmPrimary({ id: choice.value, name: choice.label })}>{choice.label}</Menu.Item>)}</Menu.Dropdown>
          </Menu>) : <Button size="compact-sm" variant="light" disabled={primaryBusy} loading={busy} onClick={() => setConfirmPrimary({ id: target!.id, name: target!.name })}>设为主 Agent</Button>}
        </div>
      </div>
      {error && <ConversationErrorNotice message={error}/>}
      {profile && <><MemberEditor plain fixedTool editableName member={profile} tools={tools.length ? tools : [{ id: profile.toolId, name: profile.toolId, found: true, supported: true, version: "" }]} client={client} onChange={setProfile}
        detailsExtra={target ? <div className="conversation-member-permission"><SessionPermissionControl conversation={conversation} member={target} disabled={busy} onCommand={onCommand}/></div> : undefined}/>
        {pendingMemberConfigText(target) && <div className="member-settings-session"><span className="member-settings-pending">{pendingMemberConfigText(target)}</span></div>}</>}
      </div>
      <footer className="member-settings-footer">
      <div className="member-settings-remove">
      <Button ref={removeRef} color="red" variant="light" size="sm" title={choices.length === 0 ? "至少保留一位成员" : "移除成员"} loading={busy} disabled={removalBlocked} onClick={() => void execute({ kind: "member.remove", participantId: target!.id })}>移除</Button>
      {removalHint && <span className="member-settings-remove-hint" role="status">{removalHint}</span>}
      </div>
      <div className="member-settings-save"><Button variant="default" size="sm" disabled={busy} onClick={onClose}>取消</Button>{profile && <Button size="sm" loading={busy} disabled={!impact || !profile.model || !profile.name.trim()} onClick={() => void execute(memberConfigCommand(target!, profile))}>保存配置</Button>}</div>
      </footer>
    </Modal>
    <Modal opened={!!confirmPrimary && !!target} onClose={() => { if (!busy) setConfirmPrimary(undefined); }} title={switchingPrimary ? "切换主 Agent？" : "设为主 Agent？"} size="var(--studio-dialog-confirm)" centered>
      <Stack>
        <Text size="sm">将把 {confirmPrimary?.name} 设为当前会话的主 Agent，后续请求由该成员协调。</Text>
        <Group justify="flex-end">
          <Button variant="default" disabled={busy} onClick={() => setConfirmPrimary(undefined)}>取消</Button>
          <Button loading={busy} disabled={primaryBusy || !confirmPrimary} onClick={() => { const next = confirmPrimary!; setConfirmPrimary(undefined); void execute({ kind: "primary.set", targetParticipantId: next.id, expectedPrimaryRevision: conversation.primaryRevision }); }}>{switchingPrimary ? "确认切换" : "确认设为主 Agent"}</Button>
        </Group>
      </Stack>
    </Modal>
  </>;
}
export function MemberActions({ conversation, client, onCommand }: {
    conversation: ConversationView;
    client: StudioApiClient;
    onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
}) {
    const [selected, setSelected] = useState<string>();
    const enabled = conversation.participants.filter(p => p.enabled);
    return <><div className="member-roster" role="group" aria-label="会话成员">{enabled.map(member => {
        const isPrimary = member.id === conversation.primaryParticipantId;
        const label = isPrimary ? member.name + " · 主 Agent" : member.name;
        return <Tooltip key={member.id} label={label} position="bottom" withArrow multiline
            classNames={{ tooltip: "member-name-tooltip" }} events={{ hover: true, focus: true, touch: false }} disabled={!!selected}>
            <button type="button" className={isPrimary ? "member-chip is-primary" : "member-chip"}
                aria-label={label} aria-haspopup="dialog" onClick={() => setSelected(member.id)}>
                {memberInitial(member.name)}
            </button>
        </Tooltip>;
    })}</div>
    <MemberSettingsDialog conversation={conversation} client={client} onCommand={onCommand} participantId={selected} onClose={() => setSelected(undefined)}/>
  </>;
}
