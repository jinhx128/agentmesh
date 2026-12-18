import {
  ActionIcon,
  Alert,
  Box,
  Button,
  Group,
  MultiSelect,
  SimpleGrid,
  Switch,
  Tabs,
  Text,
  TextInput,
} from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import { HelpTooltip } from "../workspaces/HelpHint.js";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import type {
  StudioAdvancedSettingsPayload,
  StudioAdvancedSettingsUpdateRequest,
  StudioDefaultStageAgentsConfig,
  StudioStageType,
} from "../../api/advanced-settings.js";
import type {
  StudioAgentSummary,
} from "../../api/agents.js";

const MAX_FANOUT_AGENTS = 6;
const MAX_EXECUTE_AGENTS = 1;
const MAX_FALLBACK_AGENTS = 3;
const STAGE_TYPES: StudioStageType[] = ["plan", "execute", "verify", "review", "decide"];
const ALLOW_AUTO_DISPATCH_HELP = "开启后，Studio 可以自动分发满足执行策略的阶段；关闭后需要手动触发分发。";
const REQUIRE_USER_GATE_HELP = "开启后，推进关键步骤前需要用户确认；关闭后按当前执行策略继续运行。";
type StageDefaultAgentFields = Record<StudioStageType, string[]>;
type AdvancedTabId = "user-defaults" | "stage-defaults" | "fallback";

const ADVANCED_TAB_META: Record<AdvancedTabId, StudioCopyKey> = {
  "user-defaults": "advancedUserMeta",
  "stage-defaults": "advancedStageMeta",
  fallback: "advancedFallbackMeta",
};

export type AdvancedSettingsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; settings: StudioAdvancedSettingsPayload };

export interface AdvancedSettingsPanelProps {
  state: AdvancedSettingsState;
  agents: StudioAgentSummary[];
  onSaveAdvancedSettings: (request: StudioAdvancedSettingsUpdateRequest) => Promise<StudioAdvancedSettingsPayload>;
}

export function AdvancedSettingsPanel({
  state,
  agents,
  onSaveAdvancedSettings,
}: AdvancedSettingsPanelProps): ReactElement {
  const { t } = useStudioCopy();
  const initialFormSettings = state.status === "ready" ? state.settings.resolved : undefined;
  const [retryAttempts, setRetryAttempts] = useState(() => numberText(initialFormSettings?.run_defaults.retry_attempts));
  const [adapterTimeout, setAdapterTimeout] = useState(() => numberText(initialFormSettings?.run_defaults.adapter_timeout_secs));
  const [allowAutoDispatch, setAllowAutoDispatch] = useState(() => initialFormSettings?.execution_policy.allow_auto_dispatch ?? false);
  const [requireUserGate, setRequireUserGate] = useState(() => initialFormSettings?.execution_policy.require_user_gate ?? false);
  const [advancedTab, setAdvancedTab] = useState<AdvancedTabId>("user-defaults");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const settings = state.status === "ready" ? state.settings : undefined;

  useEffect(() => {
    if (!settings) {
      return;
    }
    const formSettings = settings.resolved;
    setRetryAttempts(numberText(formSettings.run_defaults.retry_attempts));
    setAdapterTimeout(numberText(formSettings.run_defaults.adapter_timeout_secs));
    setAllowAutoDispatch(formSettings.execution_policy.allow_auto_dispatch ?? false);
    setRequireUserGate(formSettings.execution_policy.require_user_gate ?? false);
    setErrorMessage(undefined);
  }, [settings]);

  async function save(): Promise<void> {
    setBusy(true);
    setErrorMessage(undefined);
    try {
      await onSaveAdvancedSettings({
        run_defaults: {
          retry_attempts: optionalInteger(retryAttempts),
          adapter_timeout_secs: optionalInteger(adapterTimeout),
        },
        execution_policy: {
          allow_auto_dispatch: allowAutoDispatch,
          require_user_gate: requireUserGate,
        },
      });
      showStudioSuccess("高级设置已保存");
    } catch (error) {
      const message = readableError(error, "高级设置保存失败");
      setErrorMessage(message);
      showStudioError("高级设置保存失败", message);
    } finally {
      setBusy(false);
    }
  }

  if (state.status === "loading") {
    return (
      <Box component="section" className="settings-body-page settings-advanced-page" data-studio-section="advanced-settings">
        <Alert variant="light">{t("loadingConfig")}</Alert>
      </Box>
    );
  }

  if (state.status === "error") {
    return (
      <Box component="section" className="settings-body-page settings-advanced-page" data-studio-section="advanced-settings">
        <PanelHeader meta={t("noConfig")} />
        <Alert color="red" variant="light">{state.message}</Alert>
      </Box>
    );
  }

  if (!settings) {
    throw new Error("advanced settings must be loaded");
  }
  const formSettings = settings.resolved;
  return (
    <Box component="section" className="settings-body-page settings-advanced-page" data-studio-section="advanced-settings">
      {state.settings.diagnostics.map((diagnostic) => (
        <Alert color="yellow" variant="light" key={diagnostic.message}>{diagnostic.message}</Alert>
      ))}
      {errorMessage ? <Alert color="red" variant="light">{errorMessage}</Alert> : null}
      <Tabs
        value={advancedTab}
        onChange={(value) => setAdvancedTab(isAdvancedTab(value) ? value : "user-defaults")}
        keepMounted
        keepMountedMode="display-none"
        data-studio-section="advanced-settings-tabs"
      >
        <div className="settings-tabs-toolbar">
          <Tabs.List className="settings-tab-list">
            <Tabs.Tab value="user-defaults">{t("userDefaults")}</Tabs.Tab>
          </Tabs.List>
          <PanelHeader meta={t(ADVANCED_TAB_META[advancedTab])} />
        </div>
        <Tabs.Panel value="user-defaults" pt="md">
          <div className="settings-card settings-form-card" data-studio-section="advanced-user-defaults-tab">
            <div className="settings-form-card-body">
              <div className="agent-create-field-grid">
                <TextInput
                  label={t("retryAttempts")}
                  aria-label={t("retryAttempts")}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={retryAttempts}
                  onChange={(event) => setRetryAttempts(sanitizeIntegerText(event.currentTarget.value))}
                />
                <TextInput
                  label={t("adapterTimeout")}
                  aria-label={t("adapterTimeout")}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={adapterTimeout}
                  onChange={(event) => setAdapterTimeout(sanitizeIntegerText(event.currentTarget.value))}
                />
              </div>
            </div>
            <AdvancedSwitchRow
              label={t("allowAutoDispatch")}
              help={ALLOW_AUTO_DISPATCH_HELP}
              section="advanced-allow-auto-dispatch-help"
              checked={allowAutoDispatch}
              onChange={setAllowAutoDispatch}
            />
            <AdvancedSwitchRow
              label={t("requireUserGate")}
              help={REQUIRE_USER_GATE_HELP}
              section="advanced-require-user-gate-help"
              checked={requireUserGate}
              onChange={setRequireUserGate}
            />
          </div>
        </Tabs.Panel>
      </Tabs>
      <div className="settings-actions-row">
        <Text size="xs" c="dimmed" className="settings-actions-path">
          {t("userConfig")}：{state.settings.user_config_path}
        </Text>
        <Button type="button" size="sm" disabled={busy} onClick={() => void save()}>
          {t("saveAdvancedSettings")}
        </Button>
      </div>
    </Box>
  );
}

