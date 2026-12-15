import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  Group,
  Modal,
  MultiSelect,
  Paper,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import { workflowStageLabel } from "../../app/stages.js";
import { viewStateLabel } from "../../app/status-labels.js";
import type {
  StudioAgentCreateRequest,
  StudioAgentLifecycleSubmit,
  StudioAgentModelListPayload,
  StudioAgentSummary,
  StudioAgentUpdateRequest,
} from "../../api/agents.js";

export type AgentToolId =
  | "antigravity-cli"
  | "codex-cli"
  | "claude-code-cli"
  | "opencode-cli";

export interface AgentToolOption {
  id: AgentToolId;
  label: string;
  supportsReasoning: boolean;
}

export const AGENT_TOOLS: AgentToolOption[] = [
  {
    id: "codex-cli",
    label: "Codex CLI",
    supportsReasoning: true,
  },
  {
    id: "claude-code-cli",
    label: "Claude Code CLI",
    supportsReasoning: true,
  },
  {
    id: "antigravity-cli",
    label: "Antigravity CLI",
    supportsReasoning: true,
  },
  {
    id: "opencode-cli",
    label: "OpenCode CLI",
    supportsReasoning: true,
  },
];

const REASONING_EFFORT_OPTIONS = ["none", "minimal", "low", "medium", "high", "xhigh"];
const AGENT_CAPABILITY_OPTIONS = ["plan", "execute", "verify", "review", "decide"];

type ModelSelectStatus = "idle" | "loading" | "ready" | "empty";
type AgentModelOptionCacheEntry = {
  status: ModelSelectStatus;
  options: string[];
  modelReasoningEfforts?: Record<string, string[]>;
};
type AgentModelOptionCache = Record<AgentToolId, AgentModelOptionCacheEntry>;

export type AgentLifecycleState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      agents: StudioAgentSummary[];
    };

export interface AgentLifecyclePanelProps {
  state: AgentLifecycleState;
  embedded?: boolean;
  onCreateAgent: (request: StudioAgentCreateRequest) => Promise<void>;
  onAgentAction: (request: StudioAgentLifecycleSubmit) => Promise<void>;
  onLoadAgentModels: (adapter: string) => Promise<StudioAgentModelListPayload>;
}

