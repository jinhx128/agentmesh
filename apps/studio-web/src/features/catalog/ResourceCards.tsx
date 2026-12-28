import {
  Button,
  Card,
  Group,
  Menu,
  Stack,
  Text,
} from "@mantine/core";
import type { ReactElement } from "react";
import { useStudioCopy } from "../../app/copy.js";
import { workflowStageListLabel } from "../../app/stages.js";
import type { StudioCatalogMcpServer, StudioCatalogWorkflow } from "../../api/catalog.js";
import { TrashIcon } from "../workspaces/WorkspaceIcons.js";
import { CatalogBadges } from "./CatalogParts.js";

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

export function WorkflowGroups({
  workflows,
  onWorkflowEdit,
  onWorkflowDelete,
}: {
  workflows: StudioCatalogWorkflow[];
  onWorkflowEdit?: (workflow: StudioCatalogWorkflow) => void;
  onWorkflowDelete?: (workflow: StudioCatalogWorkflow) => void;
}): ReactElement {
  const groups = [
    { key: "builtin", label: "内置", workflows: workflows.filter((workflow) => workflow.source === "builtin") },
    { key: "custom", label: "自定义", workflows: workflows.filter((workflow) => workflow.source !== "builtin") },
  ].filter((group) => group.workflows.length > 0);

  return (
    <div className="settings-resource-grouped" data-studio-section="workflow-source-groups">
      <div className="settings-resource-groups">
        {groups.map((group) => (
          <section className="settings-resource-group" data-workflow-source={group.key} key={group.key}>
            <div className="settings-resource-group-heading">
              <h3>{group.label}</h3>
              <span>{group.workflows.length}</span>
            </div>
            <div className="settings-resource-list">
              {group.workflows.map((workflow) => (
                <WorkflowCard
                  workflow={workflow}
                  onEdit={group.key === "custom" ? onWorkflowEdit : undefined}
                  onDelete={group.key === "custom" ? onWorkflowDelete : undefined}
                  key={workflow.workflowId}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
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
    <div className="settings-resource-row" key={workflow.workflowId} data-workflow-id={workflow.workflowId}>
      <div className="settings-resource-row-main is-static">
        <span className="settings-resource-row-title">{workflow.name}</span>
        <span className="settings-resource-row-meta">{workflow.workflowId}</span>
        <span className="settings-resource-row-detail">{workflowStageListLabel(workflow.stages)}</span>
      </div>
      {onEdit || onDelete ? (
        <Group className="settings-resource-row-actions" gap={4} wrap="nowrap">
          {onEdit ? (
            <Button
              size="compact-xs"
              variant="subtle"
              type="button"
              data-workflow-action="edit"
              onClick={() => onEdit(workflow)}
            >
              {t("edit")}
            </Button>
          ) : null}
          {onDelete ? (
            <Menu position="bottom-end" withinPortal>
              <Menu.Target>
                <button
                  type="button"
                  className="settings-resource-more"
                  aria-label={`${workflow.name} 更多操作`}
                  title="更多操作"
                >
                  ⋯
                </button>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item
                  color="red"
                  data-workflow-action="delete"
                  leftSection={<TrashIcon size={14}/>}
                  onClick={() => onDelete(workflow)}
                >
                  {t("delete")}
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          ) : null}
        </Group>
      ) : null}
    </div>
  );
}
