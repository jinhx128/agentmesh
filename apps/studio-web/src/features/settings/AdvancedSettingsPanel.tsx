import {
  Alert,
  Box,
  Group,
  Switch,
  Text,
} from "@mantine/core";
import { useState, type ReactElement } from "react";
import { HelpHint } from "../workspaces/HelpHint.js";
import { MemberSelect } from "../workspaces/MemberSelect.js";
import { useStudioCopy } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import type {
  StudioAdvancedSettingsPayload,
  StudioAdvancedSettingsUpdateRequest,
} from "../../api/advanced-settings.js";

const ALLOW_AUTO_DISPATCH_HELP = "开启后，系统会把阶段自动分发给对应的 Agent 执行；关闭后，分发、重试、恢复都会被拒绝，需要手动处理。只影响之后新建的 Run。";
const REQUIRE_USER_GATE_HELP = "开启后，新建 Run 的决策阶段（decide）必须由你本人确认：运行会停在决策阶段等你处理，Agent 只汇总待决事项和建议，不代替你拍板。只影响之后新建的 Run。";
const RETRY_ATTEMPTS_HELP = "单个阶段失败后允许手动重试的最多次数；0 表示不允许重试，默认 1 次。只影响之后新建的 Run。";
const ADAPTER_TIMEOUT_HELP = "分发阶段时单次调用 Agent 的默认超时秒数，不是整次 Run 的总时长；默认 900 秒，Agent 或工作流自己配置了超时时优先它们。只影响之后新建的 Run。";
const MAX_FANOUT_CONCURRENCY_HELP = "多 Agent 并行阶段（例如多评审）最多同时运行的 Agent 数量，范围 1–10，默认 3；只影响之后新建的 Run。";
const DEFAULT_FANOUT_CONCURRENCY = 3;
const DEFAULT_RETRY_ATTEMPTS = 1;
const DEFAULT_ADAPTER_TIMEOUT_SECONDS = 900;
const RETRY_ATTEMPTS_OPTIONS = Array.from({ length: 11 }, (_, value) => ({
  value: String(value),
  label: `${value} 次`,
}));
const MAX_FANOUT_CONCURRENCY_OPTIONS = Array.from({ length: 10 }, (_, index) => {
  const value = index + 1;
  return { value: String(value), label: `${value} 个` };
});
const ADAPTER_TIMEOUT_OPTIONS = [
  { value: "60", label: "60 秒" },
  { value: "120", label: "120 秒" },
  { value: "300", label: "300 秒" },
  { value: "600", label: "600 秒" },
  { value: "900", label: "900 秒" },
  { value: "1800", label: "1800 秒" },
  { value: "2700", label: "2700 秒" },
  { value: "3600", label: "3600 秒" },
];
export type AdvancedSettingsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; settings: StudioAdvancedSettingsPayload };

export interface AdvancedSettingsPanelProps {
  state: AdvancedSettingsState;
  onSaveAdvancedSettings: (request: StudioAdvancedSettingsUpdateRequest) => Promise<StudioAdvancedSettingsPayload>;
}