export function AgentLifecyclePanel({
  state,
  embedded = false,
  onCreateAgent,
  onAgentAction,
  onLoadAgentModels,
}: AgentLifecyclePanelProps): ReactElement {
  const { t } = useStudioCopy();
  const [toolId, setToolId] = useState<AgentToolId>("codex-cli");
  const loadAgentModelsRef = useRef(onLoadAgentModels);
  const [model, setModel] = useState("");
  const [createModelCache, setCreateModelCache] = useState<AgentModelOptionCache>(() => emptyAgentModelOptionCache("idle"));
  const [reasoningEffort, setReasoningEffort] = useState("high");
  const [leanContext, setLeanContext] = useState(false);
  const [agentName, setAgentName] = useState(suggestAgentLabel("codex-cli", "", "high"));
  const [agentNameTouched, setAgentNameTouched] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createError, setCreateError] = useState<string | undefined>(undefined);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [editingAgent, setEditingAgent] = useState<StudioAgentSummary | null>(null);
  const [deleteConfirmationAgent, setDeleteConfirmationAgent] = useState<StudioAgentSummary | null>(null);
  const selectedTool = agentToolById(toolId);
  const createModelEntry = modelOptionCacheEntry(createModelCache, toolId);
  const createReasoningOptions = agentReasoningOptions(toolId, model, createModelEntry);
  const effectiveReasoning = createReasoningOptions.includes(reasoningEffort) ? reasoningEffort : "none";
  const createToolData = agentToolSelectData(toolId);
  const createModelData = agentModelSelectData(toolId, createModelEntry.options, model);
  const createModelPlaceholder = modelSelectPlaceholder(createModelEntry.status, createModelData, t);
  const createModelDisabled = isModelSelectDisabled(createModelEntry, createModelData);
  const suggestedAgentLabel = suggestAgentLabel(toolId, model, effectiveReasoning);
  const submittedAgentName = agentName.trim() || suggestedAgentLabel;
  const canCreate = !createModelDisabled && model.trim().length > 0;

  useEffect(() => {
    loadAgentModelsRef.current = onLoadAgentModels;
  }, [onLoadAgentModels]);

  useEffect(() => {
    if (!createModalOpen || createModelEntry.status === "ready") {
      return;
    }
    let active = true;
    setCreateModelCache((current) => setModelCacheEntry(current, toolId, { status: "loading", options: [] }));
    void loadAgentModelOptionCache((adapter) => loadAgentModelsRef.current(adapter), [toolId])
      .then((nextCache) => {
        if (!active) {
          return;
        }
        setCreateModelCache((current) => setModelCacheEntry(current, toolId, nextCache[toolId]));
        setModel((current) => {
          const nextModel = firstModelForTool(nextCache, toolId);
          if (!agentNameTouched) {
            setAgentName(suggestAgentLabel(toolId, current.trim().length > 0 ? current : nextModel, reasoningEffort));
          }
          return current.trim().length > 0
            ? current
            : nextModel;
        });
      })
      .catch(() => {
        if (active) {
          setCreateModelCache((current) => setModelCacheEntry(current, toolId, { status: "empty", options: [] }));
        }
      });
    return () => {
      active = false;
    };
  }, [createModalOpen, toolId]);

  function changeTool(value: string | null): void {
    const nextToolId = isAgentToolId(value) ? value : "codex-cli";
    const nextModel = firstModelForTool(createModelCache, nextToolId);
    setToolId(nextToolId);
    setModel(nextModel);
    const nextEffort = agentReasoningOptions(nextToolId, nextModel, modelOptionCacheEntry(createModelCache, nextToolId)).includes("high") ? "high" : "none";
    setReasoningEffort(nextEffort);
    if (!agentNameTouched) {
      setAgentName(suggestAgentLabel(nextToolId, nextModel, nextEffort));
    }
  }

  function changeModel(value: string): void {
    setModel(value);
    const nextEffort = agentReasoningOptions(toolId, value, createModelEntry).includes(reasoningEffort) ? reasoningEffort : "none";
    setReasoningEffort(nextEffort);
    if (!agentNameTouched) {
      setAgentName(suggestAgentLabel(toolId, value, nextEffort));
    }
  }

  function changeReasoningEffort(value: string | null): void {
    const nextReasoningEffort = value ?? "high";
    setReasoningEffort(nextReasoningEffort);
    if (!agentNameTouched) {
      setAgentName(suggestAgentLabel(toolId, model, nextReasoningEffort));
    }
  }

  function changeAgentName(value: string): void {
    setAgentName(value);
    setAgentNameTouched(value.trim().length > 0);
  }

  function resetCreateForm(): void {
    const nextToolId: AgentToolId = "codex-cli";
    setToolId(nextToolId);
    setModel("");
    setCreateModelCache(emptyAgentModelOptionCache("idle"));
    setReasoningEffort("high");
    setLeanContext(false);
    setAgentName(suggestAgentLabel(nextToolId, "", "high"));
    setAgentNameTouched(false);
  }

  async function createAgent(): Promise<void> {
    if (!canCreate) {
      return;
    }
    const request: StudioAgentCreateRequest = {
      adapter: toolId,
      model: model.trim(),
      label: submittedAgentName,
      reasoning_effort: selectedTool.supportsReasoning ? effectiveReasoning : "none",
      ...(leanContext ? { lean_context: true } : {}),
    };
    setBusyAction("create");
    setCreateError(undefined);
    try {
      await onCreateAgent(request);
      showStudioSuccess("Agent 创建成功", submittedAgentName);
      resetCreateForm();
      setCreateModalOpen(false);
    } catch (error) {
      const message = errorMessage(error, "创建 Agent 失败");
      setCreateError(message);
      showStudioError("Agent 创建失败", message);
    } finally {
      setBusyAction(null);
    }
  }

  async function agentAction(action: "delete" | "enable" | "disable", id: string): Promise<boolean> {
    setBusyAction(`${action}:${id}`);
    try {
      await onAgentAction({ action, agentId: id });
      showStudioSuccess(agentActionSuccessTitle(action));
      return true;
    } catch (error) {
      const message = errorMessage(error, "Agent 操作失败");
      if (action === "delete") {
        setDeleteError(message);
      }
      showStudioError(agentActionFailureTitle(action), message);
      return false;
    } finally {
      setBusyAction(null);
    }
  }

  async function confirmDeleteAgent(): Promise<void> {
    if (!deleteConfirmationAgent) {
      return;
    }
    setDeleteError(undefined);
    const succeeded = await agentAction("delete", deleteConfirmationAgent.id);
    if (succeeded) {
      setDeleteConfirmationAgent(null);
    }
  }

  async function updateAgent(agentId: string, request: StudioAgentUpdateRequest): Promise<void> {
    setBusyAction(`edit:${agentId}`);
    try {
      await onAgentAction({ action: "update", agentId, request });
      setEditingAgent(null);
    } finally {
      setBusyAction(null);
    }
  }

  const agents = state.status === "ready" ? state.agents : [];
  const showAgentList = !embedded;
  const content = (
    <>
      {embedded ? null : (
        <PanelHeader title="Agent Lifecycle" meta={state.status === "ready" ? `${t("agents")} · ${agents.length}` : viewStateLabel(state.status)} />
      )}
      {state.status === "error" ? (
        <Alert mt="md" color="red" variant="light">{state.message}</Alert>
      ) : null}
      <Group mt={embedded ? 0 : "md"} justify="flex-end" data-studio-section="agent-create-entry">
        <Button
          type="button"
          data-studio-section="agent-create-open"
          onClick={() => {
            setCreateError(undefined);
            setCreateModalOpen(true);
          }}
        >
          {t("createAgent")}
        </Button>
      </Group>
      <Modal
        opened={createModalOpen}
        onClose={() => {
          if (busyAction !== "create") {
            setCreateModalOpen(false);
          }
        }}
        title={t("createAgent")}
        centered
        size="var(--studio-dialog-form)"
        data-studio-section="agent-create-modal"
      >
        <Stack gap="sm">
          <Select
            aria-label={t("tool")}
            label={t("tool")}
            value={toolId}
            data={createToolData}
            allowDeselect={false}
            onChange={changeTool}
          />
          <div className={selectedTool.supportsReasoning ? "agent-create-field-grid" : "agent-create-field-grid single"}>
            <Select
              aria-label={t("model")}
              label={t("model")}
              placeholder={createModelPlaceholder}
              value={model}
              data={createModelData}
              disabled={createModelDisabled}
              nothingFoundMessage={t("noModelsFound")}
              allowDeselect={false}
              onChange={(value) => changeModel(value ?? model)}
            />
            {selectedTool.supportsReasoning ? (
              <Select
                aria-label={t("reasoningEffort")}
                label={t("reasoningEffort")}
                value={effectiveReasoning}
                data={createReasoningOptions}
                allowDeselect={false}
                onChange={changeReasoningEffort}
              />
            ) : null}
          </div>
          <TextInput
            data-studio-section="agent-create-name-field"
            aria-label={t("agentName")}
            label={t("agentName")}
            placeholder={suggestedAgentLabel}
            value={agentName}
            onChange={(event) => changeAgentName(event.currentTarget.value)}
          />
          <LeanContextCheckbox checked={leanContext} onChange={setLeanContext}/>
          <Button type="button" disabled={busyAction !== null || !canCreate} onClick={() => void createAgent()}>
            {t("createAgent")}
          </Button>
          {createError ? <Alert color="red" variant="light" role="alert">{createError}</Alert> : null}
        </Stack>
      </Modal>
      <AgentEditModal
        opened={editingAgent !== null}
        agent={editingAgent}
        busy={busyAction !== null}
        onClose={() => {
          if (busyAction === null) {
            setEditingAgent(null);
          }
        }}
        onSubmit={updateAgent}
        onLoadAgentModels={onLoadAgentModels}
      />
      <AgentDeleteConfirmationModal
        agent={deleteConfirmationAgent}
        busy={busyAction !== null}
        error={deleteError}
        onCancel={() => setDeleteConfirmationAgent(null)}
        onConfirm={() => void confirmDeleteAgent()}
      />
      {showAgentList ? (
        <Stack mt="md" gap="sm">
          {state.status === "loading" ? <Alert variant="light">{t("loadingAgents")}</Alert> : null}
          {state.status === "ready" && agents.length === 0 ? <Alert variant="light">{t("noAgents")}</Alert> : null}
          {agents.map((agent) => {
            const displayName = agentDisplayName(agent);
            const details = agentToolModelLabel(agent);
            return (
              <Card withBorder radius="md" p="md" key={agent.id}>
                <Group justify="space-between" align="flex-start" gap="md">
                  <Stack gap={3} miw={0}>
                    <Group gap="xs">
                      <Text fw={800}>{displayName}</Text>
                      <Badge color={agent.disabled ? "gray" : "green"}>{agentStatusLabel(agent.status, t)}</Badge>
                    </Group>
                    <Text size="sm" c="dimmed">{details}</Text>
                    <Text size="xs" c="dimmed">
                      {agent.capabilities.map(workflowStageLabel).join(", ") || "no capabilities"}
                    </Text>
                  </Stack>
                  <Group gap="xs">
                    <Button
                      size="xs"
                      variant="light"
                      type="button"
                      data-agent-action="edit"
                      disabled={busyAction !== null}
                      onClick={() => setEditingAgent(agent)}
                    >
                      {t("edit")}
                    </Button>
                    <Button
                      size="xs"
                      variant="light"
                      type="button"
                      data-agent-action={agent.disabled ? "enable" : "disable"}
                      disabled={busyAction !== null}
                      onClick={() => void agentAction(agent.disabled ? "enable" : "disable", agent.id)}
                    >
                      {agent.disabled ? t("reEnable") : t("disable")}
                    </Button>
                    <Button
                      size="xs"
                      color="red"
                      variant="light"
                      type="button"
                      data-agent-action="delete"
                      disabled={busyAction !== null}
                      onClick={() => {
                        setDeleteError(undefined);
                        setDeleteConfirmationAgent(agent);
                      }}
                    >
                      {t("delete")}
                    </Button>
                  </Group>
                </Group>
              </Card>
            );
          })}
        </Stack>
      ) : null}
    </>
  );

  if (embedded) {
    return (
      <Stack data-studio-section="react-agent-lifecycle" gap={0}>
        {content}
      </Stack>
    );
  }

  return (
    <Paper component="section" className="studio-panel" data-studio-section="react-agent-lifecycle" withBorder radius="md" p="lg">
      {content}
    </Paper>
  );
}

