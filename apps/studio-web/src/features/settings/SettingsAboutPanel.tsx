import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Group,
  List,
  Modal,
  SimpleGrid,
  Stack,
  Switch,
  Text,
} from "@mantine/core";
import { useState, type ReactElement } from "react";
import { HelpTooltip } from "../workspaces/HelpHint.js";
import { useStudioCopy } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import type { StudioCompatibilityDiagnostics } from "../../api/compatibility.js";
import type { DesktopAppUpdaterState } from "../../api/desktop-updater.js";
import type { StudioIntegrationsReport } from "../../api/integrations.js";
import type { StudioUpdateReport, StudioUpdateTargetReport } from "../../api/update.js";

export type SettingsAboutState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      compatibility: StudioCompatibilityDiagnostics;
      update?: SettingsAboutUpdateState;
    };

export type SettingsAboutUpdateState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; report: StudioUpdateReport; refreshError?: string };

export interface SettingsAboutPanelProps {
  state: SettingsAboutState;
  refreshBusy?: boolean;
  onRefreshUpdate?: () => Promise<void>;
  commandLineTool?: {
    state: SettingsCommandLineToolState;
    onInstall: () => Promise<CommandLineToolInstallFeedback | void>;
    onUninstall?: () => Promise<void>;
  };
  desktopUpdater?: {
    state: DesktopAppUpdaterState;
    refreshError?: string;
    onInstall: () => Promise<void>;
  };
  desktopAutoUpdate?: {
    state: DesktopAutoUpdatePreferenceState;
    onChange: (enabled: boolean) => Promise<void>;
  };
  cliAutoCheck?: {
    state: DesktopAutoUpdatePreferenceState;
    onChange: (enabled: boolean) => Promise<void>;
  };
}

export type DesktopAutoUpdatePreferenceState =
  | { status: "loading" }
  | { status: "ready"; enabled: boolean }
  | { status: "saving"; enabled: boolean }
  | { status: "error"; enabled: boolean; message: string };

export type SettingsCommandLineToolState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      report: StudioIntegrationsReport["command_line_tool"];
      refreshError?: string;
      checking?: boolean;
    };

export interface CommandLineToolInstallFeedback {
  /** Set when the shim was written but another agentmesh still wins on PATH. */
  pathWarning?: string;
}

export function SettingsAboutPanel({
  state,
  refreshBusy = false,
  onRefreshUpdate,
  commandLineTool,
  desktopUpdater,
  desktopAutoUpdate,
  cliAutoCheck,
}: SettingsAboutPanelProps): ReactElement {
  const { t } = useStudioCopy();
  if (state.status === "loading") {
    return (
      <Alert variant="light">{t("loadingWorkspaceStatus")}</Alert>
    );
  }

  if (state.status === "error") {
    return (
      <Alert color="red" title={t("workspaceStatusUnavailable")} variant="light">{state.message}</Alert>
    );
  }

  const compatibility = state.compatibility;
  const reasonItems = compatibility.reasons.map(localizeCompatibilityReason);
  return (
    <Box component="section" data-studio-section="settings-about">
      <VersionUpdateCard
        compatibility={compatibility}
        state={state.update ?? { status: "loading" }}
        refreshBusy={refreshBusy}
        onRefresh={onRefreshUpdate}
        commandLineTool={commandLineTool}
        desktopUpdater={desktopUpdater}
        desktopAutoUpdate={desktopAutoUpdate}
        cliAutoCheck={cliAutoCheck}
        reasonItems={reasonItems}
      />
    </Box>
  );
}

