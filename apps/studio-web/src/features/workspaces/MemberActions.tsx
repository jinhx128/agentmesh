import { Alert, Button, Modal, Select, Tooltip } from "@mantine/core";
import { useEffect, useRef, useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { SessionPermissionControl } from "./SessionPermissions.js";
import { memberInitial, type MemberChoice } from "./model.js";
import { useToolCatalog } from "./useToolCatalog.js";
import { MemberEditor } from "./NewConversation.js";
import { conversationErrorMessage } from "./errors.js";
import { ConversationErrorNotice } from "./ConversationErrorNotice.js";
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
    return shown ? { ...shown, name: member!.name } : undefined;
}

/** Saving the shown (possibly pending) value is idempotent on the runtime. */
export function memberConfigCommand(member: MemberView, profile: { toolId: string; model: string; reasoningEffort: string }): ConversationCommand {
    return { kind: "member.config", participantId: member.id, expectedEpoch: member.sessionEpoch,
        profile: { toolId: profile.toolId, model: profile.model, reasoningEffort: profile.reasoningEffort } };
}

export function pendingMemberConfigText(member: MemberView | undefined): string | undefined {
    if (!member?.pendingConfig || !member.profile) return undefined;
    const effort = (value: string) => value === "none" ? "工具默认" : value;
    return `已保存待应用：模型 ${member.pendingConfig.profile.model} · 思考强度 ${effort(member.pendingConfig.profile.reasoningEffort)}；当前生效：模型 ${member.profile.model} · 思考强度 ${effort(member.profile.reasoningEffort)}。`;
}

export function MemberSettingsDialog({ conversation, client, onCommand, participantId, intent = "settings", onClose, onLocateMessage }: {
    conversation: ConversationView;
    client: StudioApiClient;
    onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
    participantId?: string;
    intent?: "settings" | "remove";
    onClose: () => void;
    onLocateMessage?: (messageId: string) => boolean;
}) {
    const [impact, setImpact] = useState<Impact>(), [error, setError] = useState<string>();
    const [replacement, setReplacement] = useState<string | null>(null);
    const { tools } = useToolCatalog(client);
    const [profile, setProfile] = useState<MemberChoice>(), [busy, setBusy] = useState(false);
    const removeRef = useRef<HTMLButtonElement>(null);
    const enabled = conversation.participants.filter(p => p.enabled), target = enabled.find(p => p.id === participantId);
    const primaryBusy = conversation.primaryChange?.allowed === false;
    const primaryReason = conversation.primaryChange?.reasons[0];
    const primaryReasonText = primaryReason?.code === "RESULT_UNKNOWN" ? "结果尚待核对，请先到原请求查看执行证据。"
        : primaryReason?.code === "STOP_PENDING" ? "正在停止并核对，请等待关联调用退出。" : "请先完成或取消当前请求，再切换主 Agent。";
    useEffect(() => {
        setImpact(undefined);
        setError(undefined);
        setReplacement(null);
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
    const locate = (messageId: string) => {
        if (onLocateMessage) {
            if (!onLocateMessage(messageId)) setError("原请求在更早消息中，请读取更早消息后查看。");
            return;
        }
        onClose();
        requestAnimationFrame(() => {
            const node = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find(node => node.dataset.messageId === messageId);
            if (node) node.scrollIntoView({ block: "center", behavior: "smooth" }); else setError("原请求在更早消息中，请读取更早消息后查看。");
        });
    };
    const choices = enabled.filter(p => p.id !== participantId).map(p => ({ value: p.id, label: p.name }));
    const activeRequests = (impact?.executionIds?.length ?? 0) + (impact?.coordinationMessageIds?.length ?? 0);
    const pendingMessages = impact?.pendingMessageIds.length ?? 0;
    const removalBlocked = !impact || impact.activeOrUnknown || !!impact.workItemIds.length || activeRequests > 0 || pendingMessages > 0 || choices.length === 0 || (target?.id === conversation.primaryParticipantId && (primaryBusy || choices.length > 1 && !replacement));
    const showRemovalNotes = (target?.id === conversation.primaryParticipantId && choices.length > 1) || !!impact && (impact.activeOrUnknown || !!impact.workItemIds.length || activeRequests > 0 || pendingMessages > 0);
    return <>
    <Modal opened={!!target && !!participantId} onClose={onClose} title="成员设置" size="var(--studio-dialog-form)" classNames={{ content: "member-settings-modal", header: "member-settings-header", body: "member-settings-body" }}>
      <div className="member-settings-scroll">
      <div className="member-settings-identity">
        <span className="member-settings-avatar" aria-hidden="true">{target?.name.slice(0, 1)}</span>
        <strong title={target?.name}>{target?.name}</strong>
        {target?.id === conversation.primaryParticipantId ? <span className="member-settings-primary">主 Agent</span> : <Button size="compact-sm" variant="light" disabled={primaryBusy} loading={busy} onClick={() => void execute({ kind: "primary.set", targetParticipantId: target!.id, expectedPrimaryRevision: conversation.primaryRevision })}>设为主 Agent</Button>}
      </div>
      {primaryBusy && <div className="member-primary-busy" role="status"><span>{primaryReasonText}</span>{primaryReason?.messageId && <button type="button" onClick={() => locate(primaryReason.messageId!)}>查看原请求</button>}</div>}
      {error && <ConversationErrorNotice message={error}/>}
      {target && <SessionPermissionControl key={target.id} conversation={conversation} member={target} disabled={busy} onCommand={onCommand}/>}
      {profile && <><MemberEditor plain fixedTool member={profile} tools={tools.length ? tools : [{ id: profile.toolId, name: profile.toolId, found: true, supported: true, version: "" }]} client={client} onChange={setProfile}/>
        <div className="member-settings-session"><span>保存后从该成员下一条消息开始生效，默认沿用当前工具会话；只有原工具会话无法继续时才会询问是否新建。</span>
          {pendingMemberConfigText(target) && <span className="member-settings-pending">{pendingMemberConfigText(target)}</span>}
        </div></>}
      {showRemovalNotes && <div className="member-settings-removal">
      {impact?.activeOrUnknown && <Alert color="yellow">活动调用或结果尚未核对，暂不能移除。</Alert>}
      {!!impact?.workItemIds.length && <Alert color="yellow">先转交或取消承担的工作，再移除成员。</Alert>}
      {!!activeRequests && <Alert color="yellow">先在原消息旁取消或完成该成员参与的请求，再移除成员。</Alert>}
      {pendingMessages > 0 && <Alert color="yellow">先等该成员处理完待处理消息，再移除成员。</Alert>}
      {target?.id === conversation.primaryParticipantId && choices.length > 1 && <Select label="接替主 Agent" value={replacement} onChange={setReplacement} data={choices}/>}
      </div>}
      </div>
      <footer className="member-settings-footer">
      <Button ref={removeRef} color="red" variant="subtle" size="sm" title={choices.length === 0 ? "至少保留一位成员" : "移除成员"} loading={busy} disabled={removalBlocked} onClick={() => void execute({ kind: "member.remove", participantId: target!.id,
            ...(replacement ? { replacementParticipantId: replacement } : {}) })}>移除</Button>
      <div className="member-settings-save"><Button variant="default" size="sm" disabled={busy} onClick={onClose}>取消</Button>{profile && <Button size="sm" loading={busy} disabled={!impact || !profile.model} onClick={() => void execute(memberConfigCommand(target!, profile))}>保存配置</Button>}</div>
      </footer>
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
