import {
  Button,
  Card,
  Group,
  Stack,
  Tabs,
  Text,
} from "@mantine/core";
import { useState, type ReactElement } from "react";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { workflowStageLabel, workflowStageListLabel } from "../../app/stages.js";
import type { StudioCatalogMcpServer, StudioCatalogPreset, StudioCatalogWorkflow } from "../../api/catalog.js";
import { CatalogBadges } from "./CatalogParts.js";
import { selectRelativeTab } from "./catalog-helpers.js";

export function renderMcpServer(server: StudioCatalogMcpServer): ReactElement {
  return (
    <Card className="studio-resource-card" key={server.id} withBorder radius="md" p="md">
      <Group className="studio-resource-card-layout" justify="space-between" align="flex-start" gap="md" wrap="nowrap">
        <Stack className="studio-resource-card-main" gap={3} miw={0}>
          <Text fw={800} truncate="end">{server.id}</Text>
          <Text size="sm" c="dimmed">{server.command}</Text>
        </Stack>
        <div className="studio-resource-card-actions">
          <CatalogBadges values={server.resource_hints} />
        </div>
      </Group>
    </Card>
  );
}

export function renderPreset(
  preset: StudioCatalogPreset,
  controls?: {
    onPresetEdit?: (preset: StudioCatalogPreset) => void;
    onPresetDelete?: (preset: StudioCatalogPreset) => void;
  },
  t?: (key: StudioCopyKey) => string,
  agentDisplayNames: Record<string, string> = {},
): ReactElement {
  const badges = preset.validationWarnings.length > 0
    ? [`warnings ${preset.validationWarnings.length}`]
    : [];
  const presetTitle = preset.name || preset.presetId;
  return (
    <Card className="studio-resource-card" key={preset.presetId} withBorder radius="md" p="md">
      <Group className="studio-resource-card-layout" justify="space-between" align="flex-start" gap="md" wrap="nowrap">
        <Stack className="studio-resource-card-main" gap={3} miw={0}>
          <Text fw={800} truncate="end">{presetTitle}</Text>
          <Text size="sm" c="dimmed">{preset.presetId} · {preset.workflowId} · {preset.source}</Text>
          <Text size="sm">{presetAssignmentSummary(preset.stageAssignments, agentDisplayNames)}</Text>
        </Stack>
        <Stack className="studio-resource-card-actions" gap="xs" align="flex-end">
          <CatalogBadges values={badges} />
          {controls ? (
            <Group gap="xs" justify="flex-end">
              {controls.onPresetEdit ? (
                <Button
                  size="xs"
                  variant="light"
                  type="button"
                  data-preset-action="edit"
                  onClick={() => controls.onPresetEdit?.(preset)}
                >
                  {t?.("edit") ?? "编辑"}
                </Button>
              ) : null}
              {controls.onPresetDelete && preset.source !== "builtin" ? (
                <Button
                  size="xs"
                  color="red"
                  variant="light"
                  type="button"
                  data-preset-action="delete"
                  onClick={() => controls.onPresetDelete?.(preset)}
                >
                  {t?.("delete") ?? "删除"}
                </Button>
              ) : null}
            </Group>
          ) : null}
        </Stack>
      </Group>
    </Card>
  );
}

export function WorkflowGroups({
  workflows,
  onWorkflowEdit,
  onWorkflowDelete,
}: {
  workflows: StudioCatalogWorkflow[];
  onWorkflowEdit?: (workflow: StudioCatalogWorkflow) => void;
  onWorkflowDelete?: (workflow: StudioCatalogWorkflow) => void;
}): ReactElement {
  const { t } = useStudioCopy();
  const groups = [
    { key: "builtin", label: "内置", workflows: workflows.filter((workflow) => workflow.source === "builtin") },
    { key: "custom", label: "自定义", workflows: workflows.filter((workflow) => workflow.source !== "builtin") },
  ];
  const [selectedKey, setSelectedKey] = useState(groups.find((group) => group.workflows.length > 0)?.key ?? "builtin");
  const selectedPanelKey = groups.some((group) => group.key === selectedKey)
    ? selectedKey
    : groups[0].key;

  return (
    <Tabs value={selectedPanelKey} onChange={(value) => setSelectedKey(value ?? "builtin")} keepMounted={false}>
      <Tabs.List aria-label={t("workflowSources")} className="settings-tab-list is-compact">
        {groups.map((group) => (
          <Tabs.Tab
            value={group.key}
            data-workflow-source={group.key}
            key={group.key}
            onKeyDown={(event) => selectRelativeTab(event, groups.map((item) => item.key), group.key, setSelectedKey)}
          >
            {group.label} · {group.workflows.length}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {groups.map((group) => (
        <Tabs.Panel value={group.key} pt="sm" key={group.key}>
          <div className="settings-resource-list">{group.workflows.map((workflow) => (
            <WorkflowCard
              workflow={workflow}
              onEdit={group.key === "custom" ? onWorkflowEdit : undefined}
              onDelete={group.key === "custom" ? onWorkflowDelete : undefined}
              key={workflow.workflowId}
            />
          ))}</div>
        </Tabs.Panel>
      ))}
    </Tabs>
  );
}

function WorkflowCard({
  workflow,
  onEdit,
  onDelete,
}: {
  workflow: StudioCatalogWorkflow;
  onEdit?: (workflow: StudioCatalogWorkflow) => void;
  onDelete?: (workflow: StudioCatalogWorkflow) => void;
}): ReactElement {
  const { t } = useStudioCopy();
  return (
    <Card className="studio-resource-card" key={workflow.workflowId} withBorder radius="md" p="md">
      <Group className="studio-resource-card-layout" justify="space-between" align="flex-start" gap="md" wrap="nowrap">
        <Stack className="studio-resource-card-main" gap={3} miw={0}>
          <Text fw={800} truncate="end">{workflow.name}</Text>
          <Text size="sm" c="dimmed">{workflow.workflowId} · {workflow.source}</Text>
          <Text size="sm">{workflowStageListLabel(workflow.stages)}</Text>
        </Stack>
        {onEdit || onDelete ? (
          <Group className="studio-resource-card-actions" gap="xs" justify="flex-end">
            {onEdit ? (
              <Button
                size="xs"
                variant="light"
                type="button"
                data-workflow-action="edit"
                onClick={() => onEdit(workflow)}
              >
                {t("edit")}
              </Button>
            ) : null}
            {onDelete ? (
              <Button
                size="xs"
                color="red"
                variant="light"
                type="button"
                data-workflow-action="delete"
                onClick={() => onDelete(workflow)}
              >
                {t("delete")}
              </Button>
            ) : null}
          </Group>
        ) : null}
      </Group>
    </Card>
  );
}

function presetAssignmentSummary(
  stageAssignments: Record<string, string[]>,
  agentDisplayNames: Record<string, string>,
): string {
  const entries = Object.entries(stageAssignments);
  return entries.length > 0
    ? entries.map(([stage, agents]) => `${workflowStageLabel(stage)}: ${agents.map((agent) => agentDisplayNames[agent] ?? agent).join(", ")}`).join(" · ")
    : "no stage assignments";
}
