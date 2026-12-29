import {
  Alert,
  Badge,
  Box,
  Button,
  Group,
  Text,
} from "@mantine/core";
import { useRef, useState, type ReactElement } from "react";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import { skillTargetStatusLabel } from "../../app/status-labels.js";
import type {
  AgentMeshSkillTarget,
  InstallAgentSkillsResponse,
  StudioProviderCliToolReport,
  StudioIntegrationsReport,
} from "../../api/integrations.js";

export type AgentIntegrationsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      report: StudioIntegrationsReport;
      skillResult?: InstallAgentSkillsResponse | { error: string };
      refreshError?: string;
    };

export interface AgentIntegrationsPanelProps {
  state: AgentIntegrationsState;
  onRefreshIntegrations: () => Promise<void>;
  onInstallAgentSkills: (request: {
    targets: AgentMeshSkillTarget[];
    force: boolean;
  }) => Promise<void>;
}

type SkillTargetRow = StudioIntegrationsReport["skills"]["targets"][number];

/** One entry per supported agent tool; the CLI and its Skill file are two facets of the same tool. */
interface IntegrationToolRow {
  tool: AgentMeshSkillTarget;
  label: string;
  cli?: StudioProviderCliToolReport;
  skill: SkillTargetRow & { target: AgentMeshSkillTarget };
}

const skillTargetLabels: Record<AgentMeshSkillTarget, string> = {
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  claude: "Claude Code",
};

const skillTargetAdapters: Record<AgentMeshSkillTarget, string> = {
  codex: "codex-cli",
  antigravity: "antigravity-cli",
  opencode: "opencode-cli",
  claude: "claude-code-cli",
};

