import { Button, Group, Menu } from "@mantine/core";
import type { ReactElement } from "react";
import { AGENT_TOOLS, modelOptionLabel, type AgentEditableSummary } from "../agents/AgentLifecyclePanel.js";
import { contextLevelLabel } from "../agents/context-level.js";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import type { StudioAgentSummary } from "../../api/agents.js";
import type { StudioCatalogAgent } from "../../api/catalog.js";
import { TrashIcon } from "../workspaces/WorkspaceIcons.js";
import { EmptyCatalogRow } from "./CatalogParts.js";
import { agentDisplayName } from "./catalog-helpers.js";

interface AgentToolGroupControls {
  lifecycleAgents: Map<string, StudioAgentSummary>;
  busyAction: string | null;
  onAgentAction: (action: "delete", agentId: string) => Promise<void>;
  onAgentEdit: (agent: AgentEditableSummary) => void;
}

export function AgentToolGroups({
  agents,
  controls,
}: {
  agents: StudioCatalogAgent[];
  controls?: AgentToolGroupControls;
}): ReactElement {
  const { t } = useStudioCopy();
  const groups = agentToolGroups(agents);
  if (groups.length === 0) {
    return <EmptyCatalogRow label={t("noAgents")} />;
  }

  return (
    <div className="settings-resource-grouped" data-studio-section="agent-tool-groups">
      {groups.map((group) => (
        <section className="settings-resource-group" data-agent-tool={group.tool} key={group.tool}>
          <div className="settings-resource-group-heading">
            <h3>{agentToolLabel(group.tool)}</h3>
            <span>{group.agents.length}</span>
          </div>
          <div className="settings-resource-list">
            {group.agents.length === 0
              ? <div className="settings-resource-row is-empty"><span className="settings-resource-row-meta">暂未创建 Agent，点击右上角「创建 Agent」添加。</span></div>
              : group.agents.map((agent) => renderAgent(agent, controls ? {
                busyAction: controls.busyAction,
                lifecycleAgent: controls.lifecycleAgents.get(agent.id),
                onAgentAction: controls.onAgentAction,
                onAgentEdit: controls.onAgentEdit,
              } : undefined, t))}
          </div>
        </section>
      ))}
    </div>
  );
}

function agentToolGroups(agents: StudioCatalogAgent[]): Array<{
  tool: string;
  agents: StudioCatalogAgent[];
}> {
  const groups = new Map<string, StudioCatalogAgent[]>(
    AGENT_TOOLS.map((tool) => [tool.id, []]),
  );
  for (const agent of agents) {
    const tool = agent.adapter || "unknown";
    const currentAgents = groups.get(tool);
    if (currentAgents) {
      currentAgents.push(agent);
    } else {
      groups.set(tool, [agent]);
    }
  }
  return Array.from(groups.entries()).map(([tool, groupAgents]) => ({ tool, agents: groupAgents }));
}

function agentToolLabel(tool: string): string {
  return AGENT_TOOLS.find((option) => option.id === tool)?.label ?? tool;
}

interface AgentLifecycleCardControls {
  lifecycleAgent?: StudioAgentSummary;
  busyAction: string | null;
  onAgentAction: (action: "delete", agentId: string) => Promise<void>;
  onAgentEdit: (agent: AgentEditableSummary) => void;
}

function renderAgent(
  agent: StudioCatalogAgent,
  controls: AgentLifecycleCardControls | undefined,
  t: (key: StudioCopyKey) => string,
): ReactElement {
  const lifecycleAgent = controls?.lifecycleAgent;
  const editableAgent: AgentEditableSummary = lifecycleAgent
    ? { ...agent, ...lifecycleAgent }
    : agent;
  const displayName = agentDisplayName(editableAgent);
  const details = agentRowDetails(editableAgent);
  const content = (
    <>
      <span className="settings-resource-row-title">{displayName}</span>
      <span className="settings-resource-row-meta">{details}</span>
    </>
  );

  return (
    <div className="settings-resource-row" data-agent-id={agent.id} key={agent.id}>
      <div className="settings-resource-row-main is-static">
        {content}
      </div>
      {controls ? (
        <Group className="settings-resource-row-actions" gap={4} wrap="nowrap">
          <Button
            size="compact-xs"
            variant="subtle"
            type="button"
            data-agent-action="edit"
            disabled={controls.busyAction !== null}
            onClick={() => controls.onAgentEdit(editableAgent)}
          >
            {t("edit")}
          </Button>
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <button
                type="button"
                className="settings-resource-more"
                aria-label={`${displayName} 更多操作`}
                title="更多操作"
                disabled={controls.busyAction !== null}
              >
                ⋯
              </button>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                color="red"
                data-agent-action="delete"
                disabled={controls.busyAction !== null}
                leftSection={<TrashIcon size={14}/>}
                onClick={() => void controls.onAgentAction("delete", agent.id)}
              >
                {t("delete")}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </Group>
      ) : null}
    </div>
  );
}

function agentRowDetails(agent: AgentEditableSummary): string {
  const model = agent.model?.trim()
    ? modelOptionLabel(agent.model)
    : "未设置模型";
  const reasoning = !agent.reasoning_effort || agent.reasoning_effort === "none"
    ? "工具默认"
    : agent.reasoning_effort;
  const context = contextLevelLabel(agent.context_level ?? "skills");
  return `模型 ${model} · 推理 ${reasoning} · ${context}`;
}
