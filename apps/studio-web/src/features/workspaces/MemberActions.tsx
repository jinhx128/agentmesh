import { Alert, Button, Checkbox, Modal, Select, Tooltip } from "@mantine/core";
import { useEffect, useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import { SessionPermissionControl } from "./SessionPermissions.js";
import { memberInitial, type MemberChoice } from "./model.js";
import { useToolCatalog } from "./useToolCatalog.js";
import { MemberEditor, type HistoryCapability } from "./NewConversation.js";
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
export function MemberActions({ conversation, client, onCommand }: {
    conversation: ConversationView;
    client: StudioApiClient;
    onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
}) {
    const [selected, setSelected] = useState<string>(), [impact, setImpact] = useState<Impact>(), [error, setError] = useState<string>();
    const [replacement, setReplacement] = useState<string | null>(null), [disposition, setDisposition] = useState<string | null>(null), [redirect, setRedirect] = useState<string | null>(null);
    const { tools } = useToolCatalog(client);
    const [profile, setProfile] = useState<MemberChoice>(), [replaceSession, setReplaceSession] = useState(false), [busy, setBusy] = useState(false);
    const [capability, setCapability] = useState<HistoryCapability>();
    const enabled = conversation.participants.filter(p => p.enabled), target = enabled.find(p => p.id === selected);
    const primaryBusy = conversation.primaryChange?.allowed === false;
    const primaryReason = conversation.primaryChange?.reasons[0];
    const primaryReasonText = primaryReason?.code === "RESULT_UNKNOWN" ? "结果尚待核对，请先到原请求查看执行证据。"
        : primaryReason?.code === "STOP_PENDING" ? "正在停止并核对，请等待关联调用退出。" : "请先完成或取消当前请求，再切换主 Agent。";
    useEffect(() => {
        let live = true;
        setImpact(undefined);
        setError(undefined);
        setReplacement(null);
        setDisposition(null);
        setRedirect(null);
        setReplaceSession(false);
        setCapability(undefined);
        const member = conversation.participants.find(p => p.id === selected);
        setProfile(member?.profile ? { ...member.profile, name: member.name } : undefined);
        return () => { live = false; };
    }, [selected, conversation.id]);
    useEffect(() => {
        let live = true;
        if (selected) {
            void client.getJson<Impact>(`/api/v1/conversations/${encodeURIComponent(conversation.id)}/members/${encodeURIComponent(selected)}/impact?workspaceId=${encodeURIComponent(conversation.workspaceId)}`)
                .then(value => { if (live)
                setImpact(value); }).catch(failure => { if (live)
                setError(conversationErrorMessage(failure, { reading: true })); });
        }
        return () => { live = false; };
    }, [selected, conversation.id, conversation.revision]);
    const execute = async (command: ConversationCommand) => {
        setBusy(true);
        setError(undefined);
        try {
            await onCommand(command, impact?.revision);
            setSelected(undefined);
        }
        catch (failure) {
            setError(conversationErrorMessage(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const choices = enabled.filter(p => p.id !== selected).map(p => ({ value: p.id, label: p.name }));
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
    })}</div>{error && !selected && <ConversationErrorNotice message={error}/>}
    <Modal opened={!!target} onClose={() => setSelected(undefined)} title="成员设置" size="var(--studio-dialog-form)" classNames={{ content: "member-settings-modal", header: "member-settings-header", body: "member-settings-body" }}>
      <div className="member-settings-scroll">
      <div className="member-settings-identity">
        <span className="member-settings-avatar" aria-hidden="true">{target?.name.slice(0, 1)}</span>
        <strong title={target?.name}>{target?.name}</strong>
        {target?.id === conversation.primaryParticipantId ? <span className="member-settings-primary">主 Agent</span> : <Button size="compact-sm" variant="light" disabled={primaryBusy} loading={busy} onClick={() => void execute({ kind: "primary.set", targetParticipantId: target!.id, expectedPrimaryRevision: conversation.primaryRevision })}>设为主 Agent</Button>}
      </div>
      {primaryBusy && <div className="member-primary-busy" role="status"><span>{primaryReasonText}</span>{primaryReason?.messageId && <button type="button" onClick={() => { setSelected(undefined); requestAnimationFrame(() => { const node = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find(node => node.dataset.messageId === primaryReason.messageId); if (node) node.scrollIntoView({ block: "center", behavior: "smooth" }); else setError("原请求在更早消息中，请读取更早消息后查看。"); }); }}>查看原请求</button>}</div>}
      {error && <ConversationErrorNotice message={error}/>}
      {target && <SessionPermissionControl key={target.id} conversation={conversation} member={target} disabled={busy} onCommand={onCommand}/>}
      {profile && <><MemberEditor plain fixedTool member={profile} tools={tools.length ? tools : [{ id: profile.toolId, name: profile.toolId, found: true, supported: true, version: "" }]} client={client} onChange={next => { if (next.model !== profile.model || next.reasoningEffort !== profile.reasoningEffort) setCapability(undefined); setProfile(next); }} showHistoryIsolation={!!target?.historyIsolation} onCapability={setCapability}/>
        <div className="member-settings-session"><Checkbox checked={replaceSession} onChange={event => setReplaceSession(event.currentTarget.checked)} label="允许在当前回合结束后启用新的工具会话" description="旧工具中的记忆可能不保留，聊天记录与访问范围不变。"/></div></>}
      <div className="member-settings-removal">
      <p className="member-settings-status">待处理消息 {impact?.pendingMessageIds.length ?? "…"} 条 <span aria-hidden="true">·</span> 未结束请求 {(impact?.executionIds?.length ?? 0) + (impact?.coordinationMessageIds?.length ?? 0)} 条</p>
      {impact?.activeOrUnknown && <Alert color="yellow">活动调用或结果尚未核对，暂不能移除。</Alert>}
      {!!impact?.workItemIds.length && <Alert color="yellow">先转交或取消承担的工作，再移除成员。</Alert>}
      {!!((impact?.executionIds?.length ?? 0) + (impact?.coordinationMessageIds?.length ?? 0)) && <Alert color="yellow">先在原消息旁取消或完成该成员参与的请求，再移除成员。</Alert>}
      {target?.id === conversation.primaryParticipantId && choices.length > 1 && <Select label="接替主 Agent" value={replacement} onChange={setReplacement} data={choices}/>}
      {!!impact?.pendingMessageIds.length && <><Select label="如何处理待处理消息" value={disposition} onChange={setDisposition} data={[{ value: "cancel", label: "取消并保留记录" }, { value: "redirect", label: "明确改投其他成员" }]}/>
        {disposition === "redirect" && <Select label="改投成员" value={redirect} onChange={setRedirect} data={choices}/>}</>}
      </div>
      </div>
      <footer className="member-settings-footer">
      <Button color="red" variant="subtle" size="sm" title={choices.length === 0 ? "至少保留一位成员" : "移除成员，保留历史"} leftSection={<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7m4-7v7"/></svg>} loading={busy} disabled={!impact || impact.activeOrUnknown || !!impact.workItemIds.length || !!impact.executionIds?.length || !!impact.coordinationMessageIds?.length || choices.length === 0 || (!!impact.pendingMessageIds.length && (!disposition || disposition === "redirect" && !redirect)) || (target?.id === conversation.primaryParticipantId && (primaryBusy || choices.length > 1 && !replacement))} onClick={() => void execute({ kind: "member.remove", participantId: target!.id,
            ...(replacement ? { replacementParticipantId: replacement } : {}), ...(disposition === "cancel" ? { pendingMessages: { kind: "cancel" } } : disposition === "redirect" && redirect ? { pendingMessages: { kind: "redirect", participantId: redirect } } : {}) })}>移除成员，保留历史</Button>
      <div className="member-settings-save"><Button variant="default" size="sm" disabled={busy} onClick={() => setSelected(undefined)}>取消</Button>{profile && <Button size="sm" loading={busy} disabled={!impact || !profile.model || !!target?.historyIsolation && capability?.state !== "verified"} onClick={() => void execute({ kind: "member.config", participantId: target!.id, expectedEpoch: target!.sessionEpoch, replaceSession, profile: { toolId: profile.toolId, model: profile.model, reasoningEffort: profile.reasoningEffort } })}>保存配置</Button>}</div>
      </footer>
    </Modal>
  </>;
}