export interface AgentEditableSummary {
  id: string;
  label?: string;
  adapter: string;
  capabilities: string[];
  model?: string;
  reasoning_effort?: string;
  lean_context?: boolean;
  source_layer?: string;
}

function AgentDeleteConfirmationModal({
  agent,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  agent: AgentEditableSummary | null;
  busy: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactElement {
  const { t } = useStudioCopy();
  return (
    <Modal
      opened={agent !== null}
      onClose={() => {
        if (!busy) {
          onCancel();
        }
      }}
      title={t("confirmDelete")}
      centered
      size="var(--studio-dialog-confirm)"
      data-studio-section="agent-delete-confirmation-modal"
    >
      <Stack gap="md">
        <Text>{agent ? `${t("confirmDelete")} Agent：${agentDisplayName(agent)}` : t("confirmDelete")}</Text>
        <Text size="sm" c="dimmed">{t("deleteWarning")}</Text>
        {error ? <Alert color="red" variant="light" role="alert">{error}</Alert> : null}
        <Group justify="flex-end">
          <Button type="button" variant="light" disabled={busy} onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            color="red"
            disabled={busy}
            loading={busy}
            data-studio-section="confirm-delete-action"
            onClick={onConfirm}
          >
            {t("delete")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function AgentEditModal({
  opened,
  agent,
  busy,
  onClose,
  onSubmit,
  onLoadAgentModels,
}: {
  opened: boolean;
  agent: AgentEditableSummary | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (agentId: string, request: StudioAgentUpdateRequest) => Promise<void>;
  onLoadAgentModels: (adapter: string) => Promise<StudioAgentModelListPayload>;
}): ReactElement {
  const { t } = useStudioCopy();
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={t("editAgent")}
      centered
      size="var(--studio-dialog-form)"
      data-studio-section="agent-edit-modal"
    >
      <AgentEditForm
        key={agent?.id ?? "empty"}
        opened={opened}
        agent={agent}
        busy={busy}
        onSubmit={onSubmit}
        onLoadAgentModels={onLoadAgentModels}
      />
    </Modal>
  );
}

export function AgentEditForm({
  opened,
  agent,
  busy,
  onSubmit,
  onLoadAgentModels,
}: {
  opened: boolean;
  agent: AgentEditableSummary | null;
  busy: boolean;
  onSubmit: (agentId: string, request: StudioAgentUpdateRequest) => Promise<void>;
  onLoadAgentModels: (adapter: string) => Promise<StudioAgentModelListPayload>;
}): ReactElement {
  const { t } = useStudioCopy();
  const [label, setLabel] = useState(() => agent?.label ?? "");
  const [labelTouched, setLabelTouched] = useState(() => {
    if (!agent) return false;
    return !isSuggestedAgentLabel(agent.label, agent.adapter, agent.model ?? "", agent.reasoning_effort ?? "");
  });
  const [adapter, setAdapter] = useState(() => agent?.adapter ?? "");
  const loadAgentModelsRef = useRef(onLoadAgentModels);
  const [model, setModel] = useState(() => agent?.model ?? "");
  const [modelCache, setModelCache] = useState<AgentModelOptionCache>(() => emptyAgentModelOptionCache("idle"));
  const [reasoningEffort, setReasoningEffort] = useState(() => agent?.reasoning_effort ?? "");
  const [capabilities, setCapabilities] = useState<string[]>(() => agent?.capabilities ?? []);
  const [leanContext, setLeanContext] = useState(() => agent?.lean_context === true);
  const [submitError, setSubmitError] = useState<string | undefined>(undefined);
  const modelEntry = modelOptionCacheEntry(modelCache, adapter);

  useEffect(() => {
    loadAgentModelsRef.current = onLoadAgentModels;
  }, [onLoadAgentModels]);

  useEffect(() => {
    if (!agent || !opened) {
      return;
    }
    const nextLabel = agent.label ?? "";
    setLabel(nextLabel);
    setLabelTouched(!isSuggestedAgentLabel(nextLabel, agent.adapter, agent.model ?? "", agent.reasoning_effort ?? ""));
    setAdapter(agent.adapter);
    setModel(agent.model ?? "");
    setModelCache(emptyAgentModelOptionCache("idle"));
    setReasoningEffort(agent.reasoning_effort ?? "");
    setCapabilities(agent.capabilities);
    setLeanContext(agent.lean_context === true);
    setSubmitError(undefined);
  }, [
    agent?.id,
    agent?.label,
    agent?.adapter,
    agent?.model,
    agent?.reasoning_effort,
    agent?.capabilities.join(","),
    agent?.lean_context,
    opened,
  ]);

  useEffect(() => {
    if (!opened || !agent || !isAgentToolId(adapter) || modelEntry.status === "ready") {
      return;
    }
    let active = true;
    setModelCache((current) => setModelCacheEntry(current, adapter, { status: "loading", options: [] }));
    void loadAgentModelOptionCache((adapter) => loadAgentModelsRef.current(adapter), [adapter])
      .then((nextCache) => {
        if (!active) {
          return;
        }
        setModelCache((current) => setModelCacheEntry(current, adapter, nextCache[adapter]));
        setModel((current) => {
          const nextModel = firstModelForTool(nextCache, adapter);
          if (!labelTouched && current.trim().length === 0 && nextModel.length > 0) {
            setLabel(suggestAgentLabel(adapter as AgentToolId, nextModel, reasoningEffort));
          }
          return current.trim().length > 0
            ? current
            : nextModel;
        });
      })
      .catch(() => {
        if (active) {
          setModelCache((current) => setModelCacheEntry(current, adapter, { status: "empty", options: [] }));
        }
      });
    return () => {
      active = false;
    };
  }, [opened, agent?.id, adapter]);

  const selectedTool = agentToolForAdapter(adapter);
  const awaitingReasoningCatalog = adapter === "antigravity-cli" && modelEntry.status !== "ready";
  const reasoningOptions = awaitingReasoningCatalog && reasoningEffort ? [reasoningEffort] : agentReasoningOptions(adapter, model, modelEntry);
  const reasoningValid = reasoningOptions.includes(reasoningEffort);
  const effectiveReasoning = reasoningValid ? reasoningEffort : "none";
  const reasoningSelection = adapter === "antigravity-cli" && !reasoningValid ? null : effectiveReasoning;
  const toolData = agentToolSelectData(adapter);
  const modelData = agentModelSelectData(adapter, modelEntry.options, model);
  const modelPlaceholder = modelSelectPlaceholder(modelEntry.status, modelData, t);
  const modelDisabled = isModelSelectDisabled(modelEntry, modelData);
  const capabilityData = capabilitySelectData(capabilities);
  const canSubmit = agent !== null
    && adapter.length > 0
    && model.trim().length > 0
    && (adapter !== "antigravity-cli" || !awaitingReasoningCatalog && modelEntry.options.includes(model) && reasoningValid);

  function changeAdapter(value: string | null): void {
    const nextAdapter = value ?? adapter;
    setAdapter(nextAdapter);
    const nextTool = AGENT_TOOLS.find((tool) => tool.id === nextAdapter);
    if (!nextTool) {
      return;
    }
    setModel(firstModelForTool(modelCache, nextTool.id));
    setReasoningEffort((current) => (
      nextTool.supportsReasoning
        ? (current.trim().length > 0 && current !== "none" ? current : "high")
        : "none"
    ));
    if (!labelTouched) {
      const nextModel = firstModelForTool(modelCache, nextTool.id);
      const nextReasoning = nextTool.supportsReasoning ? (reasoningEffort === "none" ? "high" : reasoningEffort) : "none";
      setLabel(suggestAgentLabel(nextAdapter as AgentToolId, nextModel, nextReasoning));
    }
  }

  function changeModel(value: string): void {
    setModel(value);
    const nextEffort = agentReasoningOptions(adapter, value, modelEntry).includes(reasoningEffort) ? reasoningEffort : "none";
    setReasoningEffort(nextEffort);
    if (!labelTouched) {
      setLabel(suggestAgentLabel(adapter as AgentToolId, value, nextEffort));
    }
  }

  function changeReasoningEffort(value: string | null): void {
    const nextReasoningEffort = value ?? "high";
    setReasoningEffort(nextReasoningEffort);
    if (!labelTouched) {
      setLabel(suggestAgentLabel(adapter as AgentToolId, model, nextReasoningEffort));
    }
  }

  async function submit(): Promise<void> {
    if (!agent || !canSubmit) {
      return;
    }
    setSubmitError(undefined);
    try {
      await onSubmit(agent.id, {
        adapter,
        model: model.trim(),
        label: label.trim() || undefined,
        capabilities,
        reasoning_effort: selectedTool.supportsReasoning
          ? effectiveReasoning
          : "none",
        lean_context: leanContext,
      });
      showStudioSuccess("Agent 保存成功", label.trim() || agent.id);
    } catch (error) {
      const message = errorMessage(error, "保存 Agent 失败");
      setSubmitError(message);
      showStudioError("Agent 保存失败", message);
    }
  }

  return (
    <Stack gap="sm">
      <div data-studio-section="agent-edit-id-field">
        <Group gap="sm" align="center" data-studio-section="agent-edit-id-line">
          <Text fw={800}>{t("agentId")}</Text>
          <Text c="dimmed">{agent?.id ?? ""}</Text>
        </Group>
      </div>
      <TextInput
        data-studio-section="agent-edit-name-field"
        aria-label={t("agentName")}
        label={t("agentName")}
        value={label}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setLabel(value);
          setLabelTouched(value.trim().length > 0);
        }}
      />
      <div className="agent-create-field-grid">
        <Select
          data-studio-section="agent-edit-tool-select"
          aria-label={t("tool")}
          label={t("tool")}
          value={adapter}
          data={toolData}
          allowDeselect={false}
          onChange={changeAdapter}
        />
        <Select
          data-studio-section="agent-edit-model-select"
          aria-label={t("model")}
          label={t("model")}
          placeholder={modelPlaceholder}
          value={model}
          data={modelData}
          disabled={modelDisabled}
          nothingFoundMessage={t("noModelsFound")}
          allowDeselect={false}
          onChange={(value) => changeModel(value ?? model)}
        />
      </div>
      {selectedTool.supportsReasoning ? (
        <Select
          data-studio-section="agent-edit-reasoning-select"
          aria-label={t("reasoningEffort")}
          label={t("reasoningEffort")}
          value={reasoningSelection}
          placeholder="请选择思考强度"
          data={reasoningOptions}
          disabled={awaitingReasoningCatalog}
          allowDeselect={false}
          onChange={changeReasoningEffort}
        />
      ) : null}
      <MultiSelect
        data-studio-section="agent-edit-capabilities-select"
        aria-label={t("capabilities")}
        label={t("capabilities")}
        value={capabilities}
        data={capabilityData}
        clearable
        onChange={setCapabilities}
      />
      <LeanContextCheckbox checked={leanContext} onChange={setLeanContext}/>
      <Button type="button" disabled={busy || !canSubmit} onClick={() => void submit()}>
        {t("saveChanges")}
      </Button>
      {adapter === "antigravity-cli" && !canSubmit ? <Text size="sm" c="dimmed">{awaitingReasoningCatalog ? "请等待模型目录加载完成后保存；原思考强度已保留。" : "请重新选择当前模型支持的思考强度。"}</Text> : null}
      {submitError ? <Alert color="red" variant="light" role="alert">{submitError}</Alert> : null}
    </Stack>
  );
}

function LeanContextCheckbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }): ReactElement {
  return <Checkbox data-studio-section="agent-lean-context" size="xs" checked={checked} onChange={(event) => onChange(event.currentTarget.checked)}
    label="精简加载" description="直接调用和工作流里不加载这个 CLI 的 skills、插件、MCP 和 hooks，少花固定 token；个人与项目指令照常生效。"/>;
}