export function AdvancedSettingsPanel({
  state,
  onSaveAdvancedSettings,
}: AdvancedSettingsPanelProps): ReactElement {
  const { t } = useStudioCopy();
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const settings = state.status === "ready" ? state.settings : undefined;

  if (state.status === "loading") {
    return (
      <Box component="section" className="general-settings-group" data-studio-section="advanced-settings">
        <Text component="h2" className="general-settings-group-title">Run</Text>
        <Alert variant="light">{t("loadingConfig")}</Alert>
      </Box>
    );
  }

  if (state.status === "error") {
    return (
      <Box component="section" className="general-settings-group" data-studio-section="advanced-settings">
        <Text component="h2" className="general-settings-group-title">Run</Text>
        <Alert color="red" variant="light">{state.message}</Alert>
      </Box>
    );
  }

  if (!settings) {
    throw new Error("advanced settings must be loaded");
  }
  const formSettings = settings.user;
  const resolvedSettings = settings.resolved;
  const maxFanoutConcurrency = formSettings.execution_policy.max_fanout_concurrency ?? DEFAULT_FANOUT_CONCURRENCY;
  const retryAttempts = formSettings.execution_policy.max_retry_attempts ?? DEFAULT_RETRY_ATTEMPTS;
  const adapterTimeout = formSettings.run_defaults.adapter_timeout_secs ?? DEFAULT_ADAPTER_TIMEOUT_SECONDS;
  const overrideNotes = effectiveOverrideNotes(formSettings, resolvedSettings);
  async function persist(request: StudioAdvancedSettingsUpdateRequest): Promise<void> {
    setSaving(true);
    setErrorMessage(undefined);
    try {
      await onSaveAdvancedSettings(request);
      showStudioSuccess("运行设置已保存");
    } catch (error) {
      const message = readableError(error, "运行设置保存失败");
      setErrorMessage(message);
      showStudioError("运行设置保存失败", message);
    } finally {
      setSaving(false);
    }
  }
  function commitMaxFanoutConcurrency(next: string | null): void {
    if (next === null) {
      return;
    }
    const value = Number(next);
    if (value === maxFanoutConcurrency) {
      return;
    }
    void persist({ execution_policy: { max_fanout_concurrency: value } });
  }
  function commitRetryAttempts(next: string | null): void {
    if (next === null) {
      return;
    }
    const value = Number(next);
    if (value === retryAttempts) {
      return;
    }
    void persist({ execution_policy: { max_retry_attempts: value } });
  }
  function commitAdapterTimeout(next: string | null): void {
    if (next === null) {
      return;
    }
    const value = Number(next);
    if (value === adapterTimeout) {
      return;
    }
    void persist({ run_defaults: { adapter_timeout_secs: value } });
  }
  return (
    <Box component="section" className="general-settings-group" data-studio-section="advanced-settings">
      {state.settings.diagnostics.map((diagnostic) => (
        <Alert color="yellow" variant="light" key={diagnostic.message}>{diagnostic.message}</Alert>
      ))}
      {overrideNotes.length > 0 ? (
        <Alert color="yellow" variant="light" data-studio-section="advanced-effective-override">
          显式覆盖配置使实际生效值不同：{overrideNotes.join("、")}。这里修改的是你的用户配置。
        </Alert>
      ) : null}
      {errorMessage ? <Alert color="red" variant="light">{errorMessage}</Alert> : null}
      <Text component="h2" className="general-settings-group-title" data-studio-section="advanced-settings-tabs">Run</Text>
      <div className="general-settings-card" data-studio-section="advanced-user-defaults-tab">
        <div className="general-setting-row" data-studio-section="advanced-max-fanout-concurrency">
          <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
            <Text size="sm" fw={500}>{t("maxFanoutConcurrency")}</Text>
            <HelpHint title={t("maxFanoutConcurrency")} label={MAX_FANOUT_CONCURRENCY_HELP} width={280}/>
          </Group>
          <MemberSelect
            className="general-setting-select"
            aria-label={t("maxFanoutConcurrency")}
            disabled={saving}
            value={String(maxFanoutConcurrency)}
            data={optionsWithCurrent(MAX_FANOUT_CONCURRENCY_OPTIONS, maxFanoutConcurrency, (value) => `${value} 个`)}
            onChange={commitMaxFanoutConcurrency}
          />
        </div>
        <div className="general-setting-row" data-studio-section="advanced-retry-attempts">
          <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
            <Text size="sm" fw={500}>{t("retryAttempts")}</Text>
            <HelpHint title={t("retryAttempts")} label={RETRY_ATTEMPTS_HELP} width={280}/>
          </Group>
          <MemberSelect
            className="general-setting-select"
            aria-label={t("retryAttempts")}
            disabled={saving}
            value={String(retryAttempts)}
            data={optionsWithCurrent(RETRY_ATTEMPTS_OPTIONS, retryAttempts, (value) => `${value} 次`)}
            onChange={commitRetryAttempts}
          />
        </div>
        <div className="general-setting-row" data-studio-section="advanced-adapter-timeout">
          <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
            <Text size="sm" fw={500}>{t("adapterTimeout")}</Text>
            <HelpHint title={t("adapterTimeout")} label={ADAPTER_TIMEOUT_HELP} width={280}/>
          </Group>
          <MemberSelect
            className="general-setting-select"
            aria-label={t("adapterTimeout")}
            disabled={saving}
            value={String(adapterTimeout)}
            data={optionsWithCurrent(ADAPTER_TIMEOUT_OPTIONS, adapterTimeout, (value) => `${value} 秒`)}
            onChange={commitAdapterTimeout}
          />
        </div>
        <AdvancedSwitchRow
          label={t("allowAutoDispatch")}
          help={ALLOW_AUTO_DISPATCH_HELP}
          section="advanced-allow-auto-dispatch-help"
          checked={formSettings.execution_policy.allow_auto_dispatch ?? true}
          disabled={saving}
          onChange={(checked) => void persist({ execution_policy: { allow_auto_dispatch: checked } })}
        />
        <AdvancedSwitchRow
          label={t("requireUserGate")}
          help={REQUIRE_USER_GATE_HELP}
          section="advanced-require-user-gate-help"
          checked={formSettings.execution_policy.require_user_gate ?? false}
          disabled={saving}
          onChange={(checked) => void persist({ execution_policy: { require_user_gate: checked } })}
        />
      </div>
    </Box>
  );
}

