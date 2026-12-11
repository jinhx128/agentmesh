import {
  Alert,
  Paper,
  Stack,
  Tabs,
  Text,
} from "@mantine/core";
import { useState, type ReactElement } from "react";
import {
  AgentEditModal,
  AgentLifecyclePanel,
  type AgentEditableSummary,
  type AgentLifecyclePanelProps,
} from "../agents/AgentLifecyclePanel.js";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import {
  showStudioError,
  showStudioSuccess,
  studioMutationError,
  studioMutationSucceeded,
} from "../../app/mutation-feedback.js";
import type { StudioAgentSummary, StudioAgentUpdateRequest } from "../../api/agents.js";
import type { StudioCatalog, StudioCatalogPreset, StudioCatalogWorkflow } from "../../api/catalog.js";
import type { StudioWorkflowCreateRequest, StudioWorkflowLifecycleResponse, StudioWorkflowUpdateRequest } from "../../api/workflows.js";
import type { StudioPresetCreateRequest, StudioPresetLifecycleResponse, StudioPresetUpdateRequest } from "../../api/presets.js";
import { type DeleteConfirmationTarget, DeleteConfirmationModal } from "./DeleteConfirmationModal.js";
import { EmptyCatalogRow, PanelHeader } from "./CatalogParts.js";
import { AgentToolGroups } from "./AgentToolGroups.js";
import { renderMcpServer, renderPreset, WorkflowGroups } from "./ResourceCards.js";
import {
  agentDisplayName,
  agentDisplayNameMap,
  readableError,
  selectRelativeTab,
} from "./catalog-helpers.js";
import { WorkflowLifecyclePanel, WorkflowEditModal } from "./WorkflowLifecycle.js";
import { PresetLifecyclePanel, PresetEditModal } from "./PresetLifecycle.js";

export type CatalogViewState =
  | { status: "loading" }
  | { status: "ready"; catalog: StudioCatalog }
  | { status: "error"; message: string };

export interface CatalogViewProps {
  state: CatalogViewState;
  agentLifecycle?: AgentLifecyclePanelProps;
  initialTab?: CatalogTabId;
  onCreateWorkflow?: (request: StudioWorkflowCreateRequest) => Promise<StudioWorkflowLifecycleResponse>;
  onUpdateWorkflow?: (workflowId: string, request: StudioWorkflowUpdateRequest) => Promise<StudioWorkflowLifecycleResponse>;
  onDeleteWorkflow?: (workflowId: string) => Promise<StudioWorkflowLifecycleResponse>;
  onCreatePreset?: (request: StudioPresetCreateRequest) => Promise<StudioPresetLifecycleResponse>;
  onUpdatePreset?: (presetId: string, request: StudioPresetUpdateRequest) => Promise<StudioPresetLifecycleResponse>;
  onDeletePreset?: (presetId: string) => Promise<StudioPresetLifecycleResponse>;
}

type CatalogTabId = "agents" | "workflows" | "presets" | "mcp";

const CATALOG_TABS: Array<{
  id: CatalogTabId;
  labelKey: StudioCopyKey;
}> = [
  { id: "agents", labelKey: "agents" },
  { id: "workflows", labelKey: "workflows" },
  { id: "presets", labelKey: "presets" },
  { id: "mcp", labelKey: "mcp" },
];

