import { Alert, Button, Group, Modal, NumberInput, Select, Stack, Text, TextInput } from "@mantine/core";
import { useEffect, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import { defaultMemberName, type MemberChoice, type ToolModels, type ToolOption } from "./model.js";

export function NewConversation({ opened, tools, client, busy, error, onClose, onCreate }: {
  opened: boolean; tools: ToolOption[]; client: StudioApiClient; busy: boolean; error?: string;
  onClose: () => void; onCreate: (title: string, members: MemberChoice[], primary: number) => void;
}) {
  const [title, setTitle] = useState("新会话"), [count, setCount] = useState<number>(1), [primary, setPrimary] = useState("0");
  const [members, setMembers] = useState<MemberChoice[]>([]);
  useEffect(() => {
    if (!opened) return;
    setTitle("新会话"); setCount(1); setPrimary("0");
    setMembers([{ name: "A", responsibility: "协助处理本会话", toolId: tools.find(tool => tool.found)?.id ?? "", model: "", reasoningEffort: "none", nameCustomized: false }]);
  }, [opened]);
  useEffect(() => {
    const first = tools.find(tool => tool.found)?.id;
    if (opened && first) setMembers(current => current.map(member => member.toolId ? member : { ...member, toolId: first }));
  }, [opened, tools]);
  const resize = (value: string | number) => {
    const length = Math.max(1, Math.min(32, Number(value) || 1)); setCount(length);
    setMembers(current => Array.from({ length }, (_, index) => current[index] ?? { name: String.fromCharCode(65 + index), responsibility: "协作成员", toolId: tools.find(tool => tool.found)?.id ?? "", model: "", reasoningEffort: "none", nameCustomized: false }));
    if (Number(primary) >= length) setPrimary("0");
  };
  const ready = title.trim() && members.length === count && members.every(member => member.name.trim() && member.toolId && member.model) && new Set(members.map(member => member.name.trim())).size === count;
  return <Modal opened={opened} onClose={onClose} title="新建会话" size="lg">
    <Stack>
      <TextInput label="会话名称" value={title} onChange={event => setTitle(event.currentTarget.value)} />
      <Group align="end"><Select label="开始方式" value={count === 1 ? "single" : "team"} data={[{ value: "single", label: "单人" }, { value: "team", label: "团队" }]} onChange={value => resize(value === "team" ? 2 : 1)} />
        {count > 1 && <NumberInput label="成员人数" min={2} max={32} value={count} onChange={resize} />}</Group>
      {!tools.some(tool => tool.found) && <Alert color="orange">未检测到可用工具。请安装并登录 provider CLI，然后刷新工具列表。</Alert>}
      {members.map((member, index) => <MemberEditor key={index} member={member} tools={tools} client={client} onChange={next => setMembers(current => current.map((m, i) => i === index ? next : m))} />)}
      <Select label="主 Agent" value={primary} data={members.map((member, index) => ({ value: String(index), label: member.name || `成员 ${index + 1}` }))} onChange={value => setPrimary(value ?? "0")} />
      <Text size="xs" c="dimmed">无需全局注册 Agent。工具在成员创建后固定；不支持的模型与参数不会提交。</Text>
      {error && <Alert color="red">{error}</Alert>}
      <Button disabled={!ready || busy} loading={busy} onClick={() => onCreate(title.trim(), members, Number(primary))}>开始会话</Button>
    </Stack>
  </Modal>;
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
