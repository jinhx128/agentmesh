import { Alert, Button, Group, NumberInput, Select, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { defaultMemberName, type MemberChoice, type ToolModels, type ToolOption, type WorkspaceMeta } from "./model.js";

export function NewConversation({ tools, client, busy, error, workspaces, workspaceId, onWorkspace, onCreate }: {
  tools: ToolOption[];
  client: StudioApiClient;
  busy: boolean;
  error?: string;
  workspaces: WorkspaceMeta[];
  workspaceId?: string;
  onWorkspace: (workspaceId: string) => void;
  onCreate: (title: string, members: MemberChoice[], primary: number, initialText: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(""), [count, setCount] = useState(1), [primary, setPrimary] = useState("0"), [members, setMembers] = useState<MemberChoice[]>([]);
  const [prompt, setPrompt] = useState(""), [showConfig, setShowConfig] = useState(false), [localError, setLocalError] = useState<string>(), [composing, setComposing] = useState(false);
  useEffect(() => {
    const first = tools.find(tool => tool.found)?.id;
    if (!first) return;
    setMembers(current => current.map(member => member.toolId ? member : { ...member, toolId: first }));
  }, [tools]);
  const resize = (value: string | number) => {
    const length = Math.max(1, Math.min(32, Number(value) || 1)); setCount(length);
    setMembers(current => Array.from({ length }, (_, index) => current[index] ?? { name: String.fromCharCode(65 + index), responsibility: "协作成员", toolId: tools.find(tool => tool.found)?.id ?? "", model: "", reasoningEffort: "none", nameCustomized: false }));
    if (Number(primary) >= length) setPrimary("0");
  };
  const addMember = () => {
    if (!members.length) resize(1);
    setShowConfig(true); setLocalError(undefined);
  };
  const membersReady = members.length > 0 && members.every(member => member.name.trim() && member.toolId && member.model) && new Set(members.map(member => member.name.trim())).size === members.length;
  const send = async () => {
    setLocalError(undefined);
    if (!workspaceId) { setLocalError("发送前请先选择工作空间。"); return; }
    if (!membersReady) { setLocalError("发送前请先添加成员，并选择可用的工具与模型。"); setShowConfig(true); return; }
    if (!prompt.trim()) { setLocalError("请输入要让成员处理的内容。"); return; }
    const generatedTitle = title.trim() || prompt.trim().split(/\r?\n/, 1)[0].slice(0, 60) || "新会话";
    try { await onCreate(generatedTitle, members, Number(primary), prompt.trim()); }
    catch (failure) { setLocalError(failure instanceof Error ? failure.message : String(failure)); }
  };
  return <section className="new-conversation-page">
    <header className="new-conversation-page-header"><div><Title order={2}>新会话</Title><Text size="xs" c="dimmed">{workspaces.find(workspace => workspace.id === workspaceId)?.label ?? "未选择工作空间"} / 等待输入</Text></div></header>
    <div className="new-conversation-center">
      <div className="new-conversation-mark" aria-hidden="true">＋</div>
      <Title order={1}>你想让成员做什么？</Title>
      <Text c="dimmed">直接描述需求。发送前再确认工作空间、成员与模型。</Text>
    </div>
    <div className="new-conversation-input-wrap">
      {(localError || error) && <Alert color="orange" title="发送前需要补充信息"><Group justify="space-between" align="center" wrap="wrap"><Text size="sm">{localError ?? error}</Text><Group gap="xs">{!workspaceId && <Text size="xs">请先在左侧打开工作空间。</Text>}{!membersReady && <Button size="compact-xs" variant="light" onClick={addMember}>配置成员</Button>}</Group></Group></Alert>}
      <div className="new-conversation-context">
        <Select aria-label="工作空间" value={workspaceId || null} placeholder="选择工作空间" data={workspaces.map(workspace => ({ value: workspace.id, label: workspace.label }))} onChange={value => value && onWorkspace(value)} leftSection="▱" />
        <button type="button" className={`new-conversation-context-chip ${membersReady ? "" : "is-missing"}`} onClick={addMember}><span>◉</span>{members.length ? members.map(member => member.name).join("、") : "添加成员"}<span>⌄</span></button>
      </div>
      <Textarea aria-label="新会话输入" placeholder="随心输入要交办的内容…" autosize minRows={2} maxRows={8} value={prompt} onChange={event => { setPrompt(event.currentTarget.value); setLocalError(undefined); }} onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !composing && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) { event.preventDefault(); void send(); } }}/>
      <Group className="new-conversation-actions" justify="space-between" align="center"><Button variant="subtle" size="compact-sm" onClick={() => { setShowConfig(value => !value); setLocalError(undefined); }}>＋ {showConfig ? "收起配置" : "成员与模型"}</Button><Text size="xs" c="dimmed">Enter 发送 · Shift+Enter 换行</Text><Button leftSection="↑" loading={busy} disabled={!prompt.trim() || busy} onClick={() => void send()}>发送</Button></Group>
      {showConfig && <div className="new-conversation-config"><Group justify="space-between" className="new-conversation-config-header"><div><Text fw={650}>成员与模型</Text><Text size="xs" c="dimmed">配置完成后回到输入框发送首条消息</Text></div><Button size="compact-xs" variant="subtle" aria-label="收起成员配置" onClick={() => setShowConfig(false)}>收起</Button></Group><div className="new-conversation-config-body"><div className="new-conversation-config-basics"><TextInput label="会话名称（可选）" placeholder="默认使用首行内容" value={title} onChange={event => setTitle(event.currentTarget.value)}/><Group align="end"><Select label="开始方式" value={count === 1 ? "single" : "team"} data={[{ value: "single", label: "单人" }, { value: "team", label: "团队" }]} onChange={value => resize(value === "team" ? Math.max(2, members.length) : 1)} />{count > 1 && <NumberInput label="成员人数" min={2} max={32} value={count} onChange={resize} />}</Group></div><div className="new-conversation-config-members">{members.length ? members.map((member, index) => <MemberEditor key={index} member={member} tools={tools} client={client} onChange={next => setMembers(current => current.map((value, memberIndex) => memberIndex === index ? next : value))}/>) : <Button variant="light" onClick={addMember}>＋ 添加第一位成员</Button>}</div><Select className="new-conversation-primary" label="主 Agent" value={primary} data={members.map((member, index) => ({ value: String(index), label: member.name || `成员 ${index + 1}` }))} onChange={value => setPrimary(value ?? "0")}/>{!tools.some(tool => tool.found) && <Alert color="orange">未检测到可用工具。请先安装并登录受支持的 provider CLI。</Alert>}</div></div>}
    </div>
  </section>;
}

