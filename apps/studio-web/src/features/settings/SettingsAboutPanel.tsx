import {
  ActionIcon,
  Alert,
  Box,
  Button,
  Card,
  Group,
  List,
  Menu,
  Modal,
  Stack,
  Switch,
  Text,
} from "@mantine/core";
import { useState, type ReactElement, type ReactNode } from "react";
import { HelpTooltip } from "../workspaces/HelpHint.js";
import { useStudioCopy } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import { renderMarkdownBlocks } from "../../app/markdown.js";
import type { StudioCompatibilityDiagnostics } from "../../api/compatibility.js";
import type { DesktopAppUpdaterState } from "../../api/desktop-updater.js";
import type { CliAction, CliInstallation } from "@agentmesh/core";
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
    onInstall: (request: CliAction) => Promise<CommandLineToolInstallFeedback | void>;
    onRefresh?: () => Promise<void>;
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
  const desktopLatestVersion = desktopUpdater?.state.status === "update_available"
    ? desktopUpdater.state.version
    : state.status === "ready" && state.report.latest_version !== "unknown"
      ? state.report.latest_version
      : undefined;

  return (
    <Box className="studio-update-card" data-studio-section="settings-version-update">
      <Stack gap="lg">
        <Text size="xs" c="dimmed">App 内置 CLI 随桌面应用升级，npm 版本可单独更新。</Text>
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
        <Stack gap="lg">
          <DesktopUpdateSection
            update={state}
            updater={desktopUpdater}
            autoUpdate={desktopAutoUpdate}
            refreshing={refreshBusy}
            onRefresh={onRefresh}
          />
          <CommandLineToolSection integration={commandLineTool} autoCheck={cliAutoCheck} desktopLatestVersion={desktopLatestVersion} />
        </Stack>
      </Stack>
    </Box>
  );
}

function UpdateRefreshButton({
  onRefresh,
  busy,
  disabled = false,
  label,
  action,
}: {
  onRefresh?: () => Promise<void>;
  busy: boolean;
  disabled?: boolean;
  label: string;
  action: string;
}): ReactElement | null {
  if (!onRefresh) {
    return null;
  }
  return (
    <Button
      type="button"
      className="studio-refresh-button"
      size="compact-xs"
      variant="subtle"
      color="gray"
      disabled={busy || disabled}
      data-studio-action={action}
      onClick={() => { if (!busy && !disabled) void onRefresh(); }}
      aria-busy={busy || undefined}
      title={label}
      aria-label={busy ? `${label}中` : label}
      leftSection={busy ? <span className="settings-spinner" aria-hidden="true" /> : <RefreshIcon />}
    >
      {busy ? "检查中…" : "检查更新"}
    </Button>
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

export function compareVersionStrings(left: string | undefined, right: string | undefined): number | undefined {
  const parse = (value: string | undefined): [number, number, number] | undefined => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value?.trim() ?? "");
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
  };
  const a = parse(left), b = parse(right);
  if (!a || !b) return undefined;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return 0;
}

export function isNewerVersion(latest: string | undefined, current: string | undefined): boolean {
  const order = compareVersionStrings(latest, current);
  return order !== undefined && order > 0;
}

const cliSources = { app: "App 内置", npm: "npm 全局安装", unknown: "来源未知" };
const pathFix = 'export PATH="$HOME/.local/bin:$PATH"';