export function AgentIntegrationsPanel({
  state,
  onRefreshIntegrations,
  onInstallAgentSkills,
}: AgentIntegrationsPanelProps): ReactElement {
  const { t } = useStudioCopy();
  const refreshBusyRef = useRef(false);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [busyTarget, setBusyTarget] = useState<AgentMeshSkillTarget | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const targetRows = state.status === "ready" ? skillTargetRows(state.report.skills.targets) : [];

  if (state.status === "loading") {
    return (
      <Alert variant="light">{t("loadingIntegrations")}</Alert>
    );
  }

  if (state.status === "error") {
    return (
      <Alert color="red" title={t("noIntegrations")} variant="light">{state.message}</Alert>
    );
  }

  const report = state.report;
  const toolRows = integrationToolRows(targetRows, report.provider_clis.tools);
  const readyCount = toolRows.filter((row) => row.cli?.found && row.skill.status === "ok").length;
  const allReady = readyCount === toolRows.length;
  // Only tools whose CLI was found can have their Skill written, so they define the bulk action.
  const actionableRows = toolRows.filter((row) => row.cli?.found && row.skill.status !== "ok");
  const bulkLabel = actionableRows.every((row) => row.skill.status === "missing")
    ? "一键安装"
    : "一键修复";
  async function refreshIntegrations(
    successTitle: string,
    failureTitle: string,
  ): Promise<void> {
    if (refreshBusyRef.current) {
      return;
    }
    refreshBusyRef.current = true;
    setRefreshBusy(true);
    try {
      await onRefreshIntegrations();
      showStudioSuccess(successTitle);
    } catch (error) {
      showStudioError(failureTitle, readableError(error, "请稍后重试"));
    } finally {
      refreshBusyRef.current = false;
      setRefreshBusy(false);
    }
  }

  async function installSkill(target: AgentMeshSkillTarget): Promise<void> {
    setBusyTarget(target);
    try {
      await onInstallAgentSkills({ targets: [target], force: true });
      showStudioSuccess("AgentMesh Skill 安装成功", skillTargetLabels[target] ?? target);
    } catch (error) {
      showStudioError("AgentMesh Skill 安装失败", readableError(error, "请稍后重试"));
    } finally {
      setBusyTarget(null);
    }
  }

  async function installAllSkills(): Promise<void> {
    const targets = actionableRows.map((row) => row.tool);
    if (targets.length === 0) {
      return;
    }
    setBulkBusy(true);
    try {
      await onInstallAgentSkills({ targets, force: true });
      showStudioSuccess("AgentMesh Skill 安装成功", targets.map((target) => skillTargetLabels[target] ?? target).join("、"));
    } catch (error) {
      showStudioError("AgentMesh Skill 安装失败", readableError(error, "请稍后重试"));
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <Box component="section" className="settings-body-page settings-resource-page settings-skills-page" data-studio-section="agent-integrations">
      <section className="settings-resource-section" data-studio-section="agent-integrations-section">
        <Group className="settings-resource-section-header" justify="space-between" align="flex-start" gap="md" wrap="nowrap">
          <div className="settings-resource-section-title">
            <Group gap="xs" align="center" wrap="nowrap">
              <Text fw={800}>Skill 集成</Text>
              <Badge
                className="settings-skills-summary-badge"
                color={allReady ? "green" : "yellow"}
                variant={allReady ? "light" : "filled"}
              >
                {allReady ? `${readyCount} / ${toolRows.length} 正常` : `${readyCount} / ${toolRows.length} 已就绪`}
              </Badge>
            </Group>
            <Text size="xs" c="dimmed">管理各 Agent 应用的 CLI 接入、AgentMesh Skill 安装与生效状态。</Text>
          </div>
          <Group className="settings-integration-toolbar" gap="xs" align="center" wrap="nowrap">
            <Button
              type="button"
              className="studio-refresh-button"
              size="compact-xs"
              variant="subtle"
              color="gray"
              disabled={refreshBusy || busyTarget !== null || bulkBusy}
              data-studio-action="refresh-agent-integrations"
              onClick={() => {
                if (!refreshBusy && busyTarget === null && !bulkBusy) {
                  void refreshIntegrations(
                    "环境状态已刷新",
                    "环境状态刷新失败",
                  );
                }
              }}
              aria-busy={refreshBusy || undefined}
              title="检查更新"
              aria-label={refreshBusy ? "检查更新中" : "检查更新"}
              leftSection={refreshBusy ? <span className="settings-spinner" aria-hidden="true" /> : <RefreshIcon />}
            >
              {refreshBusy ? "检查中…" : "检查更新"}
            </Button>
            {actionableRows.length > 0 ? (
              <Button
                type="button"
                size="xs"
                loading={bulkBusy}
                disabled={refreshBusy || busyTarget !== null || bulkBusy}
                data-studio-action="install-all-agent-skills"
                onClick={() => void installAllSkills()}
              >
                {bulkLabel}
              </Button>
            ) : null}
          </Group>
        </Group>
        <div className="settings-resource-list" data-studio-section="agent-integrations-tools">
          {toolRows.map((row) => (
            <IntegrationToolRow
              key={row.tool}
              row={row}
              busy={busyTarget === row.tool}
              anyBusy={busyTarget !== null || refreshBusy || bulkBusy}
              refreshing={refreshBusy}
              onInstallSkill={() => void installSkill(row.tool)}
              t={t}
            />
          ))}
        </div>
      </section>
    </Box>
  );
}

function IntegrationToolRow({
  row,
  busy,
  anyBusy,
  refreshing,
  onInstallSkill,
  t,
}: {
  row: IntegrationToolRow;
  busy: boolean;
  anyBusy: boolean;
  refreshing: boolean;
  onInstallSkill: () => void;
  t: (key: StudioCopyKey) => string;
}): ReactElement {
  const cli = row.cli;
  const cliFound = cli?.found === true;
  const skillOk = row.skill.status === "ok";
  return (
    <div className="settings-resource-row settings-integration-row" data-studio-section={`agent-tool-${row.tool}`} data-agent-tool={skillTargetAdapters[row.tool]}>
      <div className="settings-resource-row-main is-static">
        <span className="settings-resource-row-title">{row.label}</span>
        {cliFound && cli ? (
          <>
            <span className="settings-resource-row-meta" title={cli.path ?? undefined}>
              {cli.adapter} · {cli.command} · {t("path")} {cli.path ?? t("targetMissing")}
            </span>
            <span className="settings-resource-row-detail">
              {t("version")} {cli.version} · {t("source")} {providerCliSourceText(cli, t)}
            </span>
            {cli.diagnostic ? <span className="settings-resource-row-detail" title={cli.diagnostic}>{cli.diagnostic}</span> : null}
          </>
        ) : (
          <span className="settings-resource-row-meta" title={cli?.diagnostic ?? undefined}>
            {cli?.diagnostic ?? "未检测到该 CLI，安装并确认它在 PATH 中可执行后再刷新。"}
          </span>
        )}
        <span className="settings-resource-row-detail" title={row.skill.expected_path || row.skill.hint}>
          AgentMesh Skill · {row.skill.expected_path || row.skill.hint}
        </span>
        {!refreshing && cliFound && manualSkillHint(row.skill.status) ? (
          <span className="settings-resource-row-detail is-error">{manualSkillHint(row.skill.status)}</span>
        ) : null}
      </div>
      <Group className="settings-resource-row-actions settings-integration-actions" gap={8} wrap="nowrap" align="center">
        {!refreshing && !cliFound ? <Badge color="gray" variant="light">{t("targetMissing")}</Badge> : null}
        <Badge
          color={refreshing ? "blue" : cliFound ? skillTargetColorFor(row.skill.status) : "gray"}
          variant={refreshing || !cliFound ? "light" : "filled"}
        >
          {refreshing ? "检查中" : skillTargetStatusLabel(row.skill.status)}
        </Badge>
        {!refreshing && cliFound && !skillOk ? (
          <Button size="compact-xs" loading={busy} disabled={anyBusy} data-studio-action="install-agent-skill" onClick={onInstallSkill}>
            {row.skill.status === "missing" ? "安装" : "修复"}
          </Button>
        ) : null}
      </Group>
    </div>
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

/** Build a unified row per supported tool, matching skill target + its CLI provider if found. */
function integrationToolRows(
  skillTargets: SkillTargetRow[],
  providerClis: StudioProviderCliToolReport[],
): IntegrationToolRow[] {
  const cliByTool = new Map(providerClis.map((cli) => [cli.tool, cli]));
  return skillTargetRows(skillTargets).map((skill) => ({
    tool: skill.target,
    label: skillTargetLabels[skill.target] ?? skill.target,
    cli: cliByTool.get(skill.target),
    skill,
  }));
}

/** Only surface a hint when the install button cannot resolve the problem by itself. */
function manualSkillHint(status: SkillTargetRow["status"]): string | undefined {
  if (status === "unreadable") {
    return "无法读取该文件，请检查文件与上级目录的权限。";
  }
  if (status === "failed") {
    return "安装失败，请查看运行日志或改用命令行安装。";
  }
  return undefined;
}

function skillTargetColorFor(status: SkillTargetRow["status"]): string {
  switch (status) {
    case "ok":
      return "green";
    case "missing":
      return "gray";
    case "content_mismatch":
      return "yellow";
    default:
      return "red";
  }
}

function skillTargetRows(rows: SkillTargetRow[]): Array<SkillTargetRow & { target: AgentMeshSkillTarget }> {
  return (Object.keys(skillTargetLabels) as AgentMeshSkillTarget[]).map((target) => {
    const row = rows.find((item) => item.target === target);
    return row
      ? { ...row, target }
      : { target, expected_path: "", status: "missing" as const, ok: false, expected: true };
  });
}

function readableError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : fallback;
}

function providerCliSourceText(
  tool: StudioProviderCliToolReport,
  t: (key: StudioCopyKey) => string,
): string {
  if (!tool.found) {
    return t("targetMissing");
  }
  switch (tool.source) {
    case "configured_path":
      return t("configuredPath");
    case "path":
      return t("pathSource");
    case "app_preference":
      return t("appPreference");
    case "well_known":
      return t("wellKnownPath");
    case "login_shell_probe":
      return t("loginShellProbe");
    case "missing":
      return t("targetMissing");
  }
}
