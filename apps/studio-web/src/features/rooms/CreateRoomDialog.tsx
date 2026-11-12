import { roomBrowserStorage } from "./storage.js";
import { Alert, Button, Group, Modal, Select, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { useEffect, useState } from "react";
import type { StudioApiClient } from "../../api/client.js";
import type { StudioAgentSummary } from "../../api/agents.js";
import type { RoomCreateInput, RoomWorkspace } from "../../api/rooms.js";

const key = "agentmesh:room:create-draft";
export function CreateRoomDialog({ client, agents, workspaces, onCreated, onClose }: { client: StudioApiClient; agents: StudioAgentSummary[]; workspaces: RoomWorkspace[]; onCreated: (room: { roomId: string; workspace: RoomWorkspace }) => void; onClose: () => void }) {
  const [stored] = useState(() => {
    try {
      const saved = roomBrowserStorage.getItem(key), pending = roomBrowserStorage.getItem(key + ":pending") === "true";
      const draft: RoomCreateInput | null = saved ? JSON.parse(saved) : null;
      if (draft && (typeof draft.idempotencyKey !== "string" || typeof draft.title !== "string" || !Array.isArray(draft.members) || !draft.members.every(m => [m.agentId, m.name, m.responsibility, m.role].every(v => typeof v === "string")))) throw new Error("草稿格式不完整");
      if (pending && !draft) throw new Error("上次创建团队结果未确认且草稿缺失");
      return { draft, pending, error: null };
    } catch { return { draft: null, pending: false, error: "无法读取创建团队草稿和上次提交记录，请恢复浏览器存储后重新打开。当前不会发起新请求。" }; }
  });
  const [draft, setDraft] = useState<RoomCreateInput>(() => {
    if (stored.draft) return stored.draft;
    const agent = agents.find(a => !a.disabled && a.adapter === "claude-code-cli") ?? agents.find(a => !a.disabled);
    return { idempotencyKey: crypto.randomUUID(), title: "", members: [
      { agentId: agent?.id ?? "", name: "主持", role: "coordinator", responsibility: "理解目标、分工、追踪阻塞、汇总成果" },
      { agentId: agent?.id ?? "", name: "研究员", role: "specialist", responsibility: "比较资料与方案，给出依据和局限" },
      { agentId: agent?.id ?? "", name: "复核员", role: "specialist", responsibility: "独立质疑结论、核对来源并复核成果" },
    ] };
  });
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(stored.error), [uncertain, setUncertain] = useState(stored.pending);
  useEffect(() => { if (!stored.error) try { roomBrowserStorage.setItem(key, JSON.stringify(draft)); } catch { setError("无法保存创建团队草稿，请检查浏览器存储"); } }, [draft, stored.error]);
  const updateMember = (index: number, update: Partial<RoomCreateInput["members"][number]>) => setDraft(prior => ({ ...prior, members: prior.members.map((member, i) => i === index ? { ...member, ...update } : update.role === "coordinator" ? { ...member, role: "specialist" } : member) }));
  const create = async () => {
    if (busy || stored.error) return;
    if (!uncertain && draft.members.length < 2) { setError("一个团队至少需要 2 个成员"); return; }
    setBusy(true); setError(null);
    try {
      roomBrowserStorage.setItem(key, JSON.stringify(draft)); roomBrowserStorage.setItem(key + ":pending", "true"); setUncertain(true);
      const result = await client.postJsonWithStatus<{ roomId: string; workspace: RoomWorkspace; error?: string }>("/api/rooms", draft);
      if (!result.ok) { if (result.status < 500) { setUncertain(false); roomBrowserStorage.removeItem(key + ":pending"); } throw new Error(result.payload.error || "创建团队失败"); }
      roomBrowserStorage.removeItem(key); roomBrowserStorage.removeItem(key + ":pending"); onCreated(result.payload);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "结果未确认，请原样重试"); }
    finally { setBusy(false); }
  };
  const disabled = busy || uncertain || !!stored.error;
  return <Modal opened onClose={onClose} title="创建团队" size="var(--studio-dialog-detail)" classNames={{ content: "studio-dialog-detail" }}><Stack gap="sm">
    {error && <Alert color="red">{error}</Alert>}{uncertain && <Alert color="orange">创建团队结果尚未确认。重试会沿用同一请求，不重复创建团队。</Alert>}
    <TextInput label="团队名称" required value={draft.title} disabled={disabled} onChange={e => setDraft({ ...draft, title: e.currentTarget.value })} />
    <Select label="工作区" value={draft.workspaceId ?? "managed"} disabled={disabled} allowDeselect={false} data={[{ value: "managed", label: "新建受管空间（不需要 Git）" }, ...workspaces.map(w => ({ value: w.id, label: w.label || w.path }))]} onChange={value => setDraft({ ...draft, workspaceId: value && value !== "managed" ? value : undefined })} />
    <TextInput label="成果输出目录（可选）" placeholder="留空使用工作区内的 outputs 目录" value={draft.outputPath ?? ""} disabled={disabled} onChange={e => setDraft({ ...draft, outputPath: e.currentTarget.value || undefined })} />
    <Text size="sm">一个团队至少需要 2 个成员。同一个注册 Agent 可加入多次，每个成员拥有独立昵称、职责和回合。创建团队后可在成员管理中验证协作能力。</Text>
    {draft.members.map((member, index) => <Stack key={index} gap="xs" className="room-member-form"><Group grow><TextInput label={`成员 ${index + 1} 昵称`} value={member.name} disabled={disabled} onChange={e => updateMember(index, { name: e.currentTarget.value })} /><Select label={`成员 ${index + 1} 角色`} allowDeselect={false} value={member.role} disabled={disabled} data={[{ value: "coordinator", label: "主持" }, { value: "specialist", label: "专员" }]} onChange={value => updateMember(index, { role: value === "coordinator" ? "coordinator" : "specialist" })} /></Group><Select label={`成员 ${index + 1} Agent`} searchable allowDeselect={false} disabled={disabled} value={member.agentId || null} data={agents.filter(a => !a.disabled).map(a => ({ value: a.id, label: `${a.label} · ${a.model ?? a.adapter}` }))} onChange={value => updateMember(index, { agentId: value ?? "" })} /><Textarea label={`成员 ${index + 1} 职责`} value={member.responsibility} disabled={disabled} onChange={e => updateMember(index, { responsibility: e.currentTarget.value })} />{draft.members.length > 2 && <Button variant="subtle" color="gray" size="compact-xs" disabled={disabled} onClick={() => setDraft({ ...draft, members: draft.members.filter((_, i) => i !== index) })}>移除此成员</Button>}</Stack>)}
    <Group justify="space-between"><Button variant="light" disabled={disabled || draft.members.length >= 32} onClick={() => setDraft({ ...draft, members: [...draft.members, { agentId: draft.members[0]?.agentId ?? "", name: "新成员", role: "specialist", responsibility: "" }] })}>增加成员</Button><Button loading={busy} disabled={!!stored.error || (!uncertain && (draft.members.length < 2 || !draft.title.trim() || draft.members.filter(m => m.role === "coordinator").length !== 1 || draft.members.some(m => !m.agentId || !m.name.trim() || !m.responsibility.trim())))} onClick={() => void create()}>{uncertain ? "重试确认创建团队结果" : "创建团队"}</Button></Group>
  </Stack></Modal>;
}
