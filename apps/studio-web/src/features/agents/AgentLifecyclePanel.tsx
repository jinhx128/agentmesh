import {
  Alert,
  Button,
  Card,
  Group,
  Modal,
  Paper,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import { viewStateLabel } from "../../app/status-labels.js";
import { HelpHint } from "../workspaces/HelpHint.js";
import { CONTEXT_LEVEL_HELP, contextLevelForAdapter, contextLevelOptions } from "./context-level.js";
import { isSuggestedName, modelDisplayName, suggestMemberName } from "../member-name.js";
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
const AGENT_TIMEOUT_DEFAULT_VALUE = "";
const AGENT_TIMEOUT_OPTIONS = [
  { value: AGENT_TIMEOUT_DEFAULT_VALUE, label: "跟随 Run 默认" },
  ...["60", "120", "300", "600", "900", "1800", "2700", "3600"].map((value) => ({
    value,
    label: `${value} 秒`,
  })),
];
const AGENT_TIMEOUT_HELP = "单次调用此 Agent 的超时秒数；不设置时跟随 Run 设置的 Agent 超时（默认 900 秒）。CLI 显式超时或工作流 fallback 自带的超时会优先生效。";

function agentTimeoutSelectData(current: number | undefined): Array<{ value: string; label: string }> {
  if (current === undefined) {
    return AGENT_TIMEOUT_OPTIONS;
  }
  const value = String(current);
  return AGENT_TIMEOUT_OPTIONS.some((option) => option.value === value)
    ? AGENT_TIMEOUT_OPTIONS
    : [...AGENT_TIMEOUT_OPTIONS, { value, label: `${current} 秒` }];
}

type ModelSelectStatus = "idle" | "loading" | "ready" | "empty";
type AgentModelOptionCacheEntry = {
  status: ModelSelectStatus;
  options: string[];
  modelReasoningEfforts?: Record<string, string[]>;
  modelLabels?: Record<string, string>;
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
  /** Embedded renderers can place the create action in a resource section header owned by the parent page. */
  renderEmbeddedHeader?: (openCreate: () => void) => ReactNode;
}

export function AgentLifecyclePanel({
  state,
  embedded = false,
  onCreateAgent,
  onAgentAction,
  onLoadAgentModels,
  renderEmbeddedHeader,
}: AgentLifecyclePanelProps): ReactElement {
  const { t } = useStudioCopy();
  const [toolId, setToolId] = useState<AgentToolId>("codex-cli");
  const loadAgentModelsRef = useRef(onLoadAgentModels);
  const [model, setModel] = useState("");
  const [createModelCache, setCreateModelCache] = useState<AgentModelOptionCache>(() => emptyAgentModelOptionCache("idle"));
  const [reasoningEffort, setReasoningEffort] = useState("none");
  const [timeoutSeconds, setTimeoutSeconds] = useState(AGENT_TIMEOUT_DEFAULT_VALUE);
  const [contextLevel, setContextLevel] = useState<"full" | "skills" | "lean">("skills");
  const [agentName, setAgentName] = useState(suggestAgentLabel("codex-cli", "", "none"));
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
  const createModelData = agentModelSelectData(toolId, createModelEntry.options, model, createModelEntry.modelLabels);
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
    setContextLevel(current => contextLevelForAdapter(current, nextToolId, "direct"));
    setModel(nextModel);
    const options = agentReasoningOptions(nextToolId, nextModel, modelOptionCacheEntry(createModelCache, nextToolId));
    const nextEffort = options.includes(reasoningEffort) ? reasoningEffort : "none";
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
    const nextReasoningEffort = value ?? "none";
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
    setReasoningEffort("none");
    setTimeoutSeconds(AGENT_TIMEOUT_DEFAULT_VALUE);
    setContextLevel("skills");
    setAgentName(suggestAgentLabel(nextToolId, "", "none"));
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
      ...(timeoutSeconds === AGENT_TIMEOUT_DEFAULT_VALUE ? {} : { timeout_seconds: Number(timeoutSeconds) }),
      context_level: contextLevel,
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

  async function agentAction(action: "delete", id: string): Promise<boolean> {
    setBusyAction(`${action}:${id}`);
    try {
      await onAgentAction({ action, agentId: id });
      showStudioSuccess("Agent 删除成功");
      return true;
    } catch (error) {
      const message = errorMessage(error, "Agent 删除失败");
      setDeleteError(message);
      showStudioError("Agent 删除失败", message);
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
  const openCreate = () => {
    setCreateError(undefined);
    setCreateModalOpen(true);
  };
  const content = (
    <>
      {embedded ? null : (
        <PanelHeader title="Agent Lifecycle" meta={state.status === "ready" ? `${t("agents")} · ${agents.length}` : viewStateLabel(state.status)} />
      )}
      {state.status === "error" ? (
        <Alert mt="md" color="red" variant="light">{state.message}</Alert>
      ) : null}
      {embedded && renderEmbeddedHeader ? renderEmbeddedHeader(openCreate) : (
        <Group mt={embedded ? 0 : "md"} justify="flex-end" data-studio-section="agent-create-entry">
          <Button type="button" data-studio-section="agent-create-open" onClick={openCreate}>
            {t("createAgent")}
          </Button>
        </Group>
      )}
      <Modal
        opened={createModalOpen}
        onClose={() => {
          if (busyAction !== "create") {
            setCreateModalOpen(false);
          }
        }}
        title={t("createAgent")}
        centered
        size={580}
        classNames={{ content: "agent-form-modal", body: "agent-form-modal-body" }}
        data-studio-section="agent-create-modal"
      >
        <AgentFormLayout
          busy={busyAction !== null}
          error={createError}
          submitLabel={t("createAgent")}
          submitDisabled={busyAction !== null || !canCreate}
          submitSection="agent-create-submit"
          onCancel={() => { if (busyAction === null) setCreateModalOpen(false); }}
          onSubmit={() => void createAgent()}
        >
          <AgentFormSection title="基本信息">
            <TextInput
              data-studio-section="agent-create-name-field"
              aria-label={t("agentName")}
              label={t("agentName")}
              placeholder={suggestedAgentLabel}
              value={agentName}
              onChange={(event) => changeAgentName(event.currentTarget.value)}
            />
          </AgentFormSection>
          <AgentFormSection title="工具与模型">
            <div className="agent-form-field-row">
              <Select
                data-studio-section="agent-create-tool-select"
                aria-label={t("tool")}
                label={t("tool")}
                value={toolId}
                data={createToolData}
                allowDeselect={false}
                onChange={changeTool}
              />
              <Select
                data-studio-section="agent-create-model-select"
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
            </div>
          </AgentFormSection>
          <AgentFormSection title="运行配置">
            <div className="agent-form-field-row">
              {selectedTool.supportsReasoning ? <Select
                data-studio-section="agent-create-reasoning-select"
                aria-label={t("reasoningEffort")}
                label={t("reasoningEffort")}
                value={effectiveReasoning}
                data={reasoningSelectData(createReasoningOptions)}
                allowDeselect={false}
                onChange={changeReasoningEffort}
              /> : null}
              <ContextLevelSelect section="agent-create-context-level" adapter={toolId} surface="direct" value={contextLevel} onChange={setContextLevel}/>
            </div>
            <div className="agent-form-field-row">
              <Select
                data-studio-section="agent-create-timeout-select"
                aria-label="Agent 超时秒数"
                label={<span className="agent-context-level-label">Agent 超时秒数<HelpHint title="Agent 超时秒数" width={360} label={AGENT_TIMEOUT_HELP}/></span>}
                value={timeoutSeconds}
                data={agentTimeoutSelectData(undefined)}
                allowDeselect={false}
                onChange={(value) => setTimeoutSeconds(value ?? AGENT_TIMEOUT_DEFAULT_VALUE)}
              />
            </div>
          </AgentFormSection>
        </AgentFormLayout>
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
                    <Text fw={800}>{displayName}</Text>
                    <Text size="sm" c="dimmed">{details}</Text>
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

function AgentFormLayout({
  busy,
  error,
  notice,
  submitLabel,
  submitDisabled,
  submitSection,
  onCancel,
  onSubmit,
  children,
}: {
  busy: boolean;
  error?: string;
  notice?: ReactNode;
  submitLabel: string;
  submitDisabled: boolean;
  submitSection: string;
  onCancel?: () => void;
  onSubmit: () => void;
  children: ReactNode;
}): ReactElement {
  const { t } = useStudioCopy();
  return (
    <form
      className="agent-form-layout"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !submitDisabled) {
          onSubmit();
        }
      }}
    >
      <div className="agent-form-content">{children}</div>
      <div className="agent-form-footer">
        {error ? <Alert color="red" variant="light" role="alert">{error}</Alert> : null}
        {notice}
        <Group className="agent-form-actions" gap="sm" justify="flex-end">
          {onCancel ? (
            <Button type="button" variant="default" disabled={busy} onClick={onCancel}>
              {t("cancel")}
            </Button>
          ) : null}
          <Button
            type="submit"
            data-studio-section={submitSection}
            loading={busy}
            disabled={busy || submitDisabled}
          >
            {submitLabel}
          </Button>
        </Group>
      </div>
    </form>
  );
}

function AgentFormSection({ title, children }: { title: string; children: ReactNode }): ReactElement {
  return (
    <section className="agent-form-section">
      <Text component="h3" className="agent-form-section-title">{title}</Text>
      <Stack gap="sm">{children}</Stack>
    </section>
  );
}

export interface AgentEditableSummary {
  id: string;
  label?: string;
  adapter: string;
  model?: string;
  reasoning_effort?: string;
  timeout_seconds?: number;
  context_level?: "full" | "skills" | "lean";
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
      onClose={() => {
        if (!busy) {
          onClose();
        }
      }}
      title={t("editAgent")}
      centered
      size={580}
      classNames={{ content: "agent-form-modal", body: "agent-form-modal-body" }}
      data-studio-section="agent-edit-modal"
    >
      <AgentEditForm
        key={agent?.id ?? "empty"}
        opened={opened}
        agent={agent}
        busy={busy}
        onCancel={onClose}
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
  onCancel,
  onSubmit,
  onLoadAgentModels,
}: {
  opened: boolean;
  agent: AgentEditableSummary | null;
  busy: boolean;
  onCancel?: () => void;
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
  const [reasoningEffort, setReasoningEffort] = useState(() => agent?.reasoning_effort ?? "none");
  const [timeoutSeconds, setTimeoutSeconds] = useState(() => agent?.timeout_seconds === undefined ? AGENT_TIMEOUT_DEFAULT_VALUE : String(agent.timeout_seconds));
  const [contextLevel, setContextLevel] = useState<"full" | "skills" | "lean">(() => contextLevelForAdapter(agent?.context_level ?? "skills", agent?.adapter ?? "", "direct"));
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
    setReasoningEffort(agent.reasoning_effort ?? "none");
    setTimeoutSeconds(agent.timeout_seconds === undefined ? AGENT_TIMEOUT_DEFAULT_VALUE : String(agent.timeout_seconds));
    setContextLevel(contextLevelForAdapter(agent.context_level ?? "skills", agent.adapter, "direct"));
    setSubmitError(undefined);
  }, [
    agent?.id,
    agent?.label,
    agent?.adapter,
    agent?.model,
    agent?.reasoning_effort,
    agent?.timeout_seconds,
    agent?.context_level,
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
  const modelData = agentModelSelectData(adapter, modelEntry.options, model, modelEntry.modelLabels);
  const modelPlaceholder = modelSelectPlaceholder(modelEntry.status, modelData, t);
  const modelDisabled = isModelSelectDisabled(modelEntry, modelData);
  const canSubmit = agent !== null
    && adapter.length > 0
    && model.trim().length > 0
    && (adapter !== "antigravity-cli" || !awaitingReasoningCatalog && modelEntry.options.includes(model) && reasoningValid);

  function changeAdapter(value: string | null): void {
    const nextAdapter = value ?? adapter;
    setAdapter(nextAdapter);
    setContextLevel(current => contextLevelForAdapter(current, nextAdapter, "direct"));
    const nextTool = AGENT_TOOLS.find((tool) => tool.id === nextAdapter);
    if (!nextTool) {
      return;
    }
    setModel(firstModelForTool(modelCache, nextTool.id));
    setReasoningEffort((current) => (
      nextTool.supportsReasoning
        ? (current.trim().length > 0 ? current : "none")
        : "none"
    ));
    if (!labelTouched) {
      const nextModel = firstModelForTool(modelCache, nextTool.id);
      const nextReasoning = nextTool.supportsReasoning ? (reasoningEffort.trim().length > 0 ? reasoningEffort : "none") : "none";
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
    const nextReasoningEffort = value ?? "none";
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
        reasoning_effort: selectedTool.supportsReasoning
          ? effectiveReasoning
          : "none",
        ...(timeoutSeconds === AGENT_TIMEOUT_DEFAULT_VALUE
          ? agent.timeout_seconds === undefined ? {} : { timeout_seconds: null }
          : { timeout_seconds: Number(timeoutSeconds) }),
        context_level: contextLevel,
      });
      showStudioSuccess("Agent 保存成功", label.trim() || agent.id);
    } catch (error) {
      const message = errorMessage(error, "保存 Agent 失败");
      setSubmitError(message);
      showStudioError("Agent 保存失败", message);
    }
  }

  return (
    <AgentFormLayout
      busy={busy}
      error={submitError}
      notice={adapter === "antigravity-cli" && !canSubmit ? (
        <Text className="agent-form-notice" size="sm" c="dimmed">
          {awaitingReasoningCatalog ? "请等待模型目录加载完成后保存；原思考强度已保留。" : "请重新选择当前模型支持的思考强度。"}
        </Text>
      ) : null}
      submitLabel={t("saveChanges")}
      submitDisabled={!canSubmit}
      submitSection="agent-edit-submit"
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <div className="agent-edit-id-line" data-studio-section="agent-edit-id-field">
        <Text component="span" size="xs" fw={700} c="dimmed">{t("agentId")}</Text>
        <Text component="span" size="xs" c="dimmed" ff="monospace" data-studio-section="agent-edit-id-line">{agent?.id ?? ""}</Text>
      </div>
      <AgentFormSection title="基本信息">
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
      </AgentFormSection>
      <AgentFormSection title="工具与模型">
        <div className="agent-form-field-row">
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
      </AgentFormSection>
      <AgentFormSection title="运行配置">
        <div className="agent-form-field-row">
          {selectedTool.supportsReasoning ? (
            <Select
              data-studio-section="agent-edit-reasoning-select"
              aria-label={t("reasoningEffort")}
              label={t("reasoningEffort")}
              value={reasoningSelection}
              placeholder="请选择思考强度"
              data={reasoningSelectData(reasoningOptions)}
              disabled={awaitingReasoningCatalog}
              allowDeselect={false}
              onChange={changeReasoningEffort}
            />
          ) : null}
          <ContextLevelSelect section="agent-edit-context-level" adapter={adapter} surface="direct" value={contextLevel} onChange={setContextLevel}/>
        </div>
        <div className="agent-form-field-row">
          <Select
            data-studio-section="agent-edit-timeout-select"
            aria-label="Agent 超时秒数"
            label={<span className="agent-context-level-label">Agent 超时秒数<HelpHint title="Agent 超时秒数" width={360} label={AGENT_TIMEOUT_HELP}/></span>}
            value={timeoutSeconds}
            data={agentTimeoutSelectData(agent?.timeout_seconds)}
            allowDeselect={false}
            onChange={(value) => setTimeoutSeconds(value ?? AGENT_TIMEOUT_DEFAULT_VALUE)}
          />
        </div>
      </AgentFormSection>
    </AgentFormLayout>
  );
}

