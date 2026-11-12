import { Alert, Badge, Button, Checkbox, Group, Modal, Select, Stack, Text } from "@mantine/core";
import { useEffect, useState } from "react";
import type { ConversationCommand, ConversationView } from "@agentmesh/sdk";
import type { StudioApiClient } from "../../api/client.js";
import type { MemberChoice, ToolOption } from "./model.js";
import { MemberEditor, type HistoryCapability } from "./NewConversation.js";
interface Impact {
    revision: number;
    pendingMessageIds: string[];
    workItemIds: string[];
    executionIds?: string[];
    activeOrUnknown: boolean;
}
export function MemberActions({ conversation, client, onCommand }: {
    conversation: ConversationView;
    client: StudioApiClient;
    onCommand: (command: ConversationCommand, revision?: number) => Promise<void>;
}) {
    const [selected, setSelected] = useState<string>(), [impact, setImpact] = useState<Impact>(), [error, setError] = useState<string>();
    const [replacement, setReplacement] = useState<string | null>(null), [disposition, setDisposition] = useState<string | null>(null), [redirect, setRedirect] = useState<string | null>(null);
    const [profile, setProfile] = useState<MemberChoice>(), [replaceSession, setReplaceSession] = useState(false), [tools, setTools] = useState<ToolOption[]>([]), [busy, setBusy] = useState(false);
    const [capability, setCapability] = useState<HistoryCapability>();
    const enabled = conversation.participants.filter(p => p.enabled), target = enabled.find(p => p.id === selected);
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
        if (selected) {
            void client.getJson<Impact>(`/api/v1/conversations/${encodeURIComponent(conversation.id)}/members/${encodeURIComponent(selected)}/impact?workspaceId=${encodeURIComponent(conversation.workspaceId)}`)
                .then(value => { if (live)
                setImpact(value); }).catch(failure => { if (live)
                setError(String(failure)); });
            void client.getJson<{
                tools: ToolOption[];
            }>("/api/v1/agents/tools").then(value => { if (live)
                setTools(value.tools); }).catch(() => { });
        }
        return () => { live = false; };
    }, [selected, conversation.id]);
    const execute = async (command: ConversationCommand) => {
        setBusy(true);
        setError(undefined);
        try {
            await onCommand(command, impact?.revision);
            setSelected(undefined);
        }
        catch (failure) {
            setError(String(failure).includes("HISTORY_ISOLATION_UNVERIFIED") ? "当前 CLI 版本或配置无法保留原历史权限，请检查工具设置后重试。" : String(failure));
        }
        finally {
            setBusy(false);
        }
    };
    const choices = enabled.filter(p => p.id !== selected).map(p => ({ value: p.id, label: p.name }));
    return <><div className="member-roster" aria-label="会话成员（点击管理，不切换消息）">{enabled.map(member => <button key={member.id} className="member-chip" aria-haspopup="dialog" title={member.name + " · " + (member.profile?.model ?? "成员配置")} onClick={() => setSelected(member.id)}><span className={member.id === conversation.primaryParticipantId ? "member-chip-icon is-primary" : "member-chip-icon"}>{member.name.slice(0, 1)}</span><span>{member.name}</span>{member.id === conversation.primaryParticipantId && <small>主 Agent</small>}</button>)}</div>{error && !selected && <Alert color="red">{error}</Alert>}
    <Modal opened={!!target} onClose={() => setSelected(undefined)} title={`管理成员 ${target?.name ?? ""}`} size="var(--studio-dialog-detail)" classNames={{ content: "studio-dialog-detail" }}><Stack>
      {error && <Alert color="red">{error}</Alert>}
      {target?.id !== conversation.primaryParticipantId && <Button variant="light" onClick={() => void execute({ kind: "primary.set", targetParticipantId: target!.id, expectedPrimaryRevision: conversation.primaryRevision })}>设为主 Agent</Button>}
      {profile && <><MemberEditor fixedTool member={profile} tools={tools.length ? tools : [{ id: profile.toolId, name: profile.toolId, found: true, supported: true, version: "" }]} client={client} onChange={next => { if (next.model !== profile.model || next.reasoningEffort !== profile.reasoningEffort) setCapability(undefined); setProfile(next); }} showHistoryIsolation={!!target?.historyIsolation} onCapability={setCapability}/>
        <Checkbox checked={replaceSession} onChange={event => setReplaceSession(event.currentTarget.checked)} label="允许在当前回合结束后创建新会话绑定；旧工具私有记忆可能不保留，授权范围不扩大"/>
        <Button loading={busy} disabled={!impact || !profile.model || !!target?.historyIsolation && capability?.state !== "verified"} onClick={() => void execute({ kind: "member.config", participantId: target!.id, expectedEpoch: target!.sessionEpoch, replaceSession, profile: { toolId: profile.toolId, model: profile.model, reasoningEffort: profile.reasoningEffort } })}>保存下一回合配置</Button></>}
      <Text size="sm">待处理消息 {impact?.pendingMessageIds.length ?? "…"} 条；未结束请求 {impact?.executionIds?.length ?? 0} 条。</Text>
      {impact?.activeOrUnknown && <Alert color="yellow">活动调用或结果尚未核对，暂不能移除。</Alert>}
      {!!impact?.workItemIds.length && <Alert color="yellow">先转交或取消承担的工作，再移除成员。</Alert>}
      {!!impact?.executionIds?.length && <Alert color="yellow">先在原消息旁取消或完成该成员参与的请求，再移除成员。</Alert>}
      {target?.id === conversation.primaryParticipantId && choices.length > 1 && <Select label="接替主 Agent" value={replacement} onChange={setReplacement} data={choices}/>}
      {!!impact?.pendingMessageIds.length && <><Select label="如何处理待处理消息" value={disposition} onChange={setDisposition} data={[{ value: "cancel", label: "取消并保留记录" }, { value: "redirect", label: "明确改投其他成员" }]}/>
        {disposition === "redirect" && <Select label="改投成员" value={redirect} onChange={setRedirect} data={choices}/>}</>}
      <Button color="red" loading={busy} disabled={!impact || impact.activeOrUnknown || !!impact.workItemIds.length || !!impact.executionIds?.length || choices.length === 0 || (!!impact.pendingMessageIds.length && (!disposition || disposition === "redirect" && !redirect)) || (target?.id === conversation.primaryParticipantId && choices.length > 1 && !replacement)} onClick={() => void execute({ kind: "member.remove", participantId: target!.id,
            ...(replacement ? { replacementParticipantId: replacement } : {}), ...(disposition === "cancel" ? { pendingMessages: { kind: "cancel" } } : disposition === "redirect" && redirect ? { pendingMessages: { kind: "redirect", participantId: redirect } } : {}) })}>移除成员，保留历史</Button>
    </Stack></Modal>
  </>;
}
