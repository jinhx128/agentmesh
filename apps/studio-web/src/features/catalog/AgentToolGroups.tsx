import {
  Badge,
  Button,
  Card,
  Group,
  Stack,
  Tabs,
  Text,
} from "@mantine/core";
import { useState, type ReactElement } from "react";
import { AGENT_TOOLS, type AgentEditableSummary } from "../agents/AgentLifecyclePanel.js";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { workflowStageLabel } from "../../app/stages.js";
import type { StudioAgentSummary } from "../../api/agents.js";
import type { StudioCatalogAgent } from "../../api/catalog.js";
import { EmptyCatalogRow } from "./CatalogParts.js";
import {
  agentDisplayName,
  agentToolModelLabel,
  agentStatusLabel,
  selectRelativeTab,
} from "./catalog-helpers.js";

interface AgentToolGroupControls {
  lifecycleAgents: Map<string, StudioAgentSummary>;
  busyAction: string | null;
  onAgentAction: (action: "delete" | "enable" | "disable", agentId: string) => Promise<void>;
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
  const [selectedTool, setSelectedTool] = useState(groups[0]?.tool ?? "");
  const firstGroup = groups[0];
  if (!firstGroup) {
    return <EmptyCatalogRow label={t("noAgents")} />;
  }
  const selectedGroup = groups.find((group) => group.tool === selectedTool) ?? firstGroup;

  return (
    <Tabs
      data-studio-section="agent-tool-groups"
      value={selectedGroup.tool}
      onChange={(value) => setSelectedTool(groups.some((group) => group.tool === value) ? value ?? firstGroup.tool : firstGroup.tool)}
      keepMounted={false}
    >
      <Tabs.List aria-label={t("tool")} className="settings-tab-list is-compact">
        {groups.map((group) => (
          <Tabs.Tab
            value={group.tool}
            data-agent-tool={group.tool}
            key={group.tool}
            onKeyDown={(event) => selectRelativeTab(event, groups.map((item) => item.tool), group.tool, setSelectedTool)}
          >
            {group.tool} · {group.agents.length}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {groups.map((group) => (
        <Tabs.Panel value={group.tool} pt="sm" key={group.tool}>
          {group.agents.length === 0 ? (
            <EmptyCatalogRow label={t("noAgents")} />
          ) : (
            <div className="settings-resource-list">
              {group.agents.map((agent) => renderAgent(agent, controls ? {
                busyAction: controls.busyAction,
                lifecycleAgent: controls.lifecycleAgents.get(agent.id),
                onAgentAction: controls.onAgentAction,
                onAgentEdit: controls.onAgentEdit,
              } : undefined, t))}
            </div>
          )}
        </Tabs.Panel>
      ))}
    </Tabs>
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
  return Array.from(groups.entries()).map(([tool, groupAgents]) => ({
    tool,
    agents: groupAgents,
  }));
}

interface AgentLifecycleCardControls {
  lifecycleAgent?: StudioAgentSummary;
  busyAction: string | null;
  onAgentAction: (action: "delete" | "enable" | "disable", agentId: string) => Promise<void>;
  onAgentEdit: (agent: AgentEditableSummary) => void;
}

function renderAgent(
  agent: StudioCatalogAgent,
  controls: AgentLifecycleCardControls | undefined,
  t: (key: StudioCopyKey) => string,
): ReactElement {
  const lifecycleAgent = controls?.lifecycleAgent;
  const editableAgent: AgentEditableSummary = lifecycleAgent
    ? {
        ...agent,
        ...lifecycleAgent,
      }
    : agent;
  const disabled = lifecycleAgent?.disabled ?? agent.disabled ?? false;
  const status = lifecycleAgent?.status ?? agent.status ?? (disabled ? "disabled" : undefined);
  const displayName = agentDisplayName(editableAgent);
  const details = agentToolModelLabel(editableAgent);

  return (
    <Card className="studio-resource-card" key={agent.id} withBorder radius="md" p="md">
      <Group className="studio-resource-card-layout" justify="space-between" align="flex-start" gap="md" wrap="nowrap">
        <Stack className="studio-resource-card-main" gap={3} miw={0}>
          <Text fw={800} truncate="end">{displayName}</Text>
          <Text size="sm" c="dimmed">{details}</Text>
          <Text size="sm">{editableAgent.capabilities.map(workflowStageLabel).join(", ") || "no capabilities"}</Text>
        </Stack>
        <Stack className="studio-resource-card-actions" gap="xs" align="flex-end">
          <Group gap={4} justify="flex-end">
            {status ? <Badge size="sm" color={status === "disabled" ? "gray" : "green"}>{agentStatusLabel(status, t)}</Badge> : null}
          </Group>
          {controls ? (
            <Group gap="xs" justify="flex-end">
              <Button
                size="xs"
                variant="light"
                type="button"
                data-agent-action="edit"
                disabled={controls.busyAction !== null}
                onClick={() => controls.onAgentEdit(editableAgent)}
              >
                {t("edit")}
              </Button>
              <Button
                size="xs"
                variant="light"
                type="button"
                data-agent-action={disabled ? "enable" : "disable"}
                disabled={controls.busyAction !== null}
                onClick={() => void controls.onAgentAction(disabled ? "enable" : "disable", agent.id)}
              >
                {disabled ? t("reEnable") : t("disable")}
              </Button>
              <Button
                size="xs"
                color="red"
                variant="light"
                type="button"
                data-agent-action="delete"
                disabled={controls.busyAction !== null}
                onClick={() => void controls.onAgentAction("delete", agent.id)}
              >
                {t("delete")}
              </Button>
            </Group>
          ) : null}
        </Stack>
      </Group>
    </Card>
  );
}