function agentToolSelectData(
  currentAdapter: string,
): Array<{ value: string; label: string }> {
  const options = AGENT_TOOLS.map((tool) => ({
    value: tool.id,
    label: tool.label,
  }));
  return currentAdapter && !AGENT_TOOLS.some((tool) => tool.id === currentAdapter)
    ? [...options, { value: currentAdapter, label: currentAdapter }]
    : options;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : fallback;
}

function agentActionSuccessTitle(action: "delete" | "enable" | "disable"): string {
  if (action === "delete") return "Agent 删除成功";
  return action === "enable" ? "Agent 已启用" : "Agent 已停用";
}

function agentActionFailureTitle(action: "delete" | "enable" | "disable"): string {
  if (action === "delete") return "Agent 删除失败";
  return action === "enable" ? "Agent 启用失败" : "Agent 停用失败";
}

function agentModelSelectData(
  adapter: string,
  modelOptions: string[],
  currentModel: string,
): Array<{ value: string; label: string }> {
  const values = uniqueValues(
    currentModel.trim().length > 0
      ? [...modelOptions, currentModel]
      : modelOptions,
  );
  return values.map((value) => ({ value, label: modelOptionLabel(value) }));
}

export function modelOptionLabel(model: string): string {
  const withoutVariant = model.trim().replace(/\[[^\]]+\]$/, "");
  const segment = withoutVariant.split("/").filter(Boolean).at(-1) ?? withoutVariant;
  const claudeModel = segment.match(/(claude-(?:opus|sonnet|haiku)-.+)$/i)?.[1];
  return modelDisplayName(claudeModel ?? segment);
}

