import {
  Alert,
  Box,
  Button,
  Card,
  Group,
  Stack,
  Text,
} from "@mantine/core";
import { useState, type ReactElement, type ReactNode } from "react";
import {
  AgentEditModal,
  AgentLifecyclePanel,
  type AgentEditableSummary,
  type AgentLifecyclePanelProps,
} from "../agents/AgentLifecyclePanel.js";
import { useStudioCopy } from "../../app/copy.js";
import {
  showStudioError,
  showStudioSuccess,
  studioMutationError,
  studioMutationSucceeded,
} from "../../app/mutation-feedback.js";
import type { StudioAgentSummary, StudioAgentUpdateRequest } from "../../api/agents.js";
import type { StudioCatalog, StudioCatalogWorkflow } from "../../api/catalog.js";
import type { StudioWorkflowCreateRequest, StudioWorkflowLifecycleResponse, StudioWorkflowUpdateRequest } from "../../api/workflows.js";
import { type DeleteConfirmationTarget, DeleteConfirmationModal } from "./DeleteConfirmationModal.js";
import { EmptyCatalogRow } from "./CatalogParts.js";
import { AgentToolGroups } from "./AgentToolGroups.js";
import { renderMcpServer, WorkflowGroups } from "./ResourceCards.js";
import {
  agentDisplayName,
  agentDisplayNameMap,
  readableError,
} from "./catalog-helpers.js";
import { WorkflowLifecyclePanel, WorkflowEditModal } from "./WorkflowLifecycle.js";

export type CatalogViewState =
  | { status: "loading" }
  | { status: "ready"; catalog: StudioCatalog }
  | { status: "error"; message: string };

export type CatalogViewSection = "all" | "agents" | "resources";

export interface CatalogViewProps {
  state: CatalogViewState;
  section?: CatalogViewSection;
  agentLifecycle?: AgentLifecyclePanelProps;
  onCreateWorkflow?: (request: StudioWorkflowCreateRequest) => Promise<StudioWorkflowLifecycleResponse>;
  onUpdateWorkflow?: (workflowId: string, request: StudioWorkflowUpdateRequest) => Promise<StudioWorkflowLifecycleResponse>;
  onDeleteWorkflow?: (workflowId: string) => Promise<StudioWorkflowLifecycleResponse>;
}