function ContextLevelSelect({ section, adapter, surface, value, onChange }: { section: string; adapter: string; surface: "direct" | "conversation"; value: "full" | "skills" | "lean"; onChange: (value: "full" | "skills" | "lean") => void }): ReactElement {
  return <Select data-studio-section={section} aria-label="上下文加载" label={<span className="agent-context-level-label">上下文加载<HelpHint title="上下文加载" width={360} label={CONTEXT_LEVEL_HELP}/></span>}
    value={value} data={contextLevelOptions(adapter, surface)} allowDeselect={false} onChange={next => { if (next) onChange(next as "full" | "skills" | "lean"); }}/>;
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

function agentModelSelectData(
  adapter: string,
  modelOptions: string[],
  currentModel: string,
  modelLabels?: Record<string, string>,
): Array<{ value: string; label: string }> {
  const values = uniqueValues(
    currentModel.trim().length > 0
      ? [...modelOptions, currentModel]
      : modelOptions,
  );
  return values.map((value) => ({ value, label: modelLabels?.[value] || value }));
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
        ...(payload.modelLabels ? { modelLabels: payload.modelLabels } : {}),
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

function reasoningSelectData(options: string[]): Array<{ value: string; label: string }> {
  return options.map(value => ({ value, label: value === "none" ? "工具默认" : value }));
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
  return suggestMemberName(toolId, model, reasoningEffort);
}

function isSuggestedAgentLabel(label: string | undefined, toolId: string, model: string, reasoningEffort: string): boolean {
  return isSuggestedName(label, toolId, model, reasoningEffort);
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