function AutoCheckSwitch({
  state,
  onChange,
  label,
  description,
  errorPrefix,
}: NonNullable<SettingsAboutPanelProps["desktopAutoUpdate"]> & {
  label: string;
  description: string;
  errorPrefix: string;
}): ReactElement {
  const enabled = state.status === "loading" ? true : state.enabled;
  const busy = state.status === "loading" || state.status === "saving";
  return (
    <Stack gap={4} className="studio-switch-row">
      <Group justify="space-between" align="center" gap="md" wrap="nowrap">
        <Group gap={6} align="center" wrap="nowrap">
          <Text size="sm" fw={500}>{label}</Text>
          <HintIcon label={label} help={description} />
        </Group>
        <Switch
          size="sm"
          aria-label={label}
          checked={enabled}
          disabled={busy}
          onChange={(event) => void onChange(event.currentTarget.checked)}
        />
      </Group>
      {state.status === "error" ? (
        <Alert color="red" variant="light" role="alert">{errorPrefix}：{state.message}</Alert>
      ) : null}
    </Stack>
  );
}

/** Small "?" affordance shared by section titles and switch labels. */
function HintIcon({ label, help }: { label: string; help: string }): ReactElement {
  return (
    <HelpTooltip title={label} label={help} width={260} position="right">
      <ActionIcon
        aria-label={`${label}说明`}
        color="gray"
        radius="xl"
        size={14}
        type="button"
        variant="outline"
        style={{ fontSize: 9, lineHeight: 1, cursor: "pointer" }}
      >
        ?
      </ActionIcon>
    </HelpTooltip>
  );
}

/** Section captions live behind a hint icon so the cards stay scannable. */
function SectionTitle({ title, help }: { title: string; help: string }): ReactElement {
  return (
    <Group gap={6} align="center" wrap="nowrap">
      <Text fw={800}>{title}</Text>
      <HintIcon label={title} help={help} />
    </Group>
  );
}