export function CatalogView({
  state,
  agentLifecycle,
  initialTab = "agents",
  onCreateWorkflow,
  onUpdateWorkflow,
  onDeleteWorkflow,
  onCreatePreset,
  onUpdatePreset,
  onDeletePreset,
}: CatalogViewProps): ReactElement {
  const { t } = useStudioCopy();
  const [selectedTab, setSelectedTab] = useState<CatalogTabId>(initialTab);
  const [busyAgentAction, setBusyAgentAction] = useState<string | null>(null);
  const [busyDeleteAction, setBusyDeleteAction] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentEditableSummary | null>(null);
  const [editingWorkflow, setEditingWorkflow] = useState<StudioCatalogWorkflow | null>(null);
  const [editingPreset, setEditingPreset] = useState<StudioCatalogPreset | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState<DeleteConfirmationTarget | null>(null);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);

  if (state.status === "loading") {
    return (
      <Paper component="section" className="studio-panel" data-studio-section="react-catalog-pilot" withBorder radius="md" p="lg">
        <PanelHeader title={t("resources")} meta={t("loadingResources")} />
        <Alert mt="md" variant="light">{t("loadingResources")}</Alert>
      </Paper>
    );
  }

  if (state.status === "error") {
    return (
      <Paper component="section" className="studio-panel" data-studio-section="react-catalog-pilot" withBorder radius="md" p="lg">
        <PanelHeader title={t("resources")} meta={t("noResources")} />
        <Alert mt="md" color="red" title={t("noResources")} variant="light">{state.message}</Alert>
      </Paper>
    );
  }

  const { catalog } = state;
  const agents = catalog.agents ?? [];
  const workflows = catalog.workflows ?? [];
  const presets = catalog.presets ?? [];
  const mcpServers = catalog.mcpServers ?? [];
  const diagnostics = catalog.diagnostics ?? [];
  const lifecycleAgentList = agentLifecycle?.state.status === "ready" ? agentLifecycle.state.agents : [];
  const agentDisplayNames = agentDisplayNameMap([...agents, ...lifecycleAgentList]);
  const lifecycleAgents = new Map<string, StudioAgentSummary>(lifecycleAgentList.map((agent) => [agent.id, agent]));

  async function submitAgentAction(
    action: "delete" | "enable" | "disable",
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
    action: "delete" | "enable" | "disable",
    agentId: string,
  ): Promise<void> {
    if (!agentLifecycle) {
      return;
    }
    setBusyAgentAction(`${action}:${agentId}`);
    try {
      await agentLifecycle.onAgentAction({ action, agentId });
      showStudioSuccess(agentActionSuccessTitle(action));
    } catch (error) {
      const message = readableError(error, "Agent 操作失败");
      showStudioError(agentActionFailureTitle(action), message);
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
      } else if (deleteConfirmation.kind === "Preset" && onDeletePreset) {
        const response = await onDeletePreset(deleteConfirmation.id);
        if (!studioMutationSucceeded(response)) {
          throw new Error(studioMutationError(response, "删除 Preset 失败"));
        }
        showStudioSuccess("Preset 删除成功", deleteConfirmation.label);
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
    <Paper component="section" className="studio-panel" data-studio-section="react-catalog-pilot" withBorder radius="md" p="lg">
      <PanelHeader
        title={t("resources")}
        meta={catalogStatus(agents.length, workflows.length, presets.length, mcpServers.length, diagnostics.length, t)}
      />
      {diagnostics.length > 0 ? (
        <Stack mt="md" gap="xs">
          {diagnostics.map((diagnostic) => (
            <Alert color="yellow" variant="light" key={`${diagnostic.target}:${diagnostic.message}`}>
              <Text fw={800}>{diagnostic.target}</Text>
              <Text size="sm">{diagnostic.message}</Text>
            </Alert>
          ))}
        </Stack>
      ) : null}
      <Tabs
        mt="md"
        value={selectedTab}
        onChange={(value) => setSelectedTab(isCatalogTab(value) ? value : "agents")}
        keepMounted={false}
      >
        <Tabs.List aria-label={t("resourceView")} grow>
          {CATALOG_TABS.map((tab) => (
            <Tabs.Tab
              value={tab.id}
              key={tab.id}
              onKeyDown={(event) => selectRelativeTab(event, CATALOG_TABS.map((item) => item.id), tab.id, setSelectedTab)}
            >
              {t(tab.labelKey)} · {catalogTabCount(tab.id, agents.length, workflows.length, presets.length, mcpServers.length)}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value="agents" pt="md">
          <Stack gap="md">
            {agentLifecycle ? (
              <AgentLifecyclePanel
                {...agentLifecycle}
                embedded
              />
            ) : null}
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
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="workflows" pt="md">
          <Stack gap="md">
            {onCreateWorkflow ? (
              <WorkflowLifecyclePanel
                onCreateWorkflow={onCreateWorkflow}
              />
            ) : null}
            {workflows.length > 0 ? (
              <WorkflowGroups
                workflows={workflows}
                onWorkflowEdit={onUpdateWorkflow ? setEditingWorkflow : undefined}
                onWorkflowDelete={onDeleteWorkflow ? (workflow) => setDeleteConfirmation({
                  kind: "Workflow",
                  id: workflow.workflowId,
                  label: workflow.name || workflow.workflowId,
                }) : undefined}
              />
            ) : <EmptyCatalogRow label={t("noWorkflows")} />}
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="presets" pt="md">
          <Stack gap="md">
            {onCreatePreset ? (
              <PresetLifecyclePanel
                onCreatePreset={onCreatePreset}
                workflows={workflows}
                agents={agents}
              />
            ) : null}
            {presets.length > 0 ? presets.map((preset) => renderPreset(
              preset,
              onUpdatePreset || onDeletePreset ? {
                ...(onUpdatePreset ? { onPresetEdit: setEditingPreset } : {}),
                ...(onDeletePreset ? { onPresetDelete: (item) => setDeleteConfirmation({
                  kind: "Preset",
                  id: item.presetId,
                  label: item.name || item.presetId,
                }) } : {}),
              } : undefined,
              t,
              agentDisplayNames,
            )) : <EmptyCatalogRow label={t("noPresets")} />}
          </Stack>
        </Tabs.Panel>
        <Tabs.Panel value="mcp" pt="md">
          <Stack gap="sm">
            {mcpServers.length > 0 ? mcpServers.map(renderMcpServer) : <EmptyCatalogRow label={t("noMcpServers")} />}
          </Stack>
        </Tabs.Panel>
      </Tabs>
      {agentLifecycle ? (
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
      {onUpdateWorkflow ? (
        <WorkflowEditModal
          opened={editingWorkflow !== null}
          workflow={editingWorkflow}
          onClose={() => setEditingWorkflow(null)}
          onSubmit={onUpdateWorkflow}
        />
      ) : null}
      {onUpdatePreset ? (
        <PresetEditModal
          opened={editingPreset !== null}
          preset={editingPreset}
          workflows={workflows}
          agents={agents}
          onClose={() => setEditingPreset(null)}
          onSubmit={onUpdatePreset}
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
    </Paper>
  );
}

function catalogTabCount(
  tabId: CatalogTabId,
  agentCount: number,
  workflowCount: number,
  presetCount: number,
  mcpCount: number,
): number {
  switch (tabId) {
    case "agents":
      return agentCount;
    case "workflows":
      return workflowCount;
    case "presets":
      return presetCount;
    case "mcp":
      return mcpCount;
  }
}

function catalogStatus(
  agentCount: number,
  workflowCount: number,
  presetCount: number,
  mcpCount: number,
  diagnosticCount: number,
  t: (key: StudioCopyKey) => string,
): string {
  return diagnosticCount > 0
    ? `${diagnosticCount} ${t("diagnosticCount")}`
    : [
      resourceCount(agentCount, t("agents")),
      resourceCount(workflowCount, t("workflows")),
      resourceCount(presetCount, t("presets")),
      resourceCount(mcpCount, "MCP"),
    ].join(" · ");
}

function agentActionSuccessTitle(action: "delete" | "enable" | "disable"): string {
  if (action === "delete") return "Agent 删除成功";
  return action === "enable" ? "Agent 已启用" : "Agent 已停用";
}

function agentActionFailureTitle(action: "delete" | "enable" | "disable"): string {
  if (action === "delete") return "Agent 删除失败";
  return action === "enable" ? "Agent 启用失败" : "Agent 停用失败";
}

function isCatalogTab(value: string | null): value is CatalogTabId {
  return CATALOG_TABS.some((tab) => tab.id === value);
}

function resourceCount(count: number, label: string): string {
  return `${label} · ${count}`;
}