export function MemberEditor({ member, tools, client, onChange, fixedTool = false }: { member: MemberChoice; tools: ToolOption[]; client: StudioApiClient; onChange: (member: MemberChoice) => void; fixedTool?: boolean }) {
  const [catalog, setCatalog] = useState<ToolModels>(), [error, setError] = useState<string>();
  const [capability, setCapability] = useState<{ state: string; code?: string }>(), [probeVersion, setProbeVersion] = useState(0);
  const profileRoute = `/api/v1/agents/tools/${encodeURIComponent(member.toolId)}`;
  const toolLabel = (toolId: string) => tools.find(tool => tool.id === toolId)?.name ?? toolId;
  const updateProfile = (next: MemberChoice) => {
    if (!next.nameCustomized) next = { ...next, name: next.model ? defaultMemberName(toolLabel(next.toolId), next.model, next.reasoningEffort) : toolLabel(next.toolId) };
    onChange(next);
  };
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined; setCapability(undefined);
    const refresh = () => { if (member.toolId && member.model) void client.getJson<{ state: string; code?: string }>(`${profileRoute}/capability?model=${encodeURIComponent(member.model)}&reasoningEffort=${encodeURIComponent(member.reasoningEffort)}`).then(value => { if (live) { setCapability(value); if (value.state === "running") timer = setTimeout(refresh, 3000); } }).catch(() => { if (live) setCapability({ state: "unverified" }); }); };
    refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [client, member.toolId, member.model, member.reasoningEffort, probeVersion]);
  useEffect(() => {
    let active = true; setCatalog(undefined); setError(undefined);
    if (member.toolId) void client.getJson<ToolModels>(`/api/v1/agents/tools/${encodeURIComponent(member.toolId)}`).then(value => { if (active) setCatalog(value); }).catch(() => { if (active) setError("模型目录暂不可用，请刷新工具或重新选择。"); });
    return () => { active = false; };
  }, [client, member.toolId]);
  return <Stack gap="xs" p="sm" style={{ border: "1px solid var(--mantine-color-gray-3)", borderRadius: 8 }}>
    <Group grow><TextInput label="成员名称" disabled={fixedTool} value={member.name} onChange={event => onChange({ ...member, name: event.currentTarget.value, nameCustomized: true })} />
      <TextInput label="职责" disabled={fixedTool} value={member.responsibility} onChange={event => onChange({ ...member, responsibility: event.currentTarget.value })} /></Group>
    <Select label="CLI 工具" disabled={fixedTool} value={member.toolId || null} data={tools.map(tool => ({ value: tool.id, label: `${tool.name}${tool.found ? "" : "（未安装）"}`, disabled: !tool.found }))} onChange={value => updateProfile({ ...member, toolId: value ?? "", model: "", reasoningEffort: "none" })} />
    <Group grow><Select label="模型" searchable value={member.model || null} data={catalog?.models ?? []} placeholder={catalog ? "选择已发现的模型" : "读取模型目录…"} disabled={!catalog?.models.length} onChange={value => updateProfile({ ...member, model: value ?? "" })} />
      <Select label="思考强度 / CLI effort" value={member.reasoningEffort} data={(catalog?.reasoningEfforts ?? ["none"]).map(value => ({ value, label: value === "none" ? "工具默认" : value }))} onChange={value => updateProfile({ ...member, reasoningEffort: value ?? "none" })} /></Group>
    {(error || catalog?.diagnostic) && <Alert color="orange">{error ?? catalog?.diagnostic}</Alert>}
    {catalog?.reasoningEfforts.length === 1 && <Text size="xs" c="dimmed">该工具当前未提供可验证的强度选项，使用工具默认。</Text>}
    {!!member.model && <><Text size="xs" c={capability?.state === "verified" ? "green" : "dimmed"}>会话隔离：{capability?.state === "verified" ? "已验证" : capability?.state === "running" ? "验证中" : "未验证，部分历史邀请保持禁用"}{capability?.code ? `（${capability.code}）` : ""}</Text>
      <Button size="xs" variant="light" disabled={capability?.state === "running" || capability?.state === "verified"} onClick={() => {
        void client.postJson<{ state: string; code?: string }>(`${profileRoute}/probe`, { toolId: member.toolId, model: member.model, reasoningEffort: member.reasoningEffort }).then(value => { setCapability(value); setProbeVersion(v => v + 1); }).catch(failure => setError(String(failure)));
      }}>验证此工具配置（最多5次文本调用）</Button></>}
  </Stack>;
}