function effectiveOverrideNotes(
  user: StudioAdvancedSettingsPayload["user"],
  resolved: StudioAdvancedSettingsPayload["resolved"],
): string[] {
  const notes: string[] = [];
  const userPolicy = user.execution_policy;
  const resolvedPolicy = resolved.execution_policy;
  const fanout = userPolicy.max_fanout_concurrency ?? DEFAULT_FANOUT_CONCURRENCY;
  const resolvedFanout = resolvedPolicy.max_fanout_concurrency ?? DEFAULT_FANOUT_CONCURRENCY;
  if (resolvedFanout !== fanout) notes.push(`阶段并发数 ${resolvedFanout} 个`);
  const retry = userPolicy.max_retry_attempts ?? DEFAULT_RETRY_ATTEMPTS;
  const resolvedRetry = resolvedPolicy.max_retry_attempts ?? DEFAULT_RETRY_ATTEMPTS;
  if (resolvedRetry !== retry) notes.push(`重试次数 ${resolvedRetry} 次`);
  const timeout = user.run_defaults.adapter_timeout_secs ?? DEFAULT_ADAPTER_TIMEOUT_SECONDS;
  const resolvedTimeout = resolved.run_defaults.adapter_timeout_secs ?? DEFAULT_ADAPTER_TIMEOUT_SECONDS;
  if (resolvedTimeout !== timeout) notes.push(`Agent 超时秒数 ${resolvedTimeout} 秒`);
  const autoDispatch = userPolicy.allow_auto_dispatch ?? true;
  const resolvedAutoDispatch = resolvedPolicy.allow_auto_dispatch ?? true;
  if (resolvedAutoDispatch !== autoDispatch) notes.push(`自动分发阶段 ${resolvedAutoDispatch ? "开启" : "关闭"}`);
  const userGate = userPolicy.require_user_gate ?? false;
  const resolvedUserGate = resolvedPolicy.require_user_gate ?? false;
  if (resolvedUserGate !== userGate) notes.push(`决策阶段由用户确认 ${resolvedUserGate ? "开启" : "关闭"}`);
  return notes;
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
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

function AdvancedSwitchRow({
  label,
  help,
  section,
  checked,
  disabled,
  onChange,
}: AdvancedSwitchRowProps): ReactElement {
  return (
    <div className="general-setting-row">
      <Group className="general-setting-label" gap={6} align="center" wrap="nowrap">
        <Text size="sm" fw={500}>{label}</Text>
        <HelpHint title={label} label={help} width={280} section={section}/>
      </Group>
      <Switch
        size="sm"
        aria-label={label}
        checked={checked}
        onChange={(event) => onChange(event.currentTarget.checked)}
        disabled={disabled}
      />
    </div>
  );
}

function optionsWithCurrent(
  options: Array<{ value: string; label: string }>,
  current: number | undefined,
  format: (value: number) => string,
): Array<{ value: string; label: string }> {
  if (current === undefined) {
    return options;
  }
  const value = String(current);
  return options.some((option) => option.value === value)
    ? options
    : [...options, { value, label: format(current) }];
}