function PanelHeader({ meta }: { meta: string }): ReactElement {
  return (
    <div className="settings-panel-meta-row">
      <Text size="sm" c="dimmed" fw={600} className="settings-panel-meta">{meta}</Text>
    </div>
  );
}

function readableError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : fallback;
}

interface AdvancedSwitchRowProps {
  label: string;
  help: string;
  section: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function AdvancedSwitchRow({
  label,
  help,
  section,
  checked,
  onChange,
}: AdvancedSwitchRowProps): ReactElement {
  return (
    <div className="general-setting-row">
      <Group gap={6} align="center" wrap="nowrap">
        <Text size="sm" fw={500}>{label}</Text>
        <HelpTooltip title={label} label={help} width={280} position="right">
          <ActionIcon
            aria-label={`${label}说明`}
            color="gray"
            data-studio-section={section}
            radius="xl"
            size={18}
            type="button"
            variant="outline"
            style={{ fontSize: 12, lineHeight: 1, cursor: "pointer" }}
          >
            ?
          </ActionIcon>
        </HelpTooltip>
      </Group>
      <Switch
        size="sm"
        aria-label={label}
        checked={checked}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </div>
  );
}

function optionalAgentList(values: string[]): string[] | null {
  return values.length > 0 ? values : null;
}

function stageDefaultAgentsFromConfig(config: StudioDefaultStageAgentsConfig | undefined): StageDefaultAgentFields {
  return Object.fromEntries(
    STAGE_TYPES.map((stage) => [stage, config?.stage_types[stage]?.agents ?? []]),
  ) as StageDefaultAgentFields;
}

function stageDefaultAgentLists(fields: StageDefaultAgentFields): string[][] {
  return STAGE_TYPES.map((stage) => fields[stage]);
}

function stageTypeAgentLists(stageTypes: StudioDefaultStageAgentsConfig["stage_types"]): string[][] {
  return STAGE_TYPES.map((stage) => stageTypes[stage]?.agents ?? []);
}

function maxAgentsForStageDefaults(stage: StudioStageType): number {
  return stage === "execute" ? MAX_EXECUTE_AGENTS : MAX_FANOUT_AGENTS;
}

function isAdvancedTab(value: string | null): value is AdvancedTabId {
  return value === "user-defaults" || value === "stage-defaults" || value === "fallback";
}

function limitSelection(values: string[], maxValues: number): string[] {
  return values.slice(0, maxValues);
}

function agentSelectOptions(
  agents: StudioAgentSummary[],
  ...configuredValues: Array<string[] | undefined>
): Array<{ value: string; label: string }> {
  const labelsById = new Map<string, string>();
  for (const agent of agents) {
    labelsById.set(agent.id, agentOptionLabel(agent));
  }
  for (const values of configuredValues) {
    for (const value of values ?? []) {
      if (!labelsById.has(value)) {
        labelsById.set(value, value);
      }
    }
  }
  return Array.from(labelsById, ([value, label]) => ({ value, label }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

function agentOptionLabel(agent: StudioAgentSummary): string {
  const label = agent.label?.trim();
  return label && label !== agent.id ? label : agent.id;
}

function optionalInteger(value: string): number | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Number.parseInt(trimmed, 10) : null;
}

function sanitizeIntegerText(value: string): string {
  return value.replace(/\D/g, "");
}

function numberText(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}
