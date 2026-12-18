import { Alert, Button, Text, Title } from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { createStudioApiClient, normalizeStudioApiError, type StudioApiClient } from "../../api/client.js";
import { loadStudioAdvancedSettings, updateStudioAdvancedSettings, type StudioAdvancedSettingsPayload, type StudioAdvancedSettingsUpdateRequest } from "../../api/advanced-settings.js";
import { loadStudioAgentModels, loadStudioAgents, submitStudioAgentLifecycleOperation, type StudioAgentCreateRequest, type StudioAgentLifecycleSubmit, type StudioAgentModelListPayload } from "../../api/agents.js";
import { loadStudioCatalog } from "../../api/catalog.js";
import { loadStudioCompatibility } from "../../api/compatibility.js";
import { checkDesktopAppUpdate, installDesktopAppUpdate, isDesktopUpdaterAvailable, normalizeDesktopUpdaterError, relaunchDesktopApp, type DesktopAppUpdaterState } from "../../api/desktop-updater.js";
import { isDesktopPreferencesAvailable, loadDesktopPreferences, normalizeDesktopPreferenceError, saveCliAutoCheckPreference, saveDesktopAutoUpdatePreference } from "../../api/desktop-preferences.js";
import { installAgentSkills, installCommandLineTool, loadStudioIntegrations, type AgentMeshSkillTarget } from "../../api/integrations.js";
import { submitStudioPresetCreate, submitStudioPresetDelete, submitStudioPresetUpdate, type StudioPresetCreateRequest, type StudioPresetLifecycleResponse, type StudioPresetUpdateRequest } from "../../api/presets.js";
import { loadStudioUpdate } from "../../api/update.js";
import { submitStudioWorkflowCreate, submitStudioWorkflowDelete, submitStudioWorkflowUpdate, type StudioWorkflowCreateRequest, type StudioWorkflowLifecycleResponse, type StudioWorkflowUpdateRequest } from "../../api/workflows.js";
import { requireStudioMutationSuccess, showStudioError, showStudioSuccess } from "../../app/mutation-feedback.js";
import { AgentLifecycleState } from "../agents/AgentLifecyclePanel.js";
import { CatalogViewState } from "../catalog/CatalogView.js";
import { AdvancedSettingsState } from "../settings/AdvancedSettingsPanel.js";
import { AgentIntegrationsState } from "../settings/AgentIntegrationsPanel.js";
import { SettingsAboutState, SettingsCommandLineToolState } from "../settings/SettingsAboutPanel.js";
import { SettingsView, type SettingsTabId } from "../settings/SettingsView.js";
import type { GeneralSettingsState } from "../settings/GeneralSettingsPanel.js";
import { loadStudioGeneralSettings, updateStudioGeneralSettings, type StudioGeneralSettings, type StudioGeneralSettingsUpdate } from "../../api/general-settings.js";
import { WorkspaceBrand } from "./WorkspaceNavigation.js";
import { getToolCatalog } from "./tool-catalog.js";

type DesktopAutoUpdatePreferenceState = NonNullable<import("../settings/SettingsAboutPanel.js").SettingsAboutPanelProps["desktopAutoUpdate"]>["state"];

const SETTINGS_HEADERS: Record<SettingsTabId, { title: string; subtitle: string }> = {
  general: { title: "通用", subtitle: "配置界面显示、会话默认值和权限模式等常用偏好。" },
  resources: { title: "资源", subtitle: "管理 Agents、Workflows、Presets 和 MCP 服务。" },
  advanced: { title: "高级", subtitle: "配置用户默认值、阶段默认 Agent 和 Fallback 设置。" },
  about: { title: "关于", subtitle: "查看版本信息、更新和桌面端设置。" },
  skills: { title: "Agent Skill", subtitle: "检查各 CLI 环境并安装或修复 Agent Skill。" },
  manual: { title: "使用手册", subtitle: "工作空间、会话与团队、运行记录、退出与恢复的使用说明。" },
};