function modelOptionsFromPayload(payload: StudioAgentModelListPayload): string[] {
  const discoveredModels = payload.status === "discovered" ? payload.models.filter(Boolean) : [];
  return uniqueValues(discoveredModels);
}

export async function loadAgentModelOptionCache(
  onLoadAgentModels: (adapter: string) => Promise<StudioAgentModelListPayload>,
  toolIds: AgentToolId[],
): Promise<AgentModelOptionCache> {
  const cache = emptyAgentModelOptionCache("idle");
  await Promise.all(toolIds.map(async (toolId) => {
    try {
      const payload = await onLoadAgentModels(toolId);
      const options = modelOptionsFromPayload(payload);
      cache[toolId] = {
        status: options.length > 0 ? "ready" : "empty",
        options,
        ...(payload.modelReasoningEfforts ? { modelReasoningEfforts: payload.modelReasoningEfforts } : {}),
      };
    } catch {
      cache[toolId] = {
        status: "empty",
        options: [],
      };
    }
  }));
  return cache;
}

export function agentReasoningOptions(adapter: string, model: string, entry: AgentModelOptionCacheEntry): string[] {
  if (entry.modelReasoningEfforts) return entry.modelReasoningEfforts[model] ?? ["none"];
  return adapter === "antigravity-cli" ? ["none"] : REASONING_EFFORT_OPTIONS;
}