function desktopUpdaterLabel(state: DesktopAppUpdaterState): string {
  switch (state.status) {
    case "unavailable": return "仅桌面端可用";
    case "idle": return "尚未检查";
    case "checking": return "检查中";
    case "current": return "已是最新";
    case "update_available": return "发现新版本";
    case "downloading": return "下载并安装中";
    case "restarting": return "正在重启";
    case "error": return "更新失败";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function VersionUpdateCard({
  compatibility,
  state,
  refreshBusy,
  onRefresh,
  commandLineTool,
  desktopUpdater,
  desktopAutoUpdate,
  cliAutoCheck,
  reasonItems,
}: {
  compatibility: StudioCompatibilityDiagnostics;
  state: SettingsAboutUpdateState;
  refreshBusy: boolean;
  onRefresh?: () => Promise<void>;
  commandLineTool?: SettingsAboutPanelProps["commandLineTool"];
  desktopUpdater?: SettingsAboutPanelProps["desktopUpdater"];
  desktopAutoUpdate?: SettingsAboutPanelProps["desktopAutoUpdate"];
  cliAutoCheck?: SettingsAboutPanelProps["cliAutoCheck"];
  reasonItems: string[];
}): ReactElement {
  const compatibilityWarning = compatibility.decision === "read_only"
    ? "当前版本可以读取这个工作区；写入前需要升级 AgentMesh。"
    : compatibility.decision === "refused"
      ? "当前版本不能安全读取或写入这个工作区；请升级 AgentMesh 后再继续。"
      : undefined;

  return (
    <Box className="studio-update-card" data-studio-section="settings-version-update">
      <Stack gap="lg">
        <Group justify="space-between" align="center">
          <Text size="xs" c="dimmed">桌面应用与命令行工具各自独立升级。</Text>
          <UpdateRefreshButton onRefresh={onRefresh} busy={refreshBusy} />
        </Group>
        {compatibilityWarning ? (
          <Alert color="yellow" variant="light" title="工作区兼容性">
            <Text size="sm" mb={reasonItems.length > 0 ? 4 : 0}>{compatibilityWarning}</Text>
            {reasonItems.length > 0 ? (
              <List size="sm">
                {reasonItems.map((reason) => <List.Item key={reason}>{reason}</List.Item>)}
              </List>
            ) : null}
          </Alert>
        ) : null}
        <SimpleGrid cols={{ base: 1, md: 2 }} spacing="lg">
          <DesktopUpdateSection
            update={state}
            updater={desktopUpdater}
            autoUpdate={desktopAutoUpdate}
            refreshing={refreshBusy}
          />
          <CommandLineToolSection integration={commandLineTool} autoCheck={cliAutoCheck} refreshing={refreshBusy} />
        </SimpleGrid>
      </Stack>
    </Box>
  );
}

function UpdateRefreshButton({
  onRefresh,
  busy,
}: {
  onRefresh?: () => Promise<void>;
  busy: boolean;
}): ReactElement | null {
  if (!onRefresh) {
    return null;
  }
  if (busy) {
    return (
      <ActionIcon
        type="button"
        size={30}
        variant="light"
        disabled
        data-studio-action="refresh-version-update"
        title="加载中"
        aria-label="加载中"
      >
        <span className="settings-spinner" aria-hidden="true" />
      </ActionIcon>
    );
  }
  return (
    <ActionIcon
      type="button"
      size={30}
      variant="light"
      data-studio-action="refresh-version-update"
      onClick={() => void onRefresh()}
      title="重新检查"
      aria-label="重新检查"
    >
      <RefreshIcon />
    </ActionIcon>
  );
}

function RefreshIcon(): ReactElement {
  return (
    <svg viewBox="0 0 18 18" width="14" height="14" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M14.5 5.5V2.75m0 0h-2.75m2.75 0-2.1 2.1A5.75 5.75 0 1 0 14.1 11"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CommandLineToolSection({
  integration,
  autoCheck,
  refreshing,
}: {
  integration?: SettingsAboutPanelProps["commandLineTool"];
  autoCheck?: SettingsAboutPanelProps["cliAutoCheck"];
  refreshing?: boolean;
}): ReactElement {
  const { t } = useStudioCopy();
  const [busy, setBusy] = useState(false);
  const [pathWarning, setPathWarning] = useState<string>();
  const state = integration?.state ?? { status: "loading" as const };
  const report = state.status === "ready" ? state.report : undefined;
  const checking = state.status === "loading" || refreshing === true || state.status === "ready" && state.checking === true;
  async function install(): Promise<void> {
    if (!integration) return;
    setBusy(true);
    setPathWarning(undefined);
    try {
      const feedback = await integration.onInstall();
      setPathWarning(feedback?.pathWarning);
      showStudioSuccess(feedback?.pathWarning ? "已安装，但 PATH 尚未生效" : "命令行工具安装成功");
    } catch (error) {
      showStudioError("命令行工具安装失败", readableError(error, "请稍后重试"));
    } finally {
      setBusy(false);
    }
  }
  async function uninstall(): Promise<void> {
    if (!integration?.onUninstall) return;
    setBusy(true);
    try {
      await integration.onUninstall();
      showStudioSuccess("命令行工具已卸载");
    } catch (error) {
      showStudioError("命令行工具卸载失败", readableError(error, "请稍后重试"));
    } finally {
      setBusy(false);
    }
  }
  const conflict = report?.installed && !report.app_managed ? report.path : undefined;
  return (
    <Card component="section" className="studio-subcard studio-version-component" withBorder radius="md" p="md" data-studio-section="settings-command-line-tool">
      <Group justify="space-between" align="flex-start" gap="md" mb="sm">
        <SectionTitle title="AgentMesh CLI" help="终端中的 AgentMesh 命令行工具，使用 App 自带版本" />
        <Group gap="xs" align="center" wrap="nowrap">
          <Badge color={commandLineStatusColor(state)}>{commandLineStateLabel(state)}</Badge>
          {report?.app_managed && integration?.onUninstall ? (
            <Button size="compact-xs" variant="subtle" color="gray" disabled={busy} onClick={() => void uninstall()}>卸载</Button>
          ) : null}
          {report ? (
            <Button
              size="compact-xs"
              loading={busy}
              disabled={!report.supported || busy}
              onClick={() => void install()}
            >
              {report.app_managed ? "重新安装" : commandLineActionLabel(report)}
            </Button>
          ) : null}
        </Group>
      </Group>
      {state.status === "error" ? <Alert color="red" variant="light">{state.message}</Alert> : null}
      {state.status === "loading" ? (
        <Stack gap="xs" className="studio-info-list">
          <InfoItem label={t("installedVersion")} value="检查中" />
          <InfoItem label={t("latestVersion")} value="检查中" />
        </Stack>
      ) : state.status === "ready" && report ? (
        <Stack gap="sm">
          {autoCheck ? (
            <AutoCheckSwitch
              {...autoCheck}
              label="自动检测更新"
              description="启动桌面应用时自动检查一次；手动检查始终可用。"
              errorPrefix="命令行工具更新偏好读取或保存失败"
            />
          ) : null}
          {conflict ? (
            <Alert color="yellow" variant="light">
              当前 PATH 中的 agentmesh 来自 {conflict}，不是 AgentMesh.app。安装后由 App 自带 CLI 接管，前提是 ~/.local/bin 在 PATH 前部。
            </Alert>
          ) : null}
          <Stack gap="xs" className="studio-info-list">
            <InfoItem label={t("installedVersion")} value={displayVersion(report.installed_version) || t("targetMissing")} />
            <InfoItem label={t("latestVersion")} value={checking ? "检查中" : displayVersion(report.latest_version) || t("targetMissing")} />
            <InfoItem label={t("commandLinePath")} value={report.path ?? t("targetMissing")} valueSize="xs" />
            {report.app_managed ? <InfoItem label="来源" value="AgentMesh.app 自带 CLI" /> : null}
          </Stack>
          {pathWarning ? <Alert color="orange" variant="light">{pathWarning}</Alert> : null}
          {state.refreshError ? <Alert color="yellow" variant="light">状态刷新失败：{state.refreshError}</Alert> : null}
          {visibleDiagnostics(report.diagnostics).map((diagnostic, index) => (
            <Alert key={`${diagnostic}-${index}`} color="yellow" variant="light">{diagnostic}</Alert>
          ))}
        </Stack>
      ) : null}
    </Card>
  );
}

function DesktopUpdateSection({
  update,
  updater,
  autoUpdate,
  refreshing,
}: {
  update: SettingsAboutUpdateState;
  updater?: SettingsAboutPanelProps["desktopUpdater"];
  autoUpdate?: SettingsAboutPanelProps["desktopAutoUpdate"];
  refreshing?: boolean;
}): ReactElement {
  const nativeState = updater?.state ?? { status: "unavailable" as const };
  const report = update.status === "ready" ? update.report : undefined;
  const checking = refreshing === true || update.status === "loading" || nativeState.status === "checking";
  const currentVersion = nativeState.status === "update_available" ? nativeState.currentVersion : report?.current_version ?? (checking ? "检查中" : "暂不可用");
  const latestVersion = nativeState.status === "update_available" ? nativeState.version : checking ? "检查中" : report?.latest_version ?? "暂不可用";
  const progress = nativeState.status === "downloading" && nativeState.totalBytes
    ? Math.min(100, Math.round((nativeState.downloadedBytes / nativeState.totalBytes) * 100))
    : undefined;
  const downloading = nativeState.status === "downloading" || nativeState.status === "restarting";
  const updateIssue = update.status === "error"
    ? updateErrorMessage(update.message)
    : update.status === "ready" && update.refreshError
      ? updateErrorMessage(update.refreshError)
      : undefined;
  const rawNativeIssue = nativeState.status === "error"
    ? nativeState.message
    : updater?.refreshError;
  const nativeIssue = rawNativeIssue && updateErrorMessage(rawNativeIssue) !== updateIssue
    ? updateErrorMessage(rawNativeIssue)
    : undefined;
  return (
    <Card component="section" className="studio-subcard studio-version-component" withBorder radius="md" p="md" data-studio-section="settings-desktop-app">
      <Group justify="space-between" align="flex-start" gap="md" mb="sm">
        <SectionTitle title="桌面应用" help="AgentMesh.app 与原生更新" />
        <Group gap="xs" align="center" wrap="nowrap">
          <Badge color={checking ? "blue" : desktopStatusColor(nativeState, report)}>{checking ? "检查中" : desktopStatusLabel(nativeState, report)}</Badge>
          {nativeState.status === "update_available" && updater ? (
            <Button size="compact-xs" disabled={downloading} onClick={() => void updater.onInstall()}>安装并重启</Button>
          ) : null}
        </Group>
      </Group>
      <Stack gap="sm">
        {autoUpdate ? (
          <AutoCheckSwitch
            {...autoUpdate}
            label="自动检测更新"
            description="启动桌面应用时自动检查一次；手动检查始终可用。"
            errorPrefix="桌面更新偏好读取或保存失败"
          />
        ) : null}
        <Stack gap="xs" className="studio-info-list">
          <InfoItem label="当前版本" value={currentVersion} />
          <InfoItem label="最新版本" value={latestVersion} />
        </Stack>
        {updateIssue ? <Alert color="yellow" variant="light">{updateIssue}</Alert> : null}
        {nativeState.status === "downloading" ? (
          <Text size="sm" role="status" aria-live="polite">已下载 {formatBytes(nativeState.downloadedBytes)}{nativeState.totalBytes
            ? ` / ${formatBytes(nativeState.totalBytes)}${progress === undefined ? "" : ` (${progress}%)`}`
            : ""}</Text>
        ) : null}
        {nativeIssue ? <Alert color="yellow" variant="light" role="alert">{nativeIssue}</Alert> : null}
        {nativeState.status === "update_available" && nativeState.notes ? (
          <ReleaseNotes notes={nativeState.notes} version={latestVersion} />
        ) : null}
      </Stack>
    </Card>
  );
}

/** Release notes are full markdown documents, so keep the card short and defer the rest to a modal. */
function ReleaseNotes({ notes, version }: { notes: string; version: string }): ReactElement {
  const [opened, setOpened] = useState(false);
  const trimmed = notes.trim();
  const summary = releaseNotesSummary(trimmed);
  const truncated = summary.length < trimmed.length;
  return (
    <Stack gap="xs" data-studio-section="settings-release-notes">
      <Group justify="space-between" align="center" gap="sm" wrap="nowrap">
        <Text size="xs" c="dimmed" fw={800}>更新说明</Text>
        {truncated ? (
          <Button size="compact-xs" variant="subtle" onClick={() => setOpened(true)}>详情</Button>
        ) : null}
      </Group>
      <Box className="artifact-markdown studio-release-notes-summary">
        {renderMarkdownBlocks(summary)}
      </Box>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title={`AgentMesh ${version} 更新说明`}
        size="var(--studio-dialog-form)"
        data-studio-section="settings-release-notes-modal"
      >
        <Box className="artifact-markdown">
          {renderMarkdownBlocks(trimmed)}
        </Box>
      </Modal>
    </Stack>
  );
}

/** Keeps whole lines so markdown blocks stay parseable after truncation. */
function releaseNotesSummary(notes: string, maxLength = 240): string {
  if (notes.length <= maxLength) {
    return notes;
  }
  const lines = notes.split("\n");
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (kept.length > 0 && length + line.length > maxLength) {
      break;
    }
    kept.push(line);
    length += line.length + 1;
  }
  return kept.join("\n").trimEnd();
}

function readableError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

/** Short labels because the button sits beside the status badge in the card header. */
function commandLineActionLabel(report: StudioIntegrationsReport["command_line_tool"]): string {
  return report.installed ? "安装 App 版本" : "安装";
}

function commandLineStateLabel(state: SettingsCommandLineToolState): string {
  if (state.status === "loading" || state.status === "ready" && state.checking) return "检查中";
  if (state.status === "error") return "检测失败";
  switch (state.report.status) {
    case "current": return "已是最新";
    case "update_available": return "可更新";
    case "missing": return "未安装";
    case "unknown": return "状态未知";
  }
}

function commandLineStatusColor(state: SettingsCommandLineToolState): string {
  if (state.status === "error") return "red";
  if (state.status === "loading" || state.status === "ready" && state.checking) return "blue";
  if (state.report.status === "current") return "green";
  if (state.report.status === "update_available") return "yellow";
  return "gray";
}

function desktopStatusLabel(
  state: DesktopAppUpdaterState,
  report: StudioUpdateReport | undefined,
): string {
  if (state.status === "unavailable" && report) return updateTargetLabel(report.desktop);
  return desktopUpdaterLabel(state);
}

function desktopStatusColor(
  state: DesktopAppUpdaterState,
  report: StudioUpdateReport | undefined,
): string {
  if (state.status === "error") return "red";
  if (state.status === "current") return "green";
  if (state.status === "unavailable" && report?.desktop.status === "current") return "green";
  if (state.status === "update_available" || report?.desktop.status.includes("update_available")) return "yellow";
  return "blue";
}

function updateErrorMessage(message: string): string {
  if (/403|429|rate limit/i.test(message)) {
    return "GitHub 更新检查请求受限，请稍后重新检查；本机 AgentMesh 可以继续使用。";
  }
  if (/error sending request|ENOTFOUND|ETIMEDOUT|timeout|aborted|network/i.test(message)) {
    return "暂时连不上 GitHub，无法检查新版本；本机 AgentMesh 可以继续使用。";
  }
  return message;
}

/** Informational probe notes restate how detection worked; only real failures need a banner. */
function visibleDiagnostics(diagnostics: string[]): string[] {
  return diagnostics
    .filter((entry) => !/^version probe used Node\.js runtime: /.test(entry))
    .map((entry) => /^registry check failed: /.test(entry)
      ? "暂时连不上 npm registry，无法查询最新版本；已安装版本不受影响。"
      : entry);
}

function displayVersion(version: string): string {
  return version === "unknown" ? "暂不可用" : version;
}

function updateTargetLabel(target: StudioUpdateTargetReport): string {
  if (target.status === "current") {
    return "已是最新";
  }
  if (target.status === "update_available") {
    return target.asset_name ? `可更新：${target.asset_name}` : "可更新";
  }
  if (target.status === "manual_update_available") {
    return target.asset_name ? `手动安装：${target.asset_name}` : "手动安装";
  }
  return target.reason ?? "发布资产缺失";
}

/** Long values like filesystem paths pass valueSize="xs" so they stay readable when wrapped. */
function InfoItem({ label, value, valueSize = "sm" }: {
  label: string;
  value: string | number;
  valueSize?: "xs" | "sm";
}): ReactElement {
  return (
    <Group className="studio-info-item" justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
      <Text size="xs" c="dimmed" fw={800} style={{ flex: "0 0 auto" }}>{label}</Text>
      <Text size={valueSize} fw={700} ta="right" style={{ overflowWrap: "anywhere", minWidth: 0 }}>{value}</Text>
    </Group>
  );
}

function localizeCompatibilityReason(reason: string): string {
  const missingMetadataReason = "compatibility metadata is missing; treating workspace as legacy readable until the next successful mutation backfills it";
  if (reason === missingMetadataReason) {
    return "当前按旧工作区可读写处理，下次成功写入后会自动补齐兼容性元数据。";
  }
  const schemaMatch = /^compatibility metadata schema_version (.+) is newer than supported version (.+)$/.exec(reason);
  if (schemaMatch) {
    return `兼容性元数据 schema 版本 ${schemaMatch[1]} 高于当前支持版本 ${schemaMatch[2]}。`;
  }
  const packetSchemaMatch = /^packet_schema_version (.+) is not supported by runtime (.+)$/.exec(reason);
  if (packetSchemaMatch) {
    return `Packet schema 版本 ${packetSchemaMatch[1]} 不受当前运行时 ${packetSchemaMatch[2]} 支持。`;
  }
  const minReadMatch = /^min_read_runtime_version (.+) is newer than current runtime (.+)$/.exec(reason);
  if (minReadMatch) {
    return `最低读取版本 ${minReadMatch[1]} 高于当前运行时 ${minReadMatch[2]}。`;
  }
  const minWriteMatch = /^min_write_runtime_version (.+) is newer than current runtime (.+)$/.exec(reason);
  if (minWriteMatch) {
    return `最低写入版本 ${minWriteMatch[1]} 高于当前运行时 ${minWriteMatch[2]}。`;
  }
  return `原始诊断：${reason}`;
}

