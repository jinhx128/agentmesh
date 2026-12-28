import { Alert, Button, Group, Loader, Modal, Popover, Text, TextInput } from "@mantine/core";
import { useEffect, useState } from "react";
import type { StudioAgentSummary } from "../../api/agents.js";
import { loadStudioAgents } from "../../api/agents.js";
import { normalizeStudioApiError, type StudioApiClient } from "../../api/client.js";
import type { ToolOption } from "./model.js";
import { HelpHint } from "./HelpHint.js";
import { contextLevelForAdapter, contextLevelLabel } from "../agents/context-level.js";
import { ChevronIcon } from "./WorkspaceIcons.js";

type Mode = "add" | "invite" | "fill-menu";
type LoadState = { status: "loading" } | { status: "ready"; agents: StudioAgentSummary[] } | { status: "error"; message: string };

function agentIssue(agent: StudioAgentSummary, tools: ToolOption[]): string | undefined {
  if (!agent.model?.trim()) return "未配置模型";
  const tool = tools.find(item => item.id === agent.adapter);
  if (!tool?.found || !tool.supported) return "当前 CLI 不可用";
  return undefined;
}

/** A preset is only a convenient way to fill an independent member snapshot. */
export function MemberSourcePicker({ client, tools, mode = "add", pickedPreset, disabled = false, onPick, onManual, onManageAgents, onConfirmManageChange }: {
  client: StudioApiClient;
  tools: ToolOption[];
  mode?: Mode;
  /** The preset most recently used to fill the invite form; shown only as a separate receipt. */
  pickedPreset?: StudioAgentSummary;
  disabled?: boolean;
  onPick: (agent: StudioAgentSummary) => void;
  onManual?: () => void;
  onManageAgents?: () => void;
  onConfirmManageChange?: (opened: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [inspected, setInspected] = useState<{ id: string; pinned: boolean }>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [confirmManage, setConfirmManage] = useState(false);
  useEffect(() => { onConfirmManageChange?.(confirmManage); }, [confirmManage, onConfirmManageChange]);
  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    void loadStudioAgents(client).then(result => { if (live) setState({ status: "ready", agents: result.agents }); })
      .catch(failure => { if (live) setState({ status: "error", message: normalizeStudioApiError(failure).message }); });
    return () => { live = false; };
  }, [client, retry]);
  const agents = state.status === "ready" ? state.agents : [];
  const keyword = query.trim().toLowerCase();
  const filtered = agents.filter(agent => !keyword || [agent.label, agent.id, agent.adapter, agent.model ?? ""].some(value => value.toLowerCase().includes(keyword)));
  const menuMode = mode === "invite" || mode === "fill-menu";
  const toolName = (agent: StudioAgentSummary) => tools.find(tool => tool.id === agent.adapter)?.name ?? agent.adapter;

  const pick = (agent: StudioAgentSummary) => {
    if (disabled) return;
    setInspected(undefined);
    setPickerOpen(false);
    onPick(agent);
  };

  const options = <>
    {state.status === "loading" && <div className={menuMode ? "member-preset-picker-state" : "member-source-state"}><Loader size="xs"/> 正在读取预设…</div>}
    {state.status === "error" && <Alert color="red" py="xs"><div className="member-source-error"><span>读取预设失败：{state.message}</span><button type="button" onClick={() => setRetry(value => value + 1)}>重试</button></div></Alert>}
    {state.status === "ready" && !agents.length && (menuMode
      ? <div className="member-preset-picker-state">暂无可用预设，可以直接填写成员信息。</div>
      : <div className="member-source-empty"><strong>暂无预设</strong><span>可以手动填写成员信息。</span></div>)}
    {state.status === "ready" && agents.length > 0 && !filtered.length && <div className={menuMode ? "member-preset-picker-state" : "member-source-state"}>没有匹配的预设。</div>}
    {state.status === "ready" && filtered.length > 0 && <div className="member-source-list" role="list" aria-label="预设">
      {filtered.map(agent => {
        const issue = agentIssue(agent, tools), name = toolName(agent);
        const open = inspected?.id === agent.id, action = mode === "add" ? "添加" : "填入";
        return <Popover key={agent.id} opened={open} onChange={next => { if (!next) setInspected(current => current?.id === agent.id ? undefined : current); }} position="left-start" withArrow shadow="md" width={300} withinPortal>
          <Popover.Target>
            <div className={`member-source-card is-action-card${issue || disabled ? " is-disabled" : ""}${open ? " is-inspected" : ""}`} role="group" tabIndex={0} aria-label={`${agent.label} 的配置详情`}
              onMouseEnter={() => setInspected(current => current?.id === agent.id && current.pinned ? current : { id: agent.id, pinned: false })}
              onMouseLeave={() => setInspected(current => current?.id === agent.id && !current.pinned ? undefined : current)}
              onFocus={() => setInspected(current => current?.id === agent.id && current.pinned ? current : { id: agent.id, pinned: false })}
              onBlur={() => setInspected(current => current?.id === agent.id && !current.pinned ? undefined : current)}
              onClick={() => setInspected(current => current?.id === agent.id && current.pinned ? undefined : { id: agent.id, pinned: true })}
              onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setInspected(current => current?.id === agent.id && current.pinned ? undefined : { id: agent.id, pinned: true }); } }}>
              <span className="member-source-copy">
                <span className="member-source-name">{agent.label}</span>
                <span className="member-source-meta">{name}{agent.model ? ` · ${agent.model}` : ""}</span>
              </span>
              {issue && <span className="member-source-reason" title={issue}>{issue}</span>}
              <button type="button" className="member-source-action-button" disabled={!!issue || disabled} onClick={event => { event.stopPropagation(); pick(agent); }}>{action}</button>
            </div>
          </Popover.Target>
          <Popover.Dropdown className="member-preset-detail" data-member-config-dropdown>
            <div className="member-preset-detail-head"><strong>{agent.label}</strong></div>
            <dl>
              <div><dt>CLI</dt><dd>{name}{name !== agent.adapter ? ` · ${agent.adapter}` : ""}</dd></div>
              <div><dt>模型</dt><dd>{agent.model || "未配置"}</dd></div>
              <div><dt>思考强度</dt><dd>{agent.reasoning_effort || "none"}</dd></div>
              <div><dt>上下文加载</dt><dd>{contextLevelLabel(contextLevelForAdapter(agent.context_level, agent.adapter, "conversation"))}</dd></div>
              {!!agent.env?.length && <div><dt>环境变量</dt><dd>{agent.env.length} 项</dd></div>}
            </dl>
            {issue && <div className="member-preset-detail-issue">{issue}</div>}
          </Popover.Dropdown>
        </Popover>;
      })}
    </div>}
  </>;

  if (mode === "invite") return <div className="member-preset-picker">
    <div className="member-preset-picker-bar">
      <span className="member-preset-picker-copy"><strong>从预设填充</strong><HelpHint title="从预设填充" width={300} label="只填入当前配置，之后仍可独立修改。"/></span>
      <div className="member-preset-picker-actions">
        <Popover opened={pickerOpen} onChange={setPickerOpen} position="bottom-end" offset={6} withArrow shadow="md" width={380} withinPortal>
          <Popover.Target>
            <Button type="button" size="xs" variant="default" aria-expanded={pickerOpen} rightSection={<ChevronIcon size={12} open={pickerOpen}/>} onClick={() => setPickerOpen(value => !value)}>选择预设</Button>
          </Popover.Target>
          <Popover.Dropdown className="invite-member-preset-menu" data-member-config-dropdown>
            <div className="member-source-toolbar"><TextInput aria-label="搜索预设" placeholder="搜索名称、模型或 CLI" value={query} onChange={event => setQuery(event.currentTarget.value)} autoFocus/></div>
            {options}
          </Popover.Dropdown>
        </Popover>
        {onManageAgents && <button type="button" className="member-source-manage" onClick={() => setConfirmManage(true)}>管理 Agent</button>}
      </div>
    </div>
    {pickedPreset && <div className="invite-member-preset-echo" role="status">
      <span className="invite-member-preset-echo-mark" aria-hidden="true">✓</span>
      <span className="invite-member-preset-echo-copy">
        <strong>已填入「{pickedPreset.label}」</strong>
        <small>{toolName(pickedPreset)}{pickedPreset.model ? ` · ${pickedPreset.model}` : ""} · 可继续修改，不会改动预设</small>
      </span>
      <button type="button" onClick={() => setPickerOpen(true)}>更换</button>
    </div>}
    <ManageAgentsConfirmDialog opened={confirmManage} onClose={() => setConfirmManage(false)} onConfirm={() => { setConfirmManage(false); onManageAgents?.(); }}/>
  </div>;

  if (mode === "fill-menu") return <Popover opened={pickerOpen} onChange={setPickerOpen} position="bottom-end" offset={6} withArrow shadow="md" width={380} withinPortal>
    <Popover.Target>
      <button type="button" className="new-conversation-fill-preset member-preset-fill-trigger" disabled={disabled} aria-expanded={pickerOpen} onClick={() => setPickerOpen(value => !value)}>
        从预设填充<ChevronIcon size={12} open={pickerOpen}/>
      </button>
    </Popover.Target>
    <Popover.Dropdown className="invite-member-preset-menu member-preset-fill-menu" data-member-config-dropdown>
      <div className="member-source-toolbar"><TextInput aria-label="搜索预设" placeholder="搜索名称、模型或 CLI" value={query} onChange={event => setQuery(event.currentTarget.value)} autoFocus/></div>
      {options}
    </Popover.Dropdown>
  </Popover>;

  return <div className="member-source-picker">
    <div className="member-source-toolbar">
      <TextInput aria-label="搜索预设" placeholder="搜索名称、模型或 CLI" value={query} onChange={event => setQuery(event.currentTarget.value)} autoFocus/>
      {onManageAgents && <button type="button" className="member-source-manage" onClick={() => setConfirmManage(true)}>管理 Agent</button>}
    </div>
    <div className="member-source-group-head">
      <span>从预设快速添加<HelpHint title="从预设快速添加" width={300}
        label="点击“添加”即可创建独立成员，可重复使用同一预设；成员之后独立编辑，不随预设变化。"/></span>
    </div>
    {options}
    {onManual && <div className="member-source-manual">
      <button type="button" onClick={onManual}>＋ 手动填写成员信息</button>
    </div>}
    <ManageAgentsConfirmDialog opened={confirmManage} onClose={() => setConfirmManage(false)} onConfirm={() => { setConfirmManage(false); onManageAgents?.(); }}/>
  </div>;
}

export function ManageAgentsConfirmDialog({ opened, onClose, onConfirm }: { opened: boolean; onClose: () => void; onConfirm: () => void }) {
  return <Modal opened={opened} onClose={onClose} title="前往管理 Agent？" centered zIndex={300} size="var(--studio-dialog-confirm)">
    <Text size="sm">确认后将离开当前页面，跳转到「设置 → Agents」管理 Agent 预设。当前未保存的填写内容不会保留。</Text>
    <Group justify="flex-end" mt="lg">
      <Button variant="default" onClick={onClose}>取消</Button>
      <Button onClick={onConfirm}>前往管理 Agent</Button>
    </Group>
  </Modal>;
}