function setModelCacheEntry(
  cache: AgentModelOptionCache,
  adapter: AgentToolId,
  entry: AgentModelOptionCacheEntry,
): AgentModelOptionCache {
  return {
    ...cache,
    [adapter]: entry,
  };
}

function emptyAgentModelOptionCache(status: ModelSelectStatus): AgentModelOptionCache {
  return AGENT_TOOLS.reduce((cache, tool) => ({
    ...cache,
    [tool.id]: {
      status,
      options: [],
    },
  }), {} as AgentModelOptionCache);
}

function modelOptionCacheEntry(
  cache: AgentModelOptionCache,
  adapter: string,
): AgentModelOptionCacheEntry {
  return isAgentToolId(adapter) ? cache[adapter] : { status: "empty", options: [] };
}

function firstModelForTool(cache: AgentModelOptionCache, adapter: string): string {
  return modelOptionCacheEntry(cache, adapter).options[0] ?? "";
}

function isModelSelectDisabled(
  entry: AgentModelOptionCacheEntry,
  data: Array<{ value: string; label: string }>,
): boolean {
  return entry.status !== "ready" && data.length === 0;
}

function modelSelectPlaceholder(
  status: ModelSelectStatus,
  data: Array<{ value: string; label: string }>,
  t: (key: StudioCopyKey) => string,
): string {
  if (status === "loading" && data.length === 0) {
    return t("loadingModels");
  }
  if (data.length === 0) {
    return t("noModelsFound");
  }
  return t("selectModel");
}