export function WorkspaceSettingsView({ client: providedClient }: { client?: StudioApiClient }) {
  const fallbackClient = useMemo(() => createStudioApiClient(), []);
  const client = providedClient ?? fallbackClient;
  const [catalogState, setCatalogState] = useState<CatalogViewState>({ status: "loading" });
  const [agentsState, setAgentsState] = useState<AgentLifecycleState>({ status: "loading" });
  const [advancedState, setAdvancedState] = useState<AdvancedSettingsState>({ status: "loading" });
  const [integrationsState, setIntegrationsState] = useState<AgentIntegrationsState>({ status: "loading" });
  const [aboutState, setAboutState] = useState<SettingsAboutState>({ status: "loading" });
  const [generalState, setGeneralState] = useState<GeneralSettingsState>({ status: "loading" });
  const [updaterState, setUpdaterState] = useState<DesktopAppUpdaterState>(isDesktopUpdaterAvailable() ? { status: "checking" } : { status: "unavailable" });
  const [updaterRefreshError, setUpdaterRefreshError] = useState<string>();
  const [desktopAutoUpdate, setDesktopAutoUpdate] = useState<DesktopAutoUpdatePreferenceState>({ status: "loading" });
  const [cliAutoCheck, setCliAutoCheck] = useState<DesktopAutoUpdatePreferenceState>({ status: "loading" });
  const [refreshingVersion, setRefreshingVersion] = useState(false);
  const [cliChecking, setCliChecking] = useState(0);
  const versionRefresh = useRef(false);

  const reloadCatalog = async () => setCatalogState({ status: "ready", catalog: await loadStudioCatalog(client) });
  const reloadAgents = async () => setAgentsState({ status: "ready", agents: (await loadStudioAgents(client)).agents });
  const reloadIntegrations = async (checkCli = false) => {
    if (checkCli) setCliChecking(value => value + 1);
    try { setIntegrationsState({ status: "ready", report: await loadStudioIntegrations(client, { checkCli }) }); }
    finally { if (checkCli) setCliChecking(value => Math.max(0, value - 1)); }
  };

  useEffect(() => {
    let active = true;
    setCatalogState({ status: "loading" }); setAgentsState({ status: "loading" }); setAdvancedState({ status: "loading" }); setIntegrationsState({ status: "loading" }); setAboutState({ status: "loading" });
    void loadStudioCatalog(client).then(catalog => { if (active) setCatalogState({ status: "ready", catalog }); }).catch(error => { if (active) setCatalogState({ status: "error", message: normalizeStudioApiError(error).message }); });
    void loadStudioAgents(client).then(({ agents }) => { if (active) setAgentsState({ status: "ready", agents }); }).catch(error => { if (active) setAgentsState({ status: "error", message: normalizeStudioApiError(error).message }); });
    void loadStudioAdvancedSettings(client).then(settings => { if (active) setAdvancedState({ status: "ready", settings }); }).catch(error => { if (active) setAdvancedState({ status: "error", message: normalizeStudioApiError(error).message }); });
    void loadStudioIntegrations(client, { checkCli: false }).then(report => { if (active) setIntegrationsState({ status: "ready", report }); }).catch(error => { if (active) setIntegrationsState({ status: "error", message: normalizeStudioApiError(error).message }); });
    void loadStudioCompatibility(client).then(async compatibility => {
      if (!active) return;
      setAboutState({ status: "ready", compatibility, update: { status: "loading" } });
      try { const report = await loadStudioUpdate(client); if (active) setAboutState({ status: "ready", compatibility, update: { status: "ready", report } }); }
      catch (error) { if (active) setAboutState({ status: "ready", compatibility, update: { status: "error", message: normalizeStudioApiError(error).message } }); }
    }).catch(error => { if (active) setAboutState({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { active = false; };
  }, [client]);

  useEffect(() => {
    let active = true;
    setGeneralState({ status: "loading" });
    void loadStudioGeneralSettings(client)
      .then(settings => { if (active) setGeneralState({ status: "ready", settings }); })
      .catch(error => { if (active) setGeneralState({ status: "error", message: normalizeStudioApiError(error).message }); });
    return () => { active = false; };
  }, [client]);

  useEffect(() => {
    if (!isDesktopPreferencesAvailable())
      return;
    let active = true;
    void loadDesktopPreferences().then(preferences => {
      if (!active) return;
      setDesktopAutoUpdate({ status: "ready", enabled: preferences.auto_check_updates });
      setCliAutoCheck({ status: "ready", enabled: preferences.auto_check_cli });
      if (preferences.auto_check_cli) void reloadIntegrations(true);
      if (preferences.auto_check_updates && isDesktopUpdaterAvailable()) {
        void checkDesktopAppUpdate()
          .then(result => { if (active) setUpdaterState(result); })
          .catch(error => { if (active) setUpdaterState({ status: "error", message: normalizeDesktopUpdaterError(error) }); });
      } else if (isDesktopUpdaterAvailable()) {
        setUpdaterState({ status: "idle" });
      }
    }).catch(error => {
      if (!active) return;
      if (isDesktopUpdaterAvailable()) setUpdaterState(current => current.status === "checking" ? { status: "idle" } : current);
      const message = normalizeDesktopPreferenceError(error);
      setDesktopAutoUpdate({ status: "error", enabled: true, message });
      setCliAutoCheck({ status: "error", enabled: true, message });
    });
    return () => { active = false; };
  }, [client]);

  const commandLineTool: SettingsCommandLineToolState = integrationsState.status === "ready"
    ? { status: "ready", report: integrationsState.report.command_line_tool, ...(cliChecking > 0 ? { checking: true } : {}), ...(integrationsState.refreshError ? { refreshError: integrationsState.refreshError } : {}) }
    : integrationsState.status === "error" ? { status: "error", message: integrationsState.message } : { status: "loading" };
  const updateAvailable = updaterState.status === "update_available" || integrationsState.status === "ready" && integrationsState.report.command_line_tool.status === "update_available";
  const agentOptions = agentsState.status === "ready" ? agentsState.agents : [];

  const createAgent = async (request: StudioAgentCreateRequest) => {
    const result = await submitStudioAgentLifecycleOperation(client, { action: "create", request });
    requireStudioMutationSuccess(result, "创建 Agent 失败");
    await Promise.all([reloadAgents(), reloadCatalog()]);
  };
  const submitAgent = async (request: StudioAgentLifecycleSubmit) => {
    const result = await submitStudioAgentLifecycleOperation(client, request);
    requireStudioMutationSuccess(result, "Agent 操作失败");
    await Promise.all([reloadAgents(), reloadCatalog()]);
  };
  const workflowResult = async (action: () => Promise<StudioWorkflowLifecycleResponse>) => { const result = await action(); await reloadCatalog(); return result; };
  const presetResult = async (action: () => Promise<StudioPresetLifecycleResponse>) => { const result = await action(); await reloadCatalog(); return result; };
  const submitCliInstall = async () => {
    const result = await installCommandLineTool(client, {});
    requireStudioMutationSuccess(result, "命令行工具安装失败");
    if (result.ok && "command_line_tool" in result.payload) setIntegrationsState({ status: "ready", report: result.payload });
  };
  const submitCliUninstall = async () => {
    const result = await installCommandLineTool(client, { action: "uninstall" });
    requireStudioMutationSuccess(result, "命令行工具卸载失败");
    if (result.ok && "command_line_tool" in result.payload) setIntegrationsState({ status: "ready", report: result.payload });
  };
  const installSkills = async (request: { targets: AgentMeshSkillTarget[]; force: boolean }) => {
    const result = await installAgentSkills(client, request);
    requireStudioMutationSuccess(result, "Agent Skill 安装失败");
    if (result.ok && "skills" in result.payload) {
      setIntegrationsState({ status: "ready", report: result.payload, skillResult: result.payload });
      const failed = result.payload.installed_targets.filter(target => !target.ok);
      if (failed.length) throw new Error(failed.map(target => target.error ?? `${target.target} 安装失败`).join("；"));
    }
  };
  const saveAdvanced = async (request: StudioAdvancedSettingsUpdateRequest): Promise<StudioAdvancedSettingsPayload> => {
    const settings = await updateStudioAdvancedSettings(client, request); setAdvancedState({ status: "ready", settings }); return settings;
  };
  const saveGeneral = async (patch: StudioGeneralSettingsUpdate): Promise<StudioGeneralSettings> => {
    const settings = await updateStudioGeneralSettings(client, patch);
    setGeneralState({ status: "ready", settings });
    return settings;
  };
  const refreshIntegrations = async () => {
    try {
      await reloadIntegrations(true);
      const catalog = await getToolCatalog(client).refresh();
      const failures = [catalog.error, ...Object.values(catalog.modelErrors)].filter(Boolean);
      if (failures.length) throw new Error(failures.join("；"));
    }
    catch (error) { throw new Error(normalizeStudioApiError(error).message); }
  };
  const saveDesktopUpdate = async (enabled: boolean) => {
    const previous = desktopAutoUpdate.status === "loading" ? true : desktopAutoUpdate.enabled;
    setDesktopAutoUpdate({ status: "saving", enabled });
    try { const saved = await saveDesktopAutoUpdatePreference(enabled); setDesktopAutoUpdate({ status: "ready", enabled: saved.auto_check_updates }); }
    catch (error) { setDesktopAutoUpdate({ status: "error", enabled: previous, message: normalizeDesktopPreferenceError(error) }); throw error; }
  };
  const saveCliCheck = async (enabled: boolean) => {
    const previous = cliAutoCheck.status === "loading" ? true : cliAutoCheck.enabled;
    setCliAutoCheck({ status: "saving", enabled });
    try { const saved = await saveCliAutoCheckPreference(enabled); setCliAutoCheck({ status: "ready", enabled: saved.auto_check_cli }); }
    catch (error) { setCliAutoCheck({ status: "error", enabled: previous, message: normalizeDesktopPreferenceError(error) }); throw error; }
  };
  const installUpdater = async () => {
    try {
      setUpdaterState({ status: "downloading", downloadedBytes: 0 });
      await installDesktopAppUpdate((downloadedBytes, totalBytes) => setUpdaterState({ status: "downloading", downloadedBytes, ...(totalBytes === undefined ? {} : { totalBytes }) }));
      setUpdaterState({ status: "restarting" }); await relaunchDesktopApp();
    }
    catch (error) { setUpdaterState({ status: "error", message: normalizeDesktopUpdaterError(error) }); }
  };
  const refreshVersions = async () => {
    if (versionRefresh.current) return;
    versionRefresh.current = true; setRefreshingVersion(true);
    const results = await Promise.allSettled([
      loadStudioUpdate(client).then(report => setAboutState(current => current.status === "ready" ? { ...current, update: { status: "ready", report } } : current)),
      reloadIntegrations(true),
      ...(isDesktopUpdaterAvailable() ? [checkDesktopAppUpdate().then(result => { setUpdaterRefreshError(undefined); setUpdaterState(result); }).catch(error => { const message = normalizeDesktopUpdaterError(error); setUpdaterRefreshError(message); throw error; })] : []),
    ]);
    const failures = results.filter(result => result.status === "rejected");
    if (failures.length) showStudioError("部分更新状态检查失败", failures.map(result => result.status === "rejected" ? String(result.reason) : "").join("；")); else showStudioSuccess("更新状态已刷新");
    versionRefresh.current = false; setRefreshingVersion(false);
  };

  return <div className="workspace-settings-page">
    <SettingsView
      sidebarHeader={<WorkspaceBrand />}
      header={(tab) => { const heading = SETTINGS_HEADERS[tab]; return <div className="workspace-settings-heading"><Title order={1}>{heading.title}</Title><Text size="sm" c="dimmed">{heading.subtitle}</Text></div>; }}
      resources={{ state: catalogState, agentLifecycle: { state: agentsState, onCreateAgent: createAgent, onAgentAction: submitAgent, onLoadAgentModels: adapter => loadStudioAgentModels(client, adapter) }, onCreateWorkflow: request => workflowResult(() => submitStudioWorkflowCreate(client, request)), onUpdateWorkflow: (id, request) => workflowResult(() => submitStudioWorkflowUpdate(client, id, request)), onDeleteWorkflow: id => workflowResult(() => submitStudioWorkflowDelete(client, id)), onCreatePreset: request => presetResult(() => submitStudioPresetCreate(client, request)), onUpdatePreset: (id, request) => presetResult(() => submitStudioPresetUpdate(client, id, request)), onDeletePreset: id => presetResult(() => submitStudioPresetDelete(client, id)) }}
      advanced={{ state: advancedState, agents: agentOptions, onSaveAdvancedSettings: saveAdvanced }}
      environment={{ state: integrationsState, onRefreshIntegrations: refreshIntegrations, onInstallAgentSkills: installSkills }}
      general={{ state: generalState, onSave: saveGeneral }}
      about={{ state: aboutState, refreshBusy: refreshingVersion, commandLineTool: { state: commandLineTool, onInstall: submitCliInstall, onUninstall: submitCliUninstall }, desktopUpdater: { state: updaterState, ...(updaterRefreshError ? { refreshError: updaterRefreshError } : {}), onInstall: installUpdater }, desktopAutoUpdate: isDesktopPreferencesAvailable() ? { state: desktopAutoUpdate, onChange: saveDesktopUpdate } : undefined, cliAutoCheck: isDesktopPreferencesAvailable() ? { state: cliAutoCheck, onChange: saveCliCheck } : undefined, onRefreshUpdate: refreshVersions }}
      updateAvailable={updateAvailable}
    />
  </div>;
}