function CommandLineToolSection({
  integration, autoCheck, desktopLatestVersion,
}: {
  integration?: SettingsAboutPanelProps["commandLineTool"];
  autoCheck?: SettingsAboutPanelProps["cliAutoCheck"];
  desktopLatestVersion?: string;
}): ReactElement {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<CliAction>();
  const state = integration?.state ?? { status: "loading" as const };
  const report = state.status === "ready" ? state.report : undefined;
  const rows = report?.installations ?? [];
  const active = rows.find(row => row.active);
  const npmRows = rows.filter(row => row.kind === "npm");
  const npmUpdateCount = npmRows.filter(row => row.update_available).length;
  const hasNpm = npmRows.length > 0;
  const hasApp = rows.some(row => row.kind === "app" && row.managed);
  const checking = state.status === "loading" || state.status === "ready" && state.checking === true;
  const disabled = !!checking || busy || !report?.supported;
  const selected = pending && "id" in pending ? rows.find(row => row.id === pending.id) : undefined;
  const needsSwitch = selected?.active && rows.some(row => row.managed && row.id !== selected.id);
  const label = pending?.action === "update" ? "更新" : pending?.action === "uninstall" ? "卸载" : "安装 App 版本";
  const currentVersion = active ? active.version === "unknown" ? "未验证" : active.version : rows.length ? "未确认" : "未安装";
  let summaryDetail: string | undefined;
  let summaryStatus: string | undefined;
  let summaryTone: VersionTone = "neutral";
  if (checking) {
    summaryDetail = active?.kind === "app" ? "正在确认桌面应用更新状态…" : "正在检查对应渠道最新版本…";
  } else if (active?.kind === "app") {
    if (desktopLatestVersion && active.version !== "unknown") {
      const order = compareVersionStrings(desktopLatestVersion, active.version);
      if (order === undefined) {
        summaryDetail = `最新版本 ${desktopLatestVersion}`;
      } else if (order > 0) {
        summaryStatus = `有新版本 ${desktopLatestVersion}`;
        summaryTone = "warning";
      } else {
        summaryStatus = "已是最新";
        summaryTone = "success";
      }
    }
  } else if (active?.kind === "npm") {
    if (active.latest_version && active.latest_version !== "unknown") {
      if (active.update_available) {
        summaryStatus = `有新版本 ${active.latest_version}`;
        summaryTone = "warning";
      } else {
        summaryStatus = "已是最新";
        summaryTone = "success";
      }
    } else {
      summaryStatus = "最新版本暂不可用";
    }
  } else if (hasNpm) {
    summaryDetail = "npm 全局安装";
    if (npmUpdateCount) {
      summaryStatus = `${npmUpdateCount} 份可更新`;
      summaryTone = "warning";
    } else {
      summaryStatus = "已是最新";
      summaryTone = "success";
    }
  } else if (hasApp) {
    summaryDetail = "App 内置，随桌面应用升级";
  } else if (rows.length) {
    summaryDetail = "来源未知，仅查看";
  } else {
    summaryDetail = "未检测到可用的 CLI";
  }

  async function apply(request: CliAction) {
    if (!integration || disabled) return;
    setBusy(true);
    setPending(undefined);
    try {
      const result = await integration.onInstall(request);
      if (request.action === "switch") showStudioSuccess("默认 CLI 已切换", "新终端将使用所选版本，运行中的任务不受影响。");
      else showStudioSuccess(result?.pathWarning ? "操作完成，请检查终端路径" : "CLI 操作完成", result?.pathWarning);
    } catch (error) {
      showStudioError("CLI 操作失败", readableError(error, "请重新检测后重试。"));
    } finally { setBusy(false); }
  }

  return (
    <Card component="section" className="studio-subcard studio-version-component" withBorder radius="md" p="md" data-studio-section="settings-command-line-tool">
      <Group justify="space-between" align="center" gap="xs" mb="sm">
        <SectionTitle title="AgentMesh CLI" help="按新登录终端的命令路径和实际运行版本检测。已打开的终端可能缓存旧路径。" />
        <UpdateRefreshButton onRefresh={integration?.onRefresh} busy={checking} disabled={busy}
          label="检查 CLI 状态" action="refresh-cli-status" />
      </Group>
      <Stack gap="sm">
        {hasNpm && autoCheck ? (
          <AutoCheckSwitch {...autoCheck} label="自动检测更新"
            description="仅检查 npm 全局安装的 CLI 更新。关闭后仍可从卡片右上角手动检查。"
            errorPrefix="命令行工具更新偏好读取或保存失败" />
        ) : null}
        {state.status === "error" ? <Alert color="red" variant="light">{state.message}</Alert> : null}
        {state.status === "ready" && report ? <>
          <VersionSummary
            label={active ? `当前生效 · ${cliSources[active.kind]}` : "当前生效"}
            version={currentVersion}
            detail={summaryDetail}
            status={summaryStatus}
            tone={summaryTone}
            inline
          />
          {rows.length ? (
            <div className="studio-cli-table">
              <div className="studio-cli-table-head">
                <span>已安装 · {rows.length}</span>
                <span>版本</span>
                <span>操作</span>
              </div>
              <div className="studio-cli-installation-list">
                {rows.map(row => {
                  const updateVersion = row.kind === "npm" && row.update_available && row.latest_version && row.latest_version !== "unknown"
                    ? row.latest_version : undefined;
                  const canSwitch = !row.active && !report.launcher_blocked
                    && (rows.length > 1 || hasApp && !!report.path_issue);
                  const staleActive = checking || busy || !!state.refreshError;
                  const npmCurrent = row.kind === "npm" && !checking && !!row.latest_version
                    && row.latest_version !== "unknown" && !row.update_available;
                  const activeStatus = row.active ? { text: staleActive ? "上次生效" : "生效中", tone: staleActive ? "neutral" : "success" } : undefined;
                  const versionState = row.kind === "app" ? { text: "随桌面应用升级", tone: "neutral" }
                    : row.kind === "npm" ? checking ? { text: "检查中…", tone: "neutral" }
                      : updateVersion ? { text: `有新版本 ${updateVersion}`, tone: "warning" }
                        : npmCurrent ? { text: "已是最新", tone: "neutral" }
                          : row.latest_version === "unknown" ? { text: "最新版本暂不可用", tone: "neutral" }
                            : { text: "尚未检查更新", tone: "neutral" }
                      : { text: "来源未知", tone: "neutral" };
                  return (
                    <div key={row.id} className="studio-cli-installation" data-active={row.active}>
                      <div className="studio-cli-col-identity">
                        <Group className="studio-cli-identity-line" gap={8} align="center" wrap="wrap">
                          <Text size="sm" fw={650}>{cliSources[row.kind]}</Text>
                          {activeStatus ? <span className="studio-cli-row-status" data-tone={activeStatus.tone}>{activeStatus.text}</span> : null}
                        </Group>
                        <Text size="xs" c="dimmed" ff="monospace" className="studio-cli-path" title={row.path}>{row.path}</Text>
                      </div>
                      <div className="studio-cli-col-version">
                        <Text component="div" className="studio-cli-version-number">{row.version === "unknown" ? "未验证" : row.version}</Text>
                        <span className="studio-cli-version-state" data-tone={versionState.tone}>{versionState.text}</span>
                      </div>
                      <div className="studio-cli-col-actions">
                        {canSwitch ? (
                          <Button size="compact-sm" variant="subtle" color="gray"
                            disabled={disabled || !report.shell_verified || row.version === "unknown"}
                            onClick={() => void apply({ action: "switch", id: row.id })}>设为默认</Button>
                        ) : null}
                        {updateVersion ? (
                          <Button size="compact-sm" variant="light" disabled={disabled}
                            onClick={() => setPending({ action: "update", id: row.id, version: updateVersion })}>
                            更新至 {updateVersion}
                          </Button>
                        ) : null}
                        {row.kind === "npm" && row.managed && report.supported ? (
                          <Menu position="bottom-end" withinPortal keepMounted>
                            <Menu.Target>
                              <ActionIcon variant="subtle" color="gray" size="md" radius="sm" disabled={disabled}
                                aria-label="更多操作" title="更多操作">
                                <span aria-hidden="true">⋯</span>
                              </ActionIcon>
                            </Menu.Target>
                            <Menu.Dropdown className="studio-cli-more-menu">
                              <Menu.Item color="red" onClick={() => setPending({ action: "uninstall", id: row.id })}>卸载</Menu.Item>
                            </Menu.Dropdown>
                          </Menu>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
          {active && report.path && report.path !== active.path
            ? <Text size="xs" c="dimmed" className="studio-cli-path">终端通过 {report.path} 调用此版本。</Text> : null}
          {!hasApp && report.supported && !report.launcher_blocked ? <Group>
            <Button size="compact-xs" disabled={disabled}
              onClick={() => active ? setPending({ action: "install" }) : void apply({ action: "install" })}>安装 App 版本</Button>
          </Group> : null}
          {report.path_issue ? <Alert color="orange" variant="light">
            {report.path_issue}
            {report.path_shadowed ? <Stack gap={6} mt="xs">
              <Text size="xs">将这行命令添加到终端启动配置，打开新终端后重新检查。</Text>
              <Text size="xs" ff="monospace">{pathFix}</Text>
              <Group><Button size="compact-xs" variant="light" onClick={async () => {
                try { await navigator.clipboard.writeText(pathFix); showStudioSuccess("已复制 PATH 命令"); }
                catch { showStudioError("复制失败", "请手动复制上面的命令。"); }
              }}>复制命令</Button></Group>
            </Stack> : null}
          </Alert> : null}
          {state.refreshError ? <Alert color="yellow" variant="light">状态刷新失败，{state.refreshError}</Alert> : null}
          {visibleDiagnostics(report.diagnostics).map(message => <Alert key={message} color="yellow" variant="light">{message}</Alert>)}
        </> : null}
      </Stack>
      <Modal opened={!!pending} onClose={() => setPending(undefined)} title={label} centered>
        <Stack gap="md">
          {selected ? <>
            <Text size="sm" fw={600}>{cliSources[selected.kind]} · {selected.version}</Text>
            <Text size="xs" c="dimmed" className="studio-cli-path">{selected.path}</Text>
            <Text size="sm">{pending?.action === "update"
              ? "将此处的 npm 包更新至 " + pending.version + "，其他安装保持不变。"
              : needsSwitch ? "这是当前生效的版本。请先将 App 内置版本设为默认，再回来卸载。"
              : "将卸载此目录中的 npm 全局包，App 内置版本和其他安装不受影响。"}</Text>
            {pending?.action === "uninstall" && rows.length === 1
              ? <Alert color="orange">这是检测到的最后一份 CLI，卸载后终端将无法使用 agentmesh。</Alert> : null}
          </> : <Text size="sm">将在 {report?.launcher_path} 安装命令入口。若该目录在 PATH 中优先，新终端将使用 App 内置版本。原安装会保留。</Text>}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPending(undefined)}>{needsSwitch ? "知道了" : "取消"}</Button>
            {!needsSwitch && pending ? <Button color={pending.action === "uninstall" ? "red" : undefined}
              disabled={disabled || pending.action !== "install" && !selected}
              onClick={() => void apply(pending)}>确认{label}</Button> : null}
          </Group>
        </Stack>
      </Modal>
    </Card>
  );
}

type VersionTone = "neutral" | "success" | "warning" | "info" | "danger";

function VersionSummary({
  label,
  version,
  detail,
  status,
  tone = "neutral",
  action,
  inline = false,
}: {
  label: string;
  version: string;
  detail?: string;
  status?: string;
  tone?: VersionTone;
  action?: ReactNode;
  inline?: boolean;
}): ReactElement {
  return (
    <div className="studio-version-summary">
      <Group justify="space-between" align="center" gap="md" wrap="nowrap">
        <div className="studio-version-summary-main">
          <Text size="xs" c="dimmed" fw={700}>{label}</Text>
          {inline ? (
            <div className="studio-version-summary-line">
              <span className="studio-version-number">{version}</span>
              {detail || status ? (
                <span className="studio-version-summary-inline-meta">
                  {detail}
                  {detail && status ? <span aria-hidden="true"> · </span> : null}
                  {status ? <span className="studio-version-state" data-tone={tone}>{status}</span> : null}
                </span>
              ) : null}
            </div>
          ) : (
            <Text component="div" className="studio-version-number">{version}</Text>
          )}
        </div>
        {action}
      </Group>
      {!inline && detail ? (
        <Text size="xs" c="dimmed" className="studio-version-meta">
          {detail}
          {status ? <><span aria-hidden="true"> · </span><span className="studio-version-state" data-tone={tone}>{status}</span></> : null}
        </Text>
      ) : null}
    </div>
  );
}

function DesktopUpdateSection({
  update,
  updater,
  autoUpdate,
  refreshing,
  onRefresh,
}: {
  update: SettingsAboutUpdateState;
  updater?: SettingsAboutPanelProps["desktopUpdater"];
  autoUpdate?: SettingsAboutPanelProps["desktopAutoUpdate"];
  refreshing?: boolean;
  onRefresh?: () => Promise<void>;
}): ReactElement {
  const nativeState = updater?.state ?? { status: "unavailable" as const };
  const report = update.status === "ready" ? update.report : undefined;
  const checking = refreshing === true || update.status === "loading" || nativeState.status === "checking";
  const currentVersion = nativeState.status === "update_available" ? nativeState.currentVersion : report?.current_version ?? (checking ? "检查中" : "暂不可用");
  const latestVersion = nativeState.status === "update_available" ? nativeState.version : report?.latest_version ?? (checking ? "检查中" : "暂不可用");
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
  const statusLabel = desktopStatusLabel(nativeState, report);
  const isCurrent = nativeState.status === "current"
    || nativeState.status === "unavailable" && report?.desktop.status === "current";
  const isUpdateAvailable = nativeState.status === "update_available"
    || nativeState.status === "unavailable" && !!report?.desktop.status.includes("update_available");
  const tone: VersionTone = checking ? "info"
    : nativeState.status === "error" ? "danger"
      : isCurrent ? "success"
        : isUpdateAvailable || downloading ? "warning" : "neutral";
  const detail = checking ? "正在检查最新版本…"
    : latestVersion === "暂不可用" ? "最新版本暂不可用" : "最新版本 " + latestVersion;
  return (
    <Card component="section" className="studio-subcard studio-version-component" withBorder radius="md" p="md" data-studio-section="settings-desktop-app">
      <Group justify="space-between" align="center" gap="md" mb="sm">
        <SectionTitle title="桌面应用" help="AgentMesh.app 与原生更新" />
        <UpdateRefreshButton onRefresh={onRefresh} busy={checking} disabled={downloading}
          label="检查桌面应用更新" action="refresh-desktop-update" />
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
        <VersionSummary
          label="当前版本"
          version={currentVersion}
          detail={detail}
          status={checking ? undefined : statusLabel}
          tone={tone}
          action={nativeState.status === "update_available" && updater ? (
            <Button size="compact-xs" disabled={downloading} onClick={() => void updater.onInstall()}>安装并重启</Button>
          ) : undefined}
        />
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
      ? "暂时无法查询 npm 最新版本，已安装版本不受影响。"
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