export function CatalogView({
  state,
  section = "all",
  agentLifecycle,
  onCreateWorkflow,
  onUpdateWorkflow,
  onDeleteWorkflow,
}: CatalogViewProps): ReactElement {
  const { t } = useStudioCopy();
  const [busyAgentAction, setBusyAgentAction] = useState<string | null>(null);
  const [busyDeleteAction, setBusyDeleteAction] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentEditableSummary | null>(null);
  const [editingWorkflow, setEditingWorkflow] = useState<StudioCatalogWorkflow | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteConfirmationTarget | null>(null);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);

  if (state.status === "loading") {
    return (
      <Box component="section" className="settings-body-page settings-resource-page" data-studio-section="react-catalog-pilot">
        <Alert variant="light">{section === "agents" ? t("loadingAgents") : t("loadingResources")}</Alert>
      </Box>
    );
  }

  if (state.status === "error") {
    return (
      <Box component="section" className="settings-body-page settings-resource-page" data-studio-section="react-catalog-pilot">
        <Alert color="red" title={section === "agents" ? "无法加载 Agents" : t("noResources")} variant="light">{state.message}</Alert>
      </Box>
    );
  }

  const { catalog } = state;
  const agents = catalog.agents ?? [];
  const workflows = catalog.workflows ?? [];
  const mcpServers = catalog.mcpServers ?? [];
  const diagnostics = catalog.diagnostics ?? [];
  const lifecycleAgentList = agentLifecycle?.state.status === "ready" ? agentLifecycle.state.agents : [];
  const agentDisplayNames = agentDisplayNameMap([...agents, ...lifecycleAgentList]);
  const lifecycleAgents = new Map<string, StudioAgentSummary>(lifecycleAgentList.map((agent) => [agent.id, agent]));
  const showAgents = section !== "resources";
  const showResources = section !== "agents";
  const visibleDiagnostics = diagnostics.filter((diagnostic) => {
    if (section === "all") {
      return true;
    }
    const isAgentDiagnostic = diagnostic.target.toLowerCase().includes("agent");
    return section === "agents" ? isAgentDiagnostic : !isAgentDiagnostic;
  });

  async function submitAgentAction(
    action: "delete",
    agentId: string,
  ): Promise<void> {
    if (action === "delete") {
      const agent = lifecycleAgents.get(agentId) ?? agents.find((item) => item.id === agentId);
      setDeleteConfirmation({
        kind: "Agent",
        id: agentId,
        label: agent ? agentDisplayName(agent) : agentId,
      });
      return;
    }
    await runAgentAction(action, agentId).catch(() => {});
  }

  async function runAgentAction(
    action: "delete",
    agentId: string,
  ): Promise<void> {
    if (!agentLifecycle) {
      return;
    }
    setBusyAgentAction(`${action}:${agentId}`);
    try {
      await agentLifecycle.onAgentAction({ action, agentId });
      showStudioSuccess("Agent 删除成功");
    } catch (error) {
      const message = readableError(error, "Agent 操作失败");
      showStudioError("Agent 删除失败", message);
      throw error;
    } finally {
      setBusyAgentAction(null);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!deleteConfirmation) {
      return;
    }
    setBusyDeleteAction(true);
    setDeleteError(undefined);
    try {
      if (deleteConfirmation.kind === "Agent") {
        await runAgentAction("delete", deleteConfirmation.id);
      } else if (deleteConfirmation.kind === "Workflow" && onDeleteWorkflow) {
        const response = await onDeleteWorkflow(deleteConfirmation.id);
        if (!studioMutationSucceeded(response)) {
          throw new Error(studioMutationError(response, "删除 Workflow 失败"));
        }
        showStudioSuccess("Workflow 删除成功", deleteConfirmation.label);
      }
      setDeleteConfirmation(null);
    } catch (error) {
      const message = readableError(error, `删除 ${deleteConfirmation.kind} 失败`);
      setDeleteError(message);
      if (deleteConfirmation.kind !== "Agent") {
        showStudioError(`${deleteConfirmation.kind} 删除失败`, message);
      }
    } finally {
      setBusyDeleteAction(false);
    }
  }

  async function submitAgentUpdate(agentId: string, request: StudioAgentUpdateRequest): Promise<void> {
    if (!agentLifecycle) {
      return;
    }
    setBusyAgentAction(`edit:${agentId}`);
    try {
      await agentLifecycle.onAgentAction({ action: "update", agentId, request });
      setEditingAgent(null);
    } finally {
      setBusyAgentAction(null);
    }
  }

  return (
    <Box component="section" className="settings-body-page settings-resource-page" data-studio-section="react-catalog-pilot" data-catalog-section={section}>
      {visibleDiagnostics.length > 0 ? (
        <Stack gap="xs">
          {visibleDiagnostics.map((diagnostic) => (
            <Alert color="yellow" variant="light" key={`${diagnostic.target}:${diagnostic.message}`}>
              <Text fw={800}>{diagnostic.target}</Text>
              <Text size="sm">{diagnostic.message}</Text>
            </Alert>
          ))}
        </Stack>
      ) : null}
      <Stack className="settings-resource-sections" gap="lg" data-studio-section="resource-sections">
        {showAgents ? (
        <Card component="section" className="studio-subcard settings-resource-section" withBorder radius="md" p="md" data-studio-section="resource-agents-section">
          {agentLifecycle ? (
            <AgentLifecyclePanel
              {...agentLifecycle}
              embedded
              renderEmbeddedHeader={(openCreate) => <ResourceSectionHeader title={t("agents")} count={agents.length} description="可复用的成员预设。点击任意一行即可编辑。" action={(
                <Button type="button" size="xs" data-studio-section="agent-create-open" onClick={openCreate}>{t("createAgent")}</Button>
              )}/>}
            />
          ) : <ResourceSectionHeader title={t("agents")} count={agents.length} description="可复用的成员预设。点击任意一行即可编辑。"/>}
          {agents.length > 0 ? (
            <AgentToolGroups
              agents={agents}
              controls={agentLifecycle ? {
                busyAction: busyAgentAction,
                lifecycleAgents,
                onAgentAction: submitAgentAction,
                onAgentEdit: setEditingAgent,
              } : undefined}
            />
          ) : <EmptyCatalogRow label={t("noAgents")} />}
        </Card>
        ) : null}
        {showResources ? (<>
        <Card component="section" className="studio-subcard settings-resource-section" withBorder radius="md" p="md" data-studio-section="resource-workflows-section">
          {onCreateWorkflow ? (
            <WorkflowLifecyclePanel
              onCreateWorkflow={onCreateWorkflow}
              renderHeader={(openCreate) => <ResourceSectionHeader title={t("workflows")} count={workflows.length} description="固定的阶段与分工模板。" action={(
                <Button type="button" size="xs" data-studio-section="workflow-create-open" onClick={openCreate}>{t("createWorkflow")}</Button>
              )}/>}
            />
          ) : <ResourceSectionHeader title={t("workflows")} count={workflows.length} description="固定的阶段与分工模板。"/>}
          {workflows.length > 0 ? (
            <WorkflowGroups
              workflows={workflows}
              onWorkflowEdit={onUpdateWorkflow ? setEditingWorkflow : undefined}
              onWorkflowDelete={onDeleteWorkflow ? (workflow) => {
                if (workflow.source === "builtin") return;
                setDeleteConfirmation({ kind: "Workflow", id: workflow.workflowId, label: workflow.name || workflow.workflowId });
              } : undefined}
            />
          ) : <EmptyCatalogRow label={t("noWorkflows")} />}
        </Card>
        <Card component="section" className="studio-subcard settings-resource-section" withBorder radius="md" p="md" data-studio-section="resource-mcp-section">
          <ResourceSectionHeader title="MCP" count={mcpServers.length} description="让 Agent 接入外部工具或数据源的协议服务，按需配置即可。"/>
          {mcpServers.length > 0 ? (
            <div className="settings-resource-list">{mcpServers.map(renderMcpServer)}</div>
          ) : <Text className="settings-resource-empty">还没有配置 MCP 服务。普通对话、本地编码和 Workflow 不依赖 MCP，需要接入外部系统时再配置即可。</Text>}
        </Card>
        </>) : null}
      </Stack>
      {showAgents && agentLifecycle ? (
        <AgentEditModal
          opened={editingAgent !== null}
          agent={editingAgent}
          busy={busyAgentAction !== null}
          onClose={() => {
            if (busyAgentAction === null) {
              setEditingAgent(null);
            }
          }}
          onSubmit={submitAgentUpdate}
          onLoadAgentModels={agentLifecycle.onLoadAgentModels}
        />
      ) : null}
      {showResources && onUpdateWorkflow ? (
        <WorkflowEditModal
          opened={editingWorkflow !== null}
          workflow={editingWorkflow}
          onClose={() => setEditingWorkflow(null)}
          onSubmit={async (workflowId, request) => {
            const selected = workflows.find((item) => item.workflowId === workflowId);
            if (selected?.source === "builtin" && onCreateWorkflow) return onCreateWorkflow(request);
            return onUpdateWorkflow(workflowId, request);
          }}
        />
      ) : null}
      <DeleteConfirmationModal
        target={deleteConfirmation}
        busy={busyDeleteAction || busyAgentAction !== null}
        error={deleteError}
        onCancel={() => {
          setDeleteError(undefined);
          setDeleteConfirmation(null);
        }}
        onConfirm={() => void confirmDelete()}
      />
    </Box>
  );
}

function ResourceSectionHeader({ title, count, description, action }: { title: string; count: number; description: string; action?: ReactNode }): ReactElement {
  return <Group className="settings-resource-section-header" justify="space-between" align="flex-start" gap="md" wrap="nowrap">
    <div className="settings-resource-section-title"><Text fw={800}>{title} · {count}</Text><Text size="xs" c="dimmed">{description}</Text></div>
    {action}
  </Group>;
}