function uniqueValues(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function capabilitySelectData(currentCapabilities: string[]): Array<{ value: string; label: string }> {
  const values = new Set([...AGENT_CAPABILITY_OPTIONS, ...currentCapabilities]);
  return Array.from(values, (value) => ({ value, label: workflowStageLabel(value) }));
}

function agentToolById(toolId: AgentToolId): AgentToolOption {
  return AGENT_TOOLS.find((tool) => tool.id === toolId) ?? AGENT_TOOLS[0];
}

function agentToolForAdapter(adapter: string): Omit<AgentToolOption, "id"> & { id: string } {
  return AGENT_TOOLS.find((tool) => tool.id === adapter) ?? {
    id: adapter,
    label: adapter,
    supportsReasoning: false,
  };
}

function isAgentToolId(value: string | null): value is AgentToolId {
  return AGENT_TOOLS.some((tool) => tool.id === value);
}

export function suggestAgentLabel(toolId: AgentToolId | string, model: string, reasoningEffort = ""): string {
  return [agentToolDisplayName(toolId), modelDisplayName(model), reasoningDisplayName(reasoningEffort)]
    .filter(Boolean)
    .join(" ")
    .trim();
}

function isSuggestedAgentLabel(label: string | undefined, toolId: string, model: string, reasoningEffort: string): boolean {
  const normalized = label?.trim();
  if (!normalized) return true;
  return normalized === suggestAgentLabel(toolId, model, reasoningEffort)
    || normalized === suggestAgentLabel(toolId, model);
}

function agentToolDisplayName(toolId: AgentToolId | string): string {
  switch (toolId) {
    case "antigravity-cli":
      return "Antigravity";
    case "codex-cli":
      return "Codex";
    case "claude-code-cli":
      return "Claude";
    case "opencode-cli":
      return "OpenCode";
    default:
      return toolId;
  }
}

function reasoningDisplayName(reasoningEffort: string): string {
  const value = reasoningEffort.trim();
  if (!value || value === "none") return "";
  return value.slice(0, 1).toUpperCase() + value.slice(1);
}

function modelDisplayName(model: string): string {
  const segment = model.split("/").filter(Boolean).at(-1) ?? model;
  const parts = segment.split(/[-_]+/).filter(Boolean);
  const displayParts: string[] = [];
  for (const part of parts) {
    if (/^\d+$/.test(part) && /^\d+$/.test(displayParts.at(-1) ?? "")) {
      displayParts[displayParts.length - 1] = `${displayParts.at(-1)}.${part}`;
    } else {
      displayParts.push(part);
    }
  }
  return displayParts.map((part) => modelDisplayNamePart(part)).join(" ");
}

function modelDisplayNamePart(part: string): string {
  if (/^(gpt|glm|mimo)$/i.test(part)) {
    return part.toUpperCase();
  }
  if (/^v\d+/i.test(part)) {
    return part.toUpperCase();
  }
  return `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
}

function agentDisplayName(agent: { id: string; label?: string }): string {
  const label = agent.label?.trim();
  return label && label !== agent.id ? label : agent.id;
}

function agentToolModelLabel(agent: { adapter: string; model?: string }): string {
  return [agent.adapter, agent.model].filter((value): value is string => typeof value === "string" && value.length > 0).join(" · ");
}

function PanelHeader({ title, meta }: { title: string; meta: string }): ReactElement {
  return (
    <Group justify="space-between" align="flex-start" gap="md">
      <Title order={2} size="h3">{title}</Title>
      <Text size="sm" c="dimmed" fw={700}>{meta}</Text>
    </Group>
  );
}

function agentStatusLabel(status: string, t: (key: StudioCopyKey) => string): string {
  if (status === "enabled") {
    return t("enabledStatus");
  }
  if (status === "disabled") {
    return t("disabledStatus");
  }
  return status;
}
