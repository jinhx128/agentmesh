import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { build as viteBuild } from "vite";

import { createStudioApiClient } from "../apps/studio-web/src/api/client.js";
import {
  checkDesktopAppUpdate,
  installDesktopAppUpdate,
  isDesktopUpdaterAvailable,
  normalizeDesktopUpdaterError,
  relaunchDesktopApp,
} from "../apps/studio-web/src/api/desktop-updater.js";
import {
  isDesktopPreferencesAvailable,
  loadDesktopPreferences,
  saveDesktopAutoUpdatePreference,
} from "../apps/studio-web/src/api/desktop-preferences.js";
import {
  loadStudioAdvancedSettings,
  updateStudioAdvancedSettings,
  type StudioAdvancedSettingsPayload,
} from "../apps/studio-web/src/api/advanced-settings.js";
import type { AgentMeshSkillTarget } from "../apps/studio-web/src/api/integrations.js";
import {
  type StudioMutationResponse,
} from "../apps/studio-web/src/api/mutations.js";
import {
  loadStudioAgentModels,
  loadStudioAgents,
  submitStudioAgentLifecycleOperation,
  type StudioAgentLifecycleOperation,
  type StudioAgentModelListPayload,
  type StudioAgentSummary,
} from "../apps/studio-web/src/api/agents.js";
import {
  loadStudioCatalog,
  type StudioCatalog,
} from "../apps/studio-web/src/api/catalog.js";
import {
  submitStudioWorkflowCreate,
  submitStudioWorkflowDelete,
  submitStudioWorkflowUpdate,
  type StudioWorkflowLifecycleOperation,
  type StudioWorkflowLifecycleResponse,
} from "../apps/studio-web/src/api/workflows.js";
import {
  closeStudioReviewerSession,
  deleteStudioRun,
  loadStudioArtifactPreview,
  loadStudioRunDetail,
  loadStudioRuns,
  purgeExpiredStudioReviewerSessions,
  type StudioArtifactPreview,
  type StudioRunDetail,
  type StudioRunSummary,
} from "../apps/studio-web/src/api/runs.js";
import {
  deleteStudioCall,
  loadStudioCallDetail,
  loadStudioCalls,
  type StudioCallDetail,
  type StudioCallSummary,
} from "../apps/studio-web/src/api/calls.js";
import {
  formatLocalDate,
  formatLocalDateTime,
  formatLocalTime,
} from "../apps/studio-web/src/app/time.js";
import {
  callResultStatusLabel,
  callErrorKindLabel,
  callStatusLabel,
  releaseVerdictLabel,
  reviewerSessionModeLabel,
  runStatusLabel,
  skillTargetStatusLabel,
  viewStateLabel,
} from "../apps/studio-web/src/app/status-labels.js";
import { StudioThemeProvider } from "../apps/studio-web/src/app/StudioThemeProvider.js";
import { CatalogView, type CatalogViewState } from "../apps/studio-web/src/features/catalog/CatalogView.js";
import { TomlRegistrationFields, WorkflowManualFieldsForm } from "../apps/studio-web/src/features/catalog/ManualFieldsForms.js";
import { buildWorkflowTomlFromManualFields } from "../apps/studio-web/src/features/catalog/manual-fields.js";
import {
  AgentEditForm,
  AgentLifecyclePanel,
  loadAgentModelOptionCache,
  modelOptionLabel,
  suggestAgentLabel,
  type AgentLifecyclePanelProps,
  type AgentLifecycleState,
} from "../apps/studio-web/src/features/agents/AgentLifecyclePanel.js";
import {
  SettingsAboutPanel,
  compareVersionStrings,
  isNewerVersion,
  type SettingsAboutState,
} from "../apps/studio-web/src/features/settings/SettingsAboutPanel.js";
import {
  GeneralSettingsPanel,
  type GeneralSettingsState,
} from "../apps/studio-web/src/features/settings/GeneralSettingsPanel.js";
import {
  DEFAULT_STUDIO_GENERAL_SETTINGS,
  loadStudioGeneralSettings,
  updateStudioGeneralSettings,
} from "../apps/studio-web/src/api/general-settings.js";
import {
  AgentIntegrationsPanel,
  type AgentIntegrationsState,
} from "../apps/studio-web/src/features/settings/AgentIntegrationsPanel.js";
import {
  SettingsView,
  type SettingsTabId,
} from "../apps/studio-web/src/features/settings/SettingsView.js";
import {
  RECENT_UPDATES,
  RecentUpdatesButton,
  recentReleaseUrl,
} from "../apps/studio-web/src/features/settings/RecentUpdatesButton.js";
import {
  installAgentSkills,
  installCommandLineTool,
  loadStudioIntegrations,
} from "../apps/studio-web/src/api/integrations.js";
import {
  loadStudioUpdate,
  type StudioUpdateReport,
} from "../apps/studio-web/src/api/update.js";
import {
  MANUAL_SECTIONS,
  ManualView,
} from "../apps/studio-web/src/features/manual/ManualView.js";
import { STUDIO_CSS, STUDIO_HTML, STUDIO_JS } from "../packages/app-server/src/assets.js";
import { createStudioServer } from "../packages/app-server/src/server.js";
import { groupedScenarios } from "./helpers/grouped-tests.js";

/** CatalogView is split into sibling modules; source assertions must cover all of them. */
function readCatalogSources(): string {
  const dir = path.resolve("apps/studio-web/src/features/catalog");
  return readdirSync(dir)
    .filter((file) => /\.tsx?$/.test(file))
    .sort()
    .map((file) => readFileSync(path.join(dir, file), "utf-8"))
    .join("\n");
}

test("studio ui scenarios (part 1)", groupedScenarios([
  ["Studio fallback serves only a minimal non-legacy shell", async () => {
  const { server, url } = await listen(createStudioServer());
  test.after(() => server.close());

  const html = await fetchText(`${url}/`);
  const css = await fetchText(`${url}/style.css`);
  const js = await fetchText(`${url}/studio.js`);

  assert.match(html, /data-studio-section="studio-fallback"/);
  assert.match(html, /正在等待 AgentMesh 资源/);
  assert.doesNotMatch(html, /AgentMesh Studio|React Studio/);
  assert.match(css, /\.fallback-panel/);
  assert.match(js, /studioFallback/);
  assert.doesNotMatch(html, /run-workspace|navigator-data-tabs|catalog-row/);
  assert.doesNotMatch(STUDIO_HTML, /run-workspace|workspace-layout|id="runs"/);
  assert.doesNotMatch(STUDIO_CSS, /navigator-data-tabs|run-search-row|catalog-row/);
  assert.match(STUDIO_JS, /minimal/);
}],
  ["React app CSS uses new layout hooks and no legacy selector contract", () => {
  const frontendCss = readFileSync(
    path.join(process.cwd(), "apps", "studio-web", "src", "styles.css"),
    { encoding: "utf-8" },
  );

  assert.match(frontendCss, /\.studio-workspace-scroll\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(frontendCss, /\.studio-workspace-scroll\.run-workspace-scroll\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(frontendCss, /\.studio-workspace-scroll\.run-workspace-scroll\s*\{[^}]*padding-right:\s*0;/s);
  assert.match(frontendCss, /\.studio-topbar-copy\s*\{[^}]*flex:\s*1 1 auto;/s);
  assert.match(frontendCss, /\.studio-topbar-copy\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(frontendCss, /\.studio-topbar-title\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(frontendCss, /\.studio-topbar-subtitle\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(frontendCss, /\.studio-topbar-subtitle\s*\{[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(frontendCss, /\.studio-nav-scroll\s*\{/);
  assert.match(frontendCss, /\.studio-data-navigator\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(frontendCss, /\.studio-nav-item\s+\.mantine-Button-label\s*\{[^}]*justify-content:\s*flex-start/s);
  assert.match(frontendCss, /\.studio-nav-item-title\s*\{[^}]*text-align:\s*left/s);
  assert.match(frontendCss, /\.studio-activity-item-shell\s+\.studio-nav-item\s*\{[^}]*border:\s*1px solid var\(--studio-border\);[^}]*border-radius:\s*var\(--studio-radius-control\);[^}]*background:\s*var\(--studio-n-0\);/s);
  assert.match(frontendCss, /\.studio-activity-item-shell\s*\+\s*\.studio-activity-item-shell\s*\{[^}]*margin-top:\s*2px;/s);
  assert.match(frontendCss, /\.studio-activity-item-shell\s+\.studio-nav-item:hover\s*\{[^}]*border-color:\s*var\(--studio-border-strong\);[^}]*background:\s*var\(--studio-n-1\);[^}]*box-shadow:\s*none;/s);
  assert.match(frontendCss, /\.studio-activity-item-shell\s+\.studio-nav-item\[aria-current="true"\]\s*\{[^}]*border-color:\s*color-mix\(in srgb, var\(--studio-p-3\) 38%, transparent\)\s*!important;[^}]*background:\s*var\(--studio-primary-soft\)\s*!important;/s);
  assert.match(frontendCss, /\.studio-auto-refresh-select\s*\{[^}]*flex:\s*0 0 44px/s);
  assert.match(frontendCss, /\.studio-auto-refresh-select\s+\.mantine-Select-input\s*\{/);
  assert.match(frontendCss, /\.studio-auto-refresh-option\[data-combobox-selected\]\s*\{[^}]*background:\s*var\(--studio-primary-soft\);[^}]*color:\s*var\(--studio-primary-ink\);/s);
  assert.doesNotMatch(frontendCss, /\.studio-auto-refresh-select\s+\.mantine-NativeSelect-input\s*\{/);
  assert.doesNotMatch(frontendCss, /\.studio-data-switch\s*\{/);
  assert.match(frontendCss, /\.studio-resource-card-layout\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(frontendCss, /\.studio-resource-card-main\s*\{[^}]*flex:\s*1 1 auto;/s);
  assert.match(frontendCss, /\.studio-resource-card-main\s*\{[^}]*min-width:\s*0;/s);
  assert.match(frontendCss, /\.studio-resource-card-actions\s*\{[^}]*flex:\s*0 0 auto;/s);
  assert.match(frontendCss, /\.studio-resource-card-actions\s*\{[^}]*margin-left:\s*auto;/s);
  assert.match(frontendCss, /\.event-field-badge\s+\.mantine-Badge-label\s*\{[^}]*text-transform:\s*none;/s);
  assert.match(frontendCss, /\.run-summary-row\s*\{[^}]*display:\s*grid;/s);
  assert.match(frontendCss, /\.run-summary-row\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s);
  assert.match(frontendCss, /\.run-summary-column\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s);
  assert.match(frontendCss, /\.run-summary-item\s*\{[^}]*display:\s*grid;/s);
  assert.match(frontendCss, /\.run-summary-item\s*\{[^}]*grid-template-columns:\s*72px\s+minmax\(0,\s*1fr\);/s);
  assert.match(frontendCss, /\.run-summary-item\s*\{[^}]*justify-items:\s*start;/s);
  assert.match(frontendCss, /\.run-summary-value\s*\{[^}]*text-align:\s*left;/s);
  assert.match(frontendCss, /@media \(max-width:\s*36em\)[\s\S]*\.run-summary-row\s*\{[^}]*grid-template-columns:\s*1fr;/s);
  assert.match(frontendCss, /\[data-studio-section="run-workspace"\]\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\[data-studio-section="run-workspace"\]\s*\{[^}]*min-height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-layout\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(190px,\s*230px\)/s);
  assert.doesNotMatch(frontendCss, /\.run-workspace-layout\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(220px,\s*280px\)/s);
  assert.match(frontendCss, /\.run-workspace-layout\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-layout\s*\{[^}]*min-height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-layout\s*\{[^}]*align-items:\s*stretch;/s);
  assert.match(frontendCss, /\.run-workspace-main,\s*\.run-workspace-side\s*\{[^}]*min-height:\s*0;/s);
  assert.match(frontendCss, /\.run-workspace-main\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-main\s*\{[^}]*display:\s*flex;/s);
  assert.match(frontendCss, /\.run-workspace-main\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(frontendCss, /\.run-workspace-main\s*\{[^}]*overflow-x:\s*hidden;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*\{[^}]*display:\s*flex;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*\{[^}]*min-height:\s*0;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*flex:\s*0 0 auto;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*>\s*\.mantine-Tabs-panel\s*\{[^}]*min-height:\s*0;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*>\s*\.mantine-Tabs-panel\s*\{[^}]*flex:\s*1 1 0;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*>\s*\.mantine-Tabs-panel\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(frontendCss, /\.run-detail-tabs\s*>\s*\.mantine-Tabs-panel\s*\{[^}]*overflow-x:\s*hidden;/s);
  assert.match(frontendCss, /\.run-workspace-side\s*\{[^}]*display:\s*flex;/s);
  assert.match(frontendCss, /\.run-workspace-side\s*\{[^}]*align-self:\s*stretch;/s);
  assert.match(frontendCss, /\.run-workspace-side\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-side\s*\{[^}]*max-height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-side\s*\{[^}]*overflow:\s*hidden;/s);
  assert.doesNotMatch(frontendCss, /\.run-workspace-side\s*\{[^}]*position:\s*sticky;/s);
  assert.doesNotMatch(frontendCss, /--run-workspace-fixed-height:\s*calc\(100vh - 176px\);/s);
  assert.match(frontendCss, /\.artifact-sidebar-panel\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(frontendCss, /\.run-workspace-side\s+\.artifact-sidebar-panel\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\.run-workspace-side\s+\.artifact-sidebar-panel\s*\{[^}]*min-height:\s*0;/s);
  assert.match(frontendCss, /\.artifact-sidebar-panel\s*>\s*\.mantine-Stack-root\s*\{[^}]*height:\s*100%;/s);
  assert.match(frontendCss, /\.artifact-sidebar-summary\s*\{[^}]*flex:\s*0 0 auto;/s);
  assert.match(frontendCss, /\.artifact-sidebar-list-heading\s*\{[^}]*flex:\s*0 0 auto;/s);
  assert.match(frontendCss, /\.artifact-sidebar-artifacts\s*\{[^}]*flex:\s*1 1 0;/s);
  assert.match(frontendCss, /\.artifact-sidebar-artifacts\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(frontendCss, /\.artifact-sidebar-list\s*\{[^}]*flex:\s*1 1 0;/s);
  assert.match(frontendCss, /\.artifact-sidebar-list\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(frontendCss, /\.artifact-sidebar-list\s*\{[^}]*padding:\s*3px 4px 4px;/s);
  assert.match(frontendCss, /\.artifact-sidebar-list\s*\{[^}]*box-sizing:\s*border-box;/s);
  assert.match(frontendCss, /\.artifact-sidebar-panel\.call-artifact-sidebar-panel\s*>\s*\.mantine-Stack-root\s*\{[^}]*height:\s*auto;/s);
  assert.match(frontendCss, /\.call-artifact-sidebar-panel\s+\.artifact-sidebar-list\s*\{[^}]*min-height:\s*auto;[^}]*flex:\s*0 1 auto;/s);
  assert.doesNotMatch(frontendCss, /\.studio-nav-item\[aria-current="true"\]\s*\{[^}]*outline:/s);
  assert.match(frontendCss, /\.artifact-sidebar-item\[aria-current="true"\]\s*\{[^}]*box-shadow:\s*inset 0 0 0 2px var\(--mantine-color-agentmesh-6\);/s);
  assert.doesNotMatch(frontendCss, /\.artifact-sidebar-item\[aria-current="true"\]\s*\{[^}]*outline:/s);
  assert.doesNotMatch(frontendCss, /\.artifact-sidebar-panel\s*\{[^}]*max-height:\s*calc\(100vh - 160px\);/s);
  assert.doesNotMatch(frontendCss, /\.run-workspace-side\s+\.artifact-sidebar-panel\s*\{[^}]*min-height:\s*calc\(100vh - 244px\);/s);
  assert.match(frontendCss, /\.mantine-Tabs-list\s*\{[^}]*width:\s*fit-content/s);
  assert.match(frontendCss, /\.mantine-Tabs-list::before\s*\{[^}]*display:\s*none/s);
  assert.match(frontendCss, /\.mantine-Tabs-tab\[data-active\]\s*\{[^}]*background:\s*#fff/s);
  assert.match(frontendCss, /\.mantine-Tabs-tab\[data-active\]::after\s*\{[^}]*display:\s*none/s);
  assert.match(frontendCss, /\.manual-section-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*position:\s*sticky;/s);
  assert.match(frontendCss, /\.manual-section-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*top:\s*0;/s);
  assert.match(frontendCss, /\.manual-section-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*z-index:\s*5;/s);
  assert.match(frontendCss, /\.settings-section-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*position:\s*sticky;/s);
  assert.match(frontendCss, /\.settings-section-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*top:\s*0;/s);
  assert.match(frontendCss, /\.settings-section-tabs\s*>\s*\.mantine-Tabs-list\s*\{[^}]*z-index:\s*5;/s);
  assert.doesNotMatch(frontendCss, /\.studio-language-switch/);
  assert.match(frontendCss, /:is\(button[\s\S]*\):not\(:disabled[\s\S]*cursor:\s*pointer/s);
  assert.match(frontendCss, /--studio-flow-node-width:\s*156px;/);
  assert.match(frontendCss, /--studio-flow-node-min-height:\s*88px;/);
  assert.match(frontendCss, /--studio-workflow-node-width:\s*132px;/);
  assert.match(frontendCss, /--studio-workflow-node-min-height:\s*72px;/);
  assert.match(frontendCss, /--studio-flow-connector-width:\s*28px;/);
  assert.match(frontendCss, /--studio-flow-connector-color:\s*var\(--studio-n-6\);/);
  assert.match(frontendCss, /\.workflow-nodes,\s*\.artifact-flow\s*\{[^}]*display:\s*flex/s);
  assert.match(frontendCss, /\.workflow-nodes,\s*\.artifact-flow\s*\{[^}]*flex-wrap:\s*nowrap/s);
  assert.match(frontendCss, /\.workflow-nodes,\s*\.artifact-flow\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(frontendCss, /\.workflow-nodes,\s*\.artifact-flow\s*\{[^}]*overflow-y:\s*hidden/s);
  assert.match(frontendCss, /\.workflow-nodes,\s*\.artifact-flow\s*\{[^}]*scroll-snap-type:\s*x proximity/s);
  assert.doesNotMatch(frontendCss, /\.workflow-step-stack/);
  assert.doesNotMatch(frontendCss, /\.workflow-step-stack\.selected\s*\{[^}]*flex-basis:\s*min\(560px/s);
  assert.doesNotMatch(frontendCss, /\.workflow-step-stack\.selected\s*\{[^}]*width:\s*min\(560px/s);
  assert.match(frontendCss, /\.workflow-step,\s*\.artifact-step\s*\{[^}]*display:\s*flex/s);
  assert.match(frontendCss, /\.workflow-step,\s*\.artifact-step\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(frontendCss, /\.workflow-connector,\s*\.artifact-connector\s*\{[^}]*flex:\s*0 0 var\(--studio-flow-connector-width\)/s);
  assert.match(frontendCss, /\.workflow-connector,\s*\.artifact-connector\s*\{[^}]*margin:\s*0 8px 0 4px/s);
  assert.match(frontendCss, /\.workflow-connector,\s*\.artifact-connector\s*\{[^}]*background:\s*var\(--studio-flow-connector-color\)/s);
  assert.match(frontendCss, /\.workflow-connector::after,\s*\.artifact-connector::after\s*\{[^}]*right:\s*0/s);
  assert.match(frontendCss, /\.workflow-connector::after,\s*\.artifact-connector::after\s*\{[^}]*border-left:\s*9px solid var\(--studio-flow-connector-color\)/s);
  assert.match(frontendCss, /\.workflow-stage-card\s*\{[^}]*min-height:\s*var\(--studio-workflow-node-min-height\)/s);
  assert.match(frontendCss, /\.workflow-stage-card\s*\{[^}]*width:\s*var\(--studio-workflow-node-width\)/s);
  assert.match(frontendCss, /\.workflow-stage-card\s*\{[^}]*max-width:\s*var\(--studio-workflow-node-width\)/s);
  assert.match(frontendCss, /\.workflow-stage-card\s+\*\s*\{[^}]*cursor:\s*pointer;/s);
  assert.match(frontendCss, /\.artifact-node\s*\{[^}]*min-height:\s*var\(--studio-flow-node-min-height\)/s);
  assert.match(frontendCss, /\.artifact-node\s*\{[^}]*width:\s*var\(--studio-flow-node-width\)/s);
  assert.match(frontendCss, /\.artifact-node\s*\{[^}]*max-width:\s*var\(--studio-flow-node-width\)/s);
  assert.doesNotMatch(frontendCss, /\.workflow-connector,\s*\.artifact-connector\s*\{[^}]*display:\s*none/s);
  assert.doesNotMatch(frontendCss, /\.workflow-stage-card,\s*\.artifact-node\s*\{[^}]*width:\s*100%/s);
  assert.doesNotMatch(frontendCss, /\.workflow-stage-card,\s*\.artifact-node\s*\{[^}]*min-height:\s*122px;/s);
  assert.doesNotMatch(frontendCss, /\.artifact-node\s*\{[^}]*min-height:\s*138px;/s);
  assert.match(frontendCss, /\.artifact-preview-panel\s+\.studio-code-block\s*\{[^}]*max-height:\s*min\(70vh,\s*760px\)/s);
  assert.match(frontendCss, /\.artifact-preview-panel\s+\.artifact-markdown\s*\{[^}]*max-height:\s*min\(70vh,\s*760px\)/s);
  assert.match(frontendCss, /\.artifact-preview-drawer\s+\.studio-code-block\s*\{[^}]*white-space:\s*pre;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer\s+\.studio-code-block\s*\{[^}]*overflow-wrap:\s*normal;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer\s+\.artifact-markdown\s*\{[^}]*max-height:\s*calc\(100vh - 240px\)/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-layout\s*\{[^}]*width:\s*100%;/s);
  assert.doesNotMatch(frontendCss, /--artifact-preview-drawer-main-width/);
  assert.doesNotMatch(frontendCss, /\.artifact-preview-drawer-layout\s*\{[^}]*grid-template-columns:/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s*\{[^}]*display:\s*flex;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s*\{[^}]*flex-direction:\s*column;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-panel\s*\{[^}]*padding:\s*6px 8px;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-panel\s*\{[^}]*margin-top:\s*0;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-grid\s*\{[^}]*gap:\s*4px;/s);
  assert.match(frontendCss, /\.artifact-info-item\s*\{[^}]*display:\s*grid;/s);
  assert.match(frontendCss, /\.artifact-info-item\s*\{[^}]*grid-template-columns:\s*max-content minmax\(0,\s*1fr\);/s);
  assert.match(frontendCss, /\.artifact-info-item\s*\{[^}]*align-items:\s*center;/s);
  assert.match(frontendCss, /\.artifact-info-label\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-item\s*\{[^}]*padding:\s*4px 7px;/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-value\s*\{[^}]*font-size:\s*var\(--studio-fs-md\);/s);
  assert.match(frontendCss, /\.artifact-preview-drawer-main\s+\.artifact-info-panel,\s*\.artifact-preview-drawer-main\s+\.studio-code-block,\s*\.artifact-preview-drawer-main\s+\.artifact-markdown\s*\{[^}]*width:\s*100%;/s);
  assert.doesNotMatch(frontendCss, /\.artifact-preview-drawer-gutter/);
  assert.match(frontendCss, /\.artifact-sidebar-item\s*\{[^}]*min-height:\s*42px;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item\s+\.mantine-Button-label\s*\{[^}]*padding:\s*8px 10px;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item-row\s*\{[^}]*align-items:\s*flex-start;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item-row\s*\{[^}]*min-width:\s*0;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item-main\s*\{[^}]*flex:\s*1 1 0;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item-main\s*\{[^}]*min-width:\s*0;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item-time\s*\{[^}]*flex:\s*0 0 auto;/s);
  assert.match(frontendCss, /\.artifact-sidebar-item-time\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.doesNotMatch(frontendCss, /\.artifact-sidebar-item-status/);
  assert.match(frontendCss, /@media \(max-width:\s*36em\)/);
  assert.match(frontendCss, /\.studio-navbar\s*\{[^}]*position:\s*static !important/s);
  assert.match(frontendCss, /\.studio-navbar\s*\{[^}]*height:\s*auto !important/s);
  assert.match(frontendCss, /\.studio-workspace-scroll\.run-workspace-scroll\s*\{[^}]*overflow:\s*visible;/s);
  assert.match(frontendCss, /\.run-workspace-main\s*\{[^}]*height:\s*auto;[^}]*overflow:\s*visible;/s);
  assert.doesNotMatch(frontendCss, /\.navigator-data-tabs|\.run-search-row|\.catalog-row|\.app-tab/);
  assert.doesNotMatch(frontendCss, /font-size:\s*[^;]*vw|orb/i);

}],
  ["Studio silver theme exposes canonical tokens", () => {
  const frontendCss = readFileSync(
    path.join(process.cwd(), "apps", "studio-web", "src", "styles.css"),
    "utf-8",
  );
  const themeSource = readFileSync(
    path.join(process.cwd(), "apps", "studio-web", "src", "app", "StudioThemeProvider.tsx"),
    "utf-8",
  );
  const gitignoreSource = readFileSync(path.join(process.cwd(), ".gitignore"), "utf-8");

  for (const token of [
    "--studio-canvas: var(--studio-n-1)",
    "--studio-surface: #ffffff",
    "--studio-ink: var(--studio-n-9)",
    "--studio-muted: var(--studio-n-7)",
    "--studio-primary: var(--studio-p-6)",
    "--studio-primary-ink: var(--studio-p-7)",
    "--studio-success: var(--studio-ok-7)",
    "--studio-warning: var(--studio-warn-6)",
    "--studio-danger: var(--studio-danger-6)",
    "--studio-p-6: var(--mantine-color-agentmesh-6)",
    "--studio-n-9: var(--mantine-color-gray-9)",
    "--studio-radius-shell: 18px",
    "--studio-motion-fast: 140ms",
  ]) {
    assert.ok(frontendCss.includes(token), `missing silver UI token: ${token}`);
  }
  assert.doesNotMatch(frontendCss, /#fbf7f4/i);
  assert.match(themeSource, /const agentmeshSlate: MantineColorsTuple/);
  assert.match(themeSource, /"#4f6079"/i);
  assert.match(themeSource, /primaryColor:\s*"agentmesh"/);
  assert.doesNotMatch(themeSource, /primaryColor:\s*"workspace"/);
  assert.doesNotMatch(frontendCss, /--studio-primary:\s*#/);
  assert.match(themeSource, /defaultRadius:\s*"md"/);
  assert.match(themeSource, /autoContrast:\s*true/);
  assert.match(themeSource, /primaryShade:\s*\{[\s\S]*light:\s*6/);
  assert.doesNotMatch(themeSource, /agentmeshBlue/);
  assert.match(gitignoreSource, /(?:^|\n)\.superpowers\/(?:\n|$)/);
}],
  ["about update checks show checking placeholders without loading banners", () => {
  const loading = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "loading" },
  }, {
    state: { status: "checking" },
    onCheck: async () => {},
    onInstall: async () => {},
  }, {
    state: { status: "ready", checking: true, report: { ...integrationsFixture().command_line_tool, latest_version: "unknown", status: "unknown" } },
    onInstall: async () => {},
    onRefresh: async () => {},
  });
  assert.doesNotMatch(loading, /正在检查发布版本|正在检测命令行工具/);
  assert.doesNotMatch(loading, /暂不可用|状态未知/);
  assert.match(loading, /data-studio-section="settings-desktop-app"[\s\S]*当前版本[\s\S]*>检查中</);
  assert.match(loading, /data-studio-section="settings-desktop-app"[\s\S]*正在检查最新版本…/);
  assert.match(loading, /data-studio-section="settings-command-line-tool"[\s\S]*aria-label="检查 CLI 状态中"/);
  const cliLoading = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() },
  }, undefined, { state: { status: "loading" }, onInstall: async () => {}, onRefresh: async () => {} });
  assert.match(cliLoading, /data-studio-section="settings-command-line-tool"[\s\S]*aria-label="检查 CLI 状态中"/);
  assert.doesNotMatch(cliLoading, /正在检测命令行工具|暂不可用|状态未知/);
}],
  ["both version cards own their refresh controls and show busy states", () => {
  const settingsAboutSource = readFileSync(
    path.resolve("apps/studio-web/src/features/settings/SettingsAboutPanel.tsx"),
    "utf-8",
  );
  const workspaceSettingsSource = readFileSync(
    path.resolve("apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx"),
    "utf-8",
  );
  const desktopRefreshSource = workspaceSettingsSource.slice(
    workspaceSettingsSource.indexOf("const refreshDesktopUpdate"),
    workspaceSettingsSource.indexOf("const refreshCliStatus"),
  );
  const cliRefreshSource = workspaceSettingsSource.slice(
    workspaceSettingsSource.indexOf("const refreshCliStatus"),
    workspaceSettingsSource.indexOf("return <div className=\"workspace-settings-page\">"),
  );
  assert.match(desktopRefreshSource, /loadStudioUpdate\(client\)/);
  assert.match(desktopRefreshSource, /checkDesktopAppUpdate\(\)/);
  assert.doesNotMatch(desktopRefreshSource, /refreshCli\(/);
  assert.match(cliRefreshSource, /refreshCli\(true\)/);
  assert.doesNotMatch(cliRefreshSource, /loadStudioUpdate|checkDesktopAppUpdate/);
  const buttonSource = settingsAboutSource.slice(
    settingsAboutSource.indexOf("function UpdateRefreshButton"),
    settingsAboutSource.indexOf("function RefreshIcon"),
  );
  assert.match(buttonSource, /busy \? <span className="settings-spinner"[\s\S]*: <RefreshIcon/);
  assert.match(buttonSource, /\{busy \? "检查中…" : "检查更新"\}/);
  assert.match(buttonSource, /aria-busy=\{busy \|\| undefined\}/);
  assert.doesNotMatch(buttonSource, /ActionIcon|loading=\{busy\}/);
  const html = renderStudioElement(React.createElement(SettingsAboutPanel, {
    state: { status: "ready", compatibility: compatibilityFixture(), update: { status: "ready", report: updateFixture() } },
    refreshBusy: true,
    onRefreshUpdate: async () => {},
    desktopUpdater: { state: { status: "current" }, onInstall: async () => {} },
    commandLineTool: {
      state: { status: "ready", checking: true, report: integrationsFixture().command_line_tool },
      onInstall: async () => {},
      onRefresh: async () => {},
    },
  } as Parameters<typeof SettingsAboutPanel>[0]));
  assert.equal((html.match(/aria-busy="true"/g) ?? []).length, 2);
  assert.equal((html.match(/class="settings-spinner"/g) ?? []).length, 2);
  assert.equal((html.match(/mantine-Button-label">检查中…/g) ?? []).length, 2);
  assert.doesNotMatch(html, /mantine-Loader|data-studio-action="refresh-version-update"/);
  const desktop = html.slice(
    html.indexOf('data-studio-section="settings-desktop-app"'),
    html.indexOf('data-studio-section="settings-command-line-tool"'),
  );
  const cli = html.slice(html.indexOf('data-studio-section="settings-command-line-tool"'));
  assert.match(desktop, /data-studio-action="refresh-desktop-update"/);
  assert.match(cli, /data-studio-action="refresh-cli-status"/);
  assert.match(desktop, /正在检查最新版本…/);
  assert.doesNotMatch(desktop, /已是最新/);
}],
  ["general settings hold global display, permission and session defaults", () => {
  const general = renderGeneralSettingsPanel({ status: "ready", settings: { ...DEFAULT_STUDIO_GENERAL_SETTINGS, defaultPermissionMode: "read-only", rebindOnRouteChange: true } });
  assert.match(general, /data-studio-section="general-settings"/);
  assert.doesNotMatch(general, /data-studio-section="general-reply-display"/);
  assert.doesNotMatch(general, />界面显示</);
  assert.match(general, />折叠成员回复</);
  assert.doesNotMatch(general, /默认折叠成员回复/);
  assert.match(general, /aria-label="折叠成员回复"/);
  assert.match(general, /data-studio-section="general-session-defaults"/);
  assert.ok(general.indexOf("data-studio-section=\"general-session-defaults\"") < general.indexOf("data-studio-section=\"general-default-reply-folded\""));
  assert.ok(general.indexOf("data-studio-section=\"general-session-defaults\"") < general.indexOf("data-studio-section=\"general-default-permission\""));
  assert.match(general, /data-studio-section="general-default-permission"/);
  assert.match(general, /aria-label="默认权限模式"/);
  assert.match(general, /data-studio-section="general-request-duration"/);
  assert.match(general, /aria-label="每条请求最长运行"/);
  assert.match(general, /data-studio-section="general-rebind-on-route-change"/);
  assert.match(general, /aria-label="服务配置变化时沿用原会话"/);
  assert.doesNotMatch(general, /更新检查|自动检测更新|general-update-check|general-desktop-update|general-cli-update/);
  assert.equal((general.match(/type="checkbox"/g) ?? []).length, 2);
  const errorState = renderGeneralSettingsPanel({ status: "error", message: "permission denied" });
  assert.match(errorState, /通用设置读取失败/);
  assert.match(errorState, /permission denied/);
  const defaults = renderGeneralSettingsPanel({ status: "ready", settings: DEFAULT_STUDIO_GENERAL_SETTINGS });
  assert.match(defaults, /默认权限模式/);
  assert.match(defaults, /新建会话默认使用，默认「工作区」/);
}],
  ["CLI settings keep each refresh and latest status scoped to its card or installation", () => {
  const report = integrationsFixture().command_line_tool!;
  report.installations.unshift({ id: "app", kind: "app", path: report.launcher_path, managed: true, version: "0.1.9", active: true });
  for (const row of report.installations) if (row.kind === "npm") row.active = false;
  const html = renderSettingsAboutPanel({ status: "ready", compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() } }, {
      state: { status: "current" }, onInstall: async () => {},
    }, {
      state: { status: "ready", report }, onInstall: async () => {}, onRefresh: async () => {},
    }, undefined, { state: { status: "ready", enabled: true }, onChange: async () => {} });
  assert.match(html, /App 内置/);
  assert.match(html, /npm 全局安装/);
  assert.equal((html.match(/当前生效/g) ?? []).length, 1);
  assert.equal((html.match(/设为默认/g) ?? []).length, 1);
  assert.equal((html.match(/aria-label="检查桌面应用更新"/g) ?? []).length, 1);
  assert.equal((html.match(/aria-label="检查 CLI 状态"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /刷新版本与 CLI 状态|重新检测|安装 App 版本|PATH 中的 agentmesh/);
  const desktopCard = html.slice(html.indexOf('data-studio-section="settings-desktop-app"'), html.indexOf('data-studio-section="settings-command-line-tool"'));
  assert.ok(desktopCard.indexOf("已是最新") > desktopCard.indexOf("最新版本"));
  assert.match(desktopCard, /data-studio-action="refresh-desktop-update"/);
  const cliCard = html.slice(html.indexOf('data-studio-section="settings-command-line-tool"'));
  const cliSummary = cliCard.slice(0, cliCard.indexOf("studio-cli-table-head"));
  assert.ok(cliCard.indexOf('aria-label="自动检测更新"') < cliCard.indexOf('App 内置'));
  assert.match(cliCard, /data-studio-action="refresh-cli-status"/);
  assert.match(cliSummary, /当前生效 · App 内置/);
  assert.match(cliSummary, /studio-version-summary-line/);
  assert.match(cliSummary, /studio-version-state[^>]*data-tone="success"[^>]*>已是最新/);
  assert.doesNotMatch(cliSummary, /随桌面应用升级/);
  assert.doesNotMatch(cliSummary, /studio-version-meta/);
  assert.doesNotMatch(cliCard, /npm 最新版本/);
  assert.match(cliCard, /studio-cli-row-status[^>]*data-tone="success"[^>]*>生效中/);
  assert.match(cliCard, /studio-cli-version-state[^>]*data-tone="warning"[^>]*>有新版本 0\.1\.10/);
  assert.match(cliCard, />已安装 · 2</);
  assert.match(cliCard, />版本</);
  assert.match(cliCard, />操作</);
  assert.equal((cliCard.match(/aria-label="更多操作"/g) ?? []).length, 1);
  assert.doesNotMatch(cliCard, />卸载</);
}],
  ["CLI summary reflects the active channel while npm row keeps its own latest status", () => {
  const report = integrationsFixture().command_line_tool!;
  const npm = report.installations.find(row => row.kind === "npm")!;
  npm.version = "0.1.10"; npm.latest_version = "0.1.10"; npm.update_available = false; npm.active = false;
  report.installations.unshift({ id: "app", kind: "app", path: report.launcher_path, managed: true, version: "0.1.9", active: true });
  const html = renderSettingsAboutPanel({ status: "ready", compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() } }, undefined, {
      state: { status: "ready", report }, onInstall: async () => {}, onRefresh: async () => {},
    });
  const cliCard = html.slice(html.indexOf('data-studio-section="settings-command-line-tool"'));
  const listStart = cliCard.indexOf("studio-cli-table-head");
  const summary = cliCard.slice(0, listStart);
  const npmRow = cliCard.slice(listStart);
  assert.match(summary, /当前生效 · App 内置/);
  assert.match(summary, /studio-version-summary-line/);
  assert.match(summary, /0\.1\.9/);
  assert.match(summary, /已是最新/);
  assert.doesNotMatch(summary, /随桌面应用升级|npm 最新版本|npm 全局安装/);
  assert.doesNotMatch(summary, /studio-version-meta/);
  assert.match(npmRow, /已是最新/);
  assert.doesNotMatch(npmRow, /更新至/);

  const appOutdated = renderSettingsAboutPanel({ status: "ready", compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() } }, undefined, {
      state: { status: "ready", report: {
        ...report,
        installations: report.installations.map(row => row.kind === "app" ? { ...row, version: "0.1.8" } : row),
      } }, onInstall: async () => {}, onRefresh: async () => {},
    });
  assert.match(appOutdated.slice(0, appOutdated.indexOf("studio-cli-table-head")), /有新版本 0\.1\.9/);

  const npmActive = renderSettingsAboutPanel({ status: "ready", compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() } }, undefined, {
      state: { status: "ready", report: {
        ...report,
        installations: report.installations.map(row => row.kind === "app"
          ? { ...row, active: false }
          : row.kind === "npm"
            ? { ...row, active: true, version: "0.1.9", latest_version: "0.1.10", update_available: true }
            : row),
      } }, onInstall: async () => {}, onRefresh: async () => {},
    });
  const npmSummary = npmActive.slice(npmActive.indexOf('data-studio-section="settings-command-line-tool"'), npmActive.indexOf("studio-cli-table-head"));
  assert.match(npmSummary, /当前生效 · npm 全局安装/);
  assert.equal((npmSummary.match(/npm 全局安装/g) ?? []).length, 1);
  assert.match(npmSummary, /有新版本 0\.1\.10/);
  assert.doesNotMatch(npmSummary, /npm 最新版本/);
}],
  ["about still holds the automatic update check switches", () => {
  const html = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() },
  }, undefined, {
    state: { status: "ready", report: integrationsFixture().command_line_tool },
    onInstall: async () => {},
  }, {
    state: { status: "ready", enabled: true },
    onChange: async () => {},
  }, {
    state: { status: "error", enabled: false, message: "permission denied" },
    onChange: async () => {},
  });
  assert.match(html, /自动检测更新/);
  assert.match(html, /aria-label="自动检测更新说明"/);
  assert.doesNotMatch(html, /启动桌面应用时自动检查一次/);
  assert.match(html, /命令行工具更新偏好读取或保存失败/);
  assert.match(html, /permission denied/);
  assert.equal((html.match(/aria-label="自动检测更新"/g) ?? []).length, 2);
}],
  ["Studio silver components map update and status semantics", () => {
  const settings = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() },
  }, {
    state: {
      status: "update_available",
      currentVersion: "0.1.10",
      version: "0.1.11",
      notes: "Updater enabled",
    },
    onCheck: async () => {},
    onInstall: async () => {},
  });
  const workspaceCss = readFileSync(
    path.resolve("apps/studio-web/src/features/workspaces/workspace-client.css"),
    "utf-8",
  );
  const workspaceClientSource = readFileSync(
    path.resolve("apps/studio-web/src/features/workspaces/WorkspaceClient.tsx"),
    "utf-8",
  );
  const frontendCss = readFileSync(
    path.resolve("apps/studio-web/src/styles.css"),
    "utf-8",
  );
  const integrationsSource = readFileSync(
    path.resolve("apps/studio-web/src/features/settings/AgentIntegrationsPanel.tsx"),
    "utf-8",
  );
  const settingsAboutSource = readFileSync(
    path.resolve("apps/studio-web/src/features/settings/SettingsAboutPanel.tsx"),
    "utf-8",
  );

  assert.match(settings, /class="[^"]*studio-subcard[^"]*"/);
  assert.match(settings, /class="[^"]*studio-update-card[^"]*"/);
  assert.match(settings, /class="[^"]*studio-version-summary[^"]*"/);
  for (const selector of [
    ".mantine-Button-root",
    ".mantine-Input-input",
    ".mantine-Tabs-list",
    ".studio-subcard",
    ".studio-update-card",
    ".studio-info-item",
    ".studio-resource-card",
    ".artifact-markdown",
  ]) {
    assert.ok(frontendCss.includes(selector), `missing component selector: ${selector}`);
  }
  assert.match(frontendCss, /\.status\.ready,[\s\S]*var\(--studio-success\)/);
  assert.match(frontendCss, /\.status\.aborted[\s\S]*var\(--studio-danger\)/);
  assert.match(frontendCss, /\.status\.timed_out,[\s\S]*\.status\.timeout,[\s\S]*\.status\.awaiting_current,[\s\S]*\.status\.stale[\s\S]*var\(--studio-warning\)/);
  assert.match(frontendCss, /\.status\.current,[\s\S]*\.status\.running[\s\S]*var\(--studio-primary-ink\)/);
  assert.match(frontendCss, /\.status\.failed,[\s\S]*var\(--studio-danger\)/);
  assert.match(frontendCss, /--mantine-color-dimmed:\s*var\(--studio-muted\)/);
  assert.match(frontendCss, /\.studio-version-summary\s*\{[^}]*linear-gradient/s);
  assert.match(frontendCss, /\.studio-version-number\s*\{[^}]*font-variant-numeric:\s*tabular-nums/s);
  assert.match(frontendCss, /\.studio-cli-installation-list\s*\{[^}]*border:/s);
  assert.match(frontendCss, /\.studio-cli-installation \+ \.studio-cli-installation\s*\{[^}]*border-top/s);
  assert.match(frontendCss, /\.studio-cli-row-status::before\s*\{[^}]*border-radius:\s*999px/s);
  assert.match(frontendCss, /\.studio-cli-table\s*\{[^}]*container-type:\s*inline-size/s);
  assert.match(frontendCss, /\.studio-cli-table-head\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1\.8fr\) minmax\(110px, 0\.7fr\) minmax\(230px, 1\.1fr\)/s);
  assert.match(frontendCss, /\.studio-cli-installation\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1\.8fr\) minmax\(110px, 0\.7fr\) minmax\(230px, 1\.1fr\)[^}]*padding:\s*15px 4px/s);
  assert.match(frontendCss, /\.studio-cli-col-actions\s*\{[^}]*justify-content:\s*flex-end/s);
  assert.match(frontendCss, /\.studio-cli-version-state\[data-tone="warning"\]\s*\{[^}]*var\(--studio-warning\)/s);
  assert.match(frontendCss, /@container \(max-width: 680px\)[\s\S]*\.studio-cli-table-head[\s\S]*display:\s*none/);
  assert.match(frontendCss, /@container \(max-width: 380px\)[\s\S]*\.studio-cli-col-version[\s\S]*grid-column:\s*1/);
  assert.doesNotMatch(frontendCss, /\.studio-cli-active|\.studio-cli-update-state|\.studio-cli-detail|\.studio-cli-row-side|\.studio-cli-actions/);
  assert.doesNotMatch(settingsAboutSource, /安装路径　|studio-cli-active|studio-cli-update-state|studio-cli-row-side|studio-cli-row-main/);
  assert.match(settingsAboutSource, /className="studio-cli-table-head"/);
  assert.match(settingsAboutSource, /className="studio-cli-col-version"/);
  assert.match(settingsAboutSource, /<Menu position="bottom-end" withinPortal keepMounted>/);
  assert.match(settingsAboutSource, /row\.kind === "npm" && row\.managed && report\.supported[\s\S]*<Menu\.Item color="red"[\s\S]*?>卸载<\/Menu\.Item>/);
  assert.match(settingsAboutSource, /className="studio-cli-path" title=\{row\.path\}/);
  assert.match(frontendCss, /\.recent-updates-actions\s*\{[^}]*border-top/s);
  assert.match(workspaceCss, /\.general-settings-page\s*\{[^}]*max-width:\s*1080px/s);
  assert.match(workspaceCss, /\.settings-body-page\s*\{[^}]*max-width:\s*1080px/s);
  assert.match(workspaceCss, /\.settings-manual-page\s*\{[^}]*max-width:\s*1080px/s);
  assert.match(workspaceCss, /\.general-setting-row\s*\{[^}]*min-height:\s*60px/s);
  assert.match(workspaceCss, /\.settings-section-toolbar\s*\{[^}]*justify-content:\s*space-between/s);
  for (const tool of ["codex", "claude", "opencode", "antigravity"]) {
    assert.match(frontendCss, new RegExp(`--studio-cli-${tool}-soft:\\s*#[0-9a-f]{6}`, "i"));
    assert.match(workspaceCss, new RegExp(`\\.settings-resource-group\\[data-agent-tool="[^"]+"\\][\\s\\S]*--resource-tool-soft:\\s*var\\(--studio-cli-${tool}-soft\\)`, "s"));
  }
  assert.match(workspaceCss, /\.settings-resource-group\[data-agent-tool\]\s+\.settings-resource-group-heading h3\s*\{[^}]*color:\s*var\(--resource-tool-ink\)/s);
  assert.match(workspaceCss, /\.settings-resource-row-meta,\s*\.settings-resource-row-detail\s*\{[^}]*color:\s*var\(--studio-n-7\);/s);
  assert.doesNotMatch(workspaceCss, /\.settings-resource-filter/);
  assert.match(workspaceCss, /\.agent-form-field-row\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);[^}]*gap:\s*12px;/s);
  assert.match(workspaceCss, /\.workspace-rail-update-dot\s*\{[^}]*background:\s*var\(--studio-info-6\)/s);
  assert.match(workspaceCss, /\.settings-update-dot\s*\{[^}]*background:\s*var\(--studio-info-6\)/s);
  assert.match(workspaceClientSource, /onUpdateAvailableChange=\{setSettingsUpdateAvailable\}/);
  assert.match(workspaceClientSource, /checkDesktopAppUpdate\(\)/);
  assert.match(readFileSync("apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx", "utf8"), /if \(updateStatusSettled\) onUpdateAvailableChange\?\.\(updateAvailable\)/);
  assert.match(frontendCss, /\.mantine-Tabs-tab\[data-active\][^{]*\{[^}]*color:\s*var\(--studio-primary-ink\)/s);
  assert.match(frontendCss, /\.mantine-Tabs-tab:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--studio-primary-ink\)/s);
  assert.match(frontendCss, /\.status\.current,[\s\S]*\.status\.running\s*\{[^}]*color:\s*var\(--studio-primary-ink\)/s);
  assert.doesNotMatch(frontendCss, /#7b8492|#5d6674/i);
  assert.match(integrationsSource, /data-studio-section="agent-integrations-tools"/);
  assert.match(integrationsSource, /data-studio-section="agent-integrations-section"/);
  assert.doesNotMatch(integrationsSource, /<Tabs|agent-integrations-tool-tabs/);
  assert.match(integrationsSource, /refreshing=\{refreshBusy\}/);
  assert.match(integrationsSource, /refreshing \? "检查中" : skillTargetStatusLabel\(row\.skill\.status\)/);
  assert.doesNotMatch(integrationsSource, /commandStatusLabel|commandLine\.status/);
  assert.match(settingsAboutSource, /action="refresh-cli-status"/);
  assert.match(settingsAboutSource, /function desktopStatusColor[\s\S]*state\.status === "error"\) return "red"/);
  assert.match(settingsAboutSource, /state\.status === "error" \? <Alert color="red"/);
  assert.doesNotMatch(settingsAboutSource, /combinedUpdateStatus|overallStatus/);
  assert.match(settingsAboutSource, /role="status"/);
  assert.match(settingsAboutSource, /aria-live="polite"/);
  assert.doesNotMatch(
    frontendCss,
    /#f45d3d|#fff3ee|#ffd0c4|#ffe0d7|#b5432d|#fffdfc|#fff8f5|#fffaf8|#ffc7ba|#ffb19f|#ffb4b0/i,
  );
  assert.doesNotMatch(
    frontendCss,
    /var\(--studio-(?:bg|text|accent|accent-soft|surface-soft|surface-tint)\)/,
  );
  assert.doesNotMatch(
    frontendCss,
    /--studio-(?:bg|text|accent|accent-soft|surface-soft|surface-tint):/,
  );
  assert.doesNotMatch(
    readFileSync(path.resolve("tests-node/studio-ui.test.ts"), "utf-8"),
    /\}\s+as unknown as Extract<AgentIntegrationsState/,
  );
}],
  ["Studio silver responsive rules preserve accessibility", () => {
  const frontendCss = readFileSync(
    path.resolve("apps/studio-web/src/styles.css"),
    "utf-8",
  );
  const themeSource = readFileSync(
    path.resolve("apps/studio-web/src/app/StudioThemeProvider.tsx"),
    "utf-8",
  );

  assert.match(frontendCss, /@media \(max-width:\s*64em\)/);
  assert.match(frontendCss, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(frontendCss, /@media \(max-width:\s*36em\)[\s\S]*grid-template-columns:\s*1fr/);
  assert.match(frontendCss, /:focus-visible/);
  assert.match(
    frontendCss,
    /\.artifact-preview-drawer-layout\s*\{[\s\S]*padding-top:\s*12px;/,
  );
  assert.match(
    frontendCss,
    /@media \(prefers-reduced-motion:\s*reduce\)[\s\S]*transition-duration:\s*0\.01ms !important/,
  );
  for (const component of ["Modal", "Drawer"]) {
    assert.match(
      themeSource,
      new RegExp(`${component}\\.extend\\(\\{[\\s\\S]*closeButtonProps:\\s*\\{[\\s\\S]*"aria-label":\\s*"关闭"`),
    );
  }
}],
  ["Studio frontend build keeps JavaScript chunks under the Vite warning threshold", async () => {
  const result = await viteBuild({
    configFile: path.join(process.cwd(), "apps", "studio-web", "vite.config.ts"),
    logLevel: "silent",
    build: {
      write: false,
    },
  });
  const buildOutputs = result as Array<{ output: unknown[] }> | { output: unknown[] };
  const outputs = Array.isArray(buildOutputs)
    ? buildOutputs.flatMap((item) => item.output)
    : buildOutputs.output;
  const oversizedChunks = outputs
    .filter((item): item is { type: "chunk"; fileName: string; code: string } => (
      typeof item === "object"
      && item !== null
      && "type" in item
      && item.type === "chunk"
      && "fileName" in item
      && typeof item.fileName === "string"
      && "code" in item
      && typeof item.code === "string"
    ))
    .map((chunk) => ({
      fileName: chunk.fileName,
      size: Buffer.byteLength(chunk.code, "utf-8"),
    }))
    .filter((chunk) => chunk.size > 500 * 1024);

  assert.deepEqual(oversizedChunks, []);
}],
  ["Studio frontend formats timestamps in the system timezone", () => {
  const previousTimezone = process.env.TZ;
  try {
    process.env.TZ = "Asia/Shanghai";
    assert.equal(formatLocalDateTime("2026-05-18T07:00:00.000Z"), "2026-05-18 15:00:00");
    assert.equal(formatLocalTime("2026-05-18T07:00:00.000Z"), "15:00:00");
    assert.equal(formatLocalDate("2026-05-18T17:00:00.000Z"), "2026-05-19");
    assert.equal(formatLocalDateTime("not-a-date"), "not-a-date");
  } finally {
    if (previousTimezone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previousTimezone;
    }
  }
}],
  ["Catalog view renders grouped resource sections, diagnostics and states", () => {
  const loaded = renderReactCatalog({ status: "ready", catalog: studioCatalogFixture() });

  assert.match(loaded, /data-studio-section="react-catalog-pilot"/);
  assert.match(loaded, /settings-resource-page/);
  assert.match(loaded, /data-studio-section="resource-sections"/);
  assert.match(loaded, /data-studio-section="resource-agents-section"/);
  assert.match(loaded, /<section class="settings-resource-section" data-studio-section="resource-agents-section">/);
  assert.match(loaded, /data-studio-section="resource-workflows-section"/);
  assert.match(loaded, /data-studio-section="resource-mcp-section"/);
  assert.match(loaded, /Agents · 2/);
  assert.match(loaded, /Workflows · 2/);
  assert.doesNotMatch(loaded, /Presets · 1/);
  assert.match(loaded, /MCP · 1/);
  assert.match(loaded, /data-studio-section="agent-tool-groups"/);
  assert.doesNotMatch(loaded, /settings-resource-filter/);
  assert.match(loaded, /data-agent-tool="claude-code-cli"/);
  assert.match(loaded, /data-agent-tool="codex-cli"/);
  assert.match(loaded, /data-agent-tool="antigravity-cli"/);
  assert.match(loaded, /data-agent-tool="opencode-cli"/);
  assert.doesNotMatch(loaded, /data-agent-tool="cursor-agent"/);
  assert.match(loaded, /Claude Code CLI/);
  assert.match(loaded, /Codex CLI/);
  assert.match(loaded, /Antigravity CLI/);
  assert.match(loaded, /OpenCode CLI/);
  assert.match(loaded, /暂未创建 Agent/);
  assert.doesNotMatch(loaded, /data-agent-tool="gemini-cli"/);
  assert.match(loaded, /Codex GPT-5\.5 High[\s\S]*模型 GPT 5\.5 · 推理 工具默认 · 仅保留技能/);
  assert.match(loaded, /Claude Opus 4\.7 High[\s\S]*模型 Claude Opus 4\.7 · 推理 工具默认 · 仅保留技能/);
  assert.match(loaded, /agent source timed out/);
  assert.match(loaded, /mantine-Paper-root|mantine-Card-root/);
  assert.doesNotMatch(loaded, /catalog-row/);
  assert.doesNotMatch(loaded, /mantine-Tabs-root/);

  const loadedWithLifecycle = renderReactCatalog({
    status: "ready",
    catalog: studioCatalogFixture(),
  }, {
    state: {
      status: "ready",
      agents: studioAgentsFixture(),
    },
    onCreateAgent: async () => {},
    onAgentAction: async () => {},
    onLoadAgentModels: async (adapter) => agentModelsFixture(adapter),
  });
  assert.match(loadedWithLifecycle, /data-studio-section="react-agent-lifecycle"/);
  assert.match(loadedWithLifecycle, /data-studio-section="agent-create-open"/);
  assert.match(loadedWithLifecycle, /创建 Agent/);
  assert.doesNotMatch(loadedWithLifecycle, /placeholder="agent-id"/);
  assert.match(loadedWithLifecycle, /Codex GPT-5\.5[\s\S]*模型 GPT 5\.5 · 推理 工具默认 · 仅保留技能/);
  assert.match(loadedWithLifecycle, /data-agent-action="edit"/);
  assert.match(loadedWithLifecycle, /class="settings-resource-row-main is-static"/);
  assert.doesNotMatch(loadedWithLifecycle, /<button[^>]*settings-resource-row-main/);
  assert.doesNotMatch(loadedWithLifecycle, /data-agent-action="(?:enable|disable)"/);
  assert.doesNotMatch(loadedWithLifecycle, />停用<|>已启用</);
  assert.doesNotMatch(loadedWithLifecycle, /计划, 执行, 审查|plan, execute, review/);
  assert.ok(loadedWithLifecycle.indexOf("创建 Agent") < loadedWithLifecycle.indexOf("Codex GPT-5.5"));

  const loadedWorkflowLifecycle = renderReactCatalog({
    status: "ready",
    catalog: studioCatalogFixture(),
  });
  assert.match(loadedWorkflowLifecycle, /data-studio-section="react-workflow-lifecycle"/);
  assert.match(loadedWorkflowLifecycle, /data-studio-section="workflow-create-open"/);
  assert.match(loadedWorkflowLifecycle, /创建 Workflow/);
  assert.match(loadedWorkflowLifecycle, /data-workflow-source="builtin"/);
  assert.match(loadedWorkflowLifecycle, /data-workflow-source="custom"/);
  const builtinWorkflowSection = loadedWorkflowLifecycle.slice(
    loadedWorkflowLifecycle.indexOf('data-workflow-source="builtin"'),
    loadedWorkflowLifecycle.indexOf('data-workflow-source="custom"'),
  );
  const customWorkflowSection = loadedWorkflowLifecycle.slice(
    loadedWorkflowLifecycle.indexOf('data-workflow-source="custom"'),
  );
  assert.doesNotMatch(builtinWorkflowSection, /data-workflow-action="(?:edit|delete)"/);
  assert.match(customWorkflowSection, /data-workflow-action="edit"/);
  assert.match(loadedWorkflowLifecycle, /Bug Fix/);
  assert.match(loadedWorkflowLifecycle, /Custom Flow/);
  assert.match(loadedWorkflowLifecycle, /计划 -&gt; 执行 -&gt; 审查/);
  assert.doesNotMatch(loadedWorkflowLifecycle, /plan -&gt; execute -&gt; review/);
  assert.ok(loadedWorkflowLifecycle.indexOf("创建 Workflow") < loadedWorkflowLifecycle.indexOf("Bug Fix"));
  const workflowCreateFields = renderTomlRegistrationFields("workflow-create", "创建 Workflow");
  assert.doesNotMatch(workflowCreateFields, /保存到/);
  assert.match(workflowCreateFields, /导入来源/);
  assert.match(workflowCreateFields, /data-studio-section="workflow-create-source-mode"/);
  assert.match(workflowCreateFields, />选择 TOML</);
  assert.match(workflowCreateFields, />手动填写</);
  assert.ok(workflowCreateFields.indexOf(">手动填写<") < workflowCreateFields.indexOf(">选择 TOML<"));
  assert.match(workflowCreateFields, /data-studio-section="workflow-create-manual-placeholder"/);
  assert.doesNotMatch(workflowCreateFields, /选择要导入的 TOML 文件/);
  assert.doesNotMatch(workflowCreateFields, /保存文件夹|配置目录固定|scope 自动决定/);
  assert.doesNotMatch(workflowCreateFields, />项目目录</);
  assert.doesNotMatch(workflowCreateFields, /保存路径由项目或用户 scope 自动决定/);
  assert.doesNotMatch(workflowCreateFields, /placeholder="\.\/workflows\/custom-flow\.toml"/);
  const workflowManualFields = renderWorkflowManualFields();
  assert.match(workflowManualFields, />名称</);
  assert.match(workflowManualFields, />说明</);
  assert.doesNotMatch(workflowManualFields, />Workflow 名称</);
  assert.doesNotMatch(workflowManualFields, />Workflow 说明</);
  assert.match(workflowManualFields, /data-studio-section="workflow-stage-select"/);
  assert.match(workflowManualFields, /选择阶段/);
  assert.match(workflowManualFields, /计划/);
  assert.match(workflowManualFields, /审查/);
  assert.match(workflowManualFields, /决策/);
  const catalogSource = readCatalogSources();
  const agentLifecyclePanelSource = readFileSync(path.resolve("apps/studio-web/src/features/agents/AgentLifecyclePanel.tsx"), "utf-8");
  assert.match(agentLifecyclePanelSource, /data-studio-section="agent-delete-confirmation-modal"/);
  assert.match(agentLifecyclePanelSource, /setDeleteConfirmationAgent\(agent\)/);
  assert.match(agentLifecyclePanelSource, /useState\("none"\)/, "new Agents default to the tool reasoning default");
  assert.match(agentLifecyclePanelSource, /useState<"full" \| "skills" \| "lean">\("skills"\)/, "new Agents default to skills-only context");
  assert.match(agentLifecyclePanelSource, /value === "none" \? "工具默认" : value/, "the Agent reasoning selector uses the same 工具默认 label as conversation members");
  assert.doesNotMatch(agentLifecyclePanelSource, /onClick=\{\(\) => void agentAction\("delete", agent\.id\)\}/);
  assert.doesNotMatch(catalogSource, /StudioWorkflowScope/);
  assert.match(catalogSource, /useState<TomlSourceMode>\("manual"\)/);
  assert.match(catalogSource, /data-studio-section="toml-registration-layout"/);
  assert.match(catalogSource, /<MultiSelect[\s\S]*data-studio-section="workflow-stage-select"/);
  assert.match(catalogSource, /WORKFLOW_STAGE_OPTIONS[\s\S]*workflowStageLabel\(stage\)/);
  assert.match(catalogSource, /workflowStageListLabel\(workflow\.stages\)/);
  assert.doesNotMatch(agentLifecyclePanelSource, /workflowStageLabel\(value\)|agent-edit-capabilities-select/);
  assert.doesNotMatch(catalogSource, /scopeFixedPathHint|scopeAutoPathHint|importSourceHint/);

  const loadedCatalog = renderReactCatalog({ status: "ready", catalog: studioCatalogFixture() });
  assert.doesNotMatch(loadedCatalog, /创建 Preset/);
  assert.doesNotMatch(loadedCatalog, /data-preset-action/);
  assert.match(loadedCatalog, /Workflow/);

  assert.match(renderReactCatalog({ status: "loading" }), /正在加载资源/);
  assert.match(renderReactCatalog({ status: "error", message: "Authentication required" }), /无法加载资源/);
  assert.match(
    renderReactCatalog({
      status: "ready",
      catalog: { agents: [], workflows: [], mcpServers: [], diagnostics: [] },
    }),
    /暂无 Agents。/,
  );
}],
  ["Studio status labels localize known domain values and hide unknown enums", () => {
  assert.equal(callStatusLabel("success"), "成功");
  assert.equal(callResultStatusLabel("superseded"), "已被替换");
  assert.equal(runStatusLabel("awaiting_current"), "等待决策");
  assert.equal(reviewerSessionModeLabel("interactive_continuous"), "连续会话");
  assert.equal(releaseVerdictLabel("not_ready"), "暂不可发布");
  assert.equal(skillTargetStatusLabel("content_mismatch"), "内容不一致");
  assert.equal(callErrorKindLabel("provider_auth"), "Provider 登录失败");
  assert.equal(viewStateLabel("error"), "错误");
  assert.equal(runStatusLabel("future_state"), "未知状态");
}],
  ["Settings, integrations, agent lifecycle and manual use Mantine controls", () => {
  const settings = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "ready", report: updateFixture() },
  }, {
    state: {
      status: "update_available",
      currentVersion: "0.1.10",
      version: "0.1.11",
      notes: "Updater enabled",
    },
    onCheck: async () => {},
    onInstall: async () => {},
  });
  assert.match(settings, /data-studio-section="settings-version-update"/);
  assert.match(settings, /data-studio-section="settings-command-line-tool"/);
  assert.match(settings, /data-studio-section="settings-desktop-app"/);
  assert.match(settings, /AgentMesh CLI/);
  assert.match(settings, /桌面应用/);
  assert.equal((settings.match(/data-studio-action="refresh-desktop-update"/g) ?? []).length, 1);
  assert.equal((settings.match(/data-studio-action="refresh-cli-status"/g) ?? []).length, 1);
  assert.doesNotMatch(settings, /data-studio-action="refresh-version-update"/);
  assert.equal((settings.match(/aria-live="polite"/g) ?? []).length, 0);
  assert.doesNotMatch(settings, /运行时版本|当前入口|最低写入版本|最后更新时间/);
  assert.doesNotMatch(settings, /studio-compatibility-card|data-studio-section="settings-update"|data-studio-section="desktop-app-updater"/);
  assert.doesNotMatch(settings, /兼容性文件|\.agentmesh\/compatibility\.json/);
  assert.doesNotMatch(settings, /元数据状态/);
  assert.doesNotMatch(settings, /Packet Schema 版本/);
  assert.doesNotMatch(settings, /最低读取版本/);
  assert.doesNotMatch(settings, /最后写入方|Codex（codex） · 运行时 0\.1\.8/);
  assert.match(settings, /当前版本/);
  assert.match(settings, /最新版本/);
  assert.match(settings, /title="\/usr\/local\/bin\/agentmesh"/);
  assert.match(settings, /\/usr\/local\/bin\/agentmesh/);
  assert.match(settings, /mantine-Button-label">安装 App 版本</);
  assert.doesNotMatch(settings, /更新命令行工具|重新安装命令行工具/);
  assert.doesNotMatch(settings, /npm install -g|agentmesh-0\.1\.9\.tgz|AgentMesh_0\.1\.9_aarch64\.dmg|桌面端下载/);
  assert.match(settings, /安装并重启/);
  assert.match(settings, /0\.1\.10/);
  assert.match(settings, /0\.1\.11/);
  assert.doesNotMatch(settings, /Runtime 0\.1\.8|entrypoint|Last writer|Metadata ·/);
  const updateError = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "error", message: "update check failed: 403 rate limit exceeded" },
  });
  assert.match(updateError, /重新检查/);
  assert.match(updateError, /GitHub 更新检查请求受限/);
  assert.doesNotMatch(updateError, /检查失败|update check failed: 403/);
  const networkUpdateError = renderSettingsAboutPanel({
    status: "ready",
    compatibility: compatibilityFixture(),
    update: { status: "error", message: "error sending request for url (https://github.com/o/r/latest.json)" },
  });
  assert.match(networkUpdateError, /暂时连不上 GitHub/);
  assert.doesNotMatch(networkUpdateError, /error sending request|https:\/\/github\.com/);
  const legacySettings = renderSettingsAboutPanel({
    status: "ready",
    compatibility: legacyCompatibilityFixture(),
    update: { status: "loading" },
  });
  assert.doesNotMatch(legacySettings, /兼容性元数据|工作区兼容性|诊断说明/);
  assert.doesNotMatch(legacySettings, /当前按旧工作区可读写处理/);
  assert.doesNotMatch(legacySettings, /元数据状态|Packet Schema 版本|最低读取版本/);
  assert.doesNotMatch(legacySettings, /运行时版本|当前入口|最低写入版本|最后更新时间/);
  assert.doesNotMatch(legacySettings, /最后写入方/);
  assert.doesNotMatch(legacySettings, /compatibility metadata is missing|legacy workspace|packet schema unknown|未知|未记录/);

  const readOnlySettings = renderSettingsAboutPanel({
    status: "ready",
    compatibility: {
      ...compatibilityFixture(),
      decision: "read_only",
      reasons: ["min_write_runtime_version 0.2.0 is newer than current runtime 0.1.8"],
    },
    update: { status: "ready", report: updateFixture() },
  });
  assert.match(readOnlySettings, /升级 AgentMesh|写入前需要升级/);
  assert.match(readOnlySettings, /工作区兼容性/);
  assert.match(readOnlySettings, /最低写入版本 0\.2\.0 高于当前运行时 0\.1\.8/);
  assert.doesNotMatch(readOnlySettings, /运行时版本|当前入口/);

  const integrations = renderAgentIntegrationsPanel({ status: "ready", report: integrationsFixture() });
  assert.match(integrations, /data-studio-section="agent-integrations-tools"/);
  assert.doesNotMatch(integrations, /Agent 工具/);
  assert.doesNotMatch(integrations, /CLI 可用后才需要安装 Agent Skill/);
  assert.match(integrations, /data-studio-action="refresh-agent-integrations"/);
  assert.match(integrations, /class="[^"]*studio-refresh-button/);
  assert.match(integrations, /aria-label="检查更新"/);
  assert.match(integrations, />检查更新</);
  assert.doesNotMatch(integrations, />刷新</);
  assert.doesNotMatch(integrations, /data-studio-action="refresh-agent-skills|refresh-cli-diagnostics"/);
  assert.doesNotMatch(integrations, /agent-integrations-tabs|agent-integrations-skill-tab|agent-integrations-cli-tab/);
  assert.match(integrations, />0 \/ 4 已就绪</);
  // Only opencode has a found CLI with a missing Skill, so the bulk action installs rather than repairs.
  assert.match(integrations, /data-studio-action="install-all-agent-skills"/);
  assert.match(integrations, /mantine-Button-label">一键安装</);
  assert.match(integrations, /data-studio-section="agent-integrations-section"/);
  assert.match(integrations, />Skill 集成</);
  assert.doesNotMatch(integrations, /Skill 集成 · 4/);
  assert.doesNotMatch(integrations, /role="tab"/);
  // Every supported CLI renders as one resource row, so a missing CLI is visible without switching tabs.
  for (const tool of ["codex", "antigravity", "opencode", "claude"]) {
    assert.match(integrations, new RegExp(`data-studio-section="agent-tool-${tool}"`));
  }
  assert.match(integrations, /OpenCode/);
  assert.match(integrations, /opencode-cli · opencode/);
  assert.match(integrations, />未安装</);
  assert.match(integrations, />安装</);
  assert.match(integrations, /data-studio-action="install-agent-skill"/);
  // With no CLI found, every row still reports its own facts and never offers an install button.
  const noCli = integrationsFixture();
  noCli.provider_clis.tools = noCli.provider_clis.tools.map((tool) => ({ ...tool, found: false }));
  const fallback = renderAgentIntegrationsPanel({ status: "ready", report: noCli });
  assert.match(fallback, /data-studio-section="agent-tool-codex"/);
  assert.match(fallback, />未找到</);
  assert.match(fallback, />正常</);
  assert.doesNotMatch(fallback, /data-studio-action="install-agent-skill"/);
  assert.doesNotMatch(integrations, />ok</);
  assert.doesNotMatch(integrations, />studio-desktop</);


  const installedIntegrations = renderAgentIntegrationsPanel({
    status: "ready",
    report: {
      ...integrationsFixture(),
      skills: {
        targets: ["codex", "antigravity", "opencode", "claude"].map((target) => ({
          target: target as AgentMeshSkillTarget,
          expected_path: `~/skills/${target}/SKILL.md`,
          status: "ok" as const,
          ok: true,
          expected: true,
        })),
      },
      provider_clis: {
        tools: ["codex", "antigravity", "opencode", "claude"].map((target) => ({
          tool: target as AgentMeshSkillTarget,
          label: target.charAt(0).toUpperCase() + target.slice(1),
          adapter: `${target}-cli`,
          command: target,
          found: true,
          source: "path" as const,
          path: `/usr/local/bin/${target}`,
          version: "1.0.0",
          diagnostics: [],
        })),
      },
    },
  });
  assert.match(installedIntegrations, />4 \/ 4 正常</);
  assert.doesNotMatch(installedIntegrations, />已找到</);
  // Nothing is actionable once every Skill is ok, so the bulk action disappears.
  assert.doesNotMatch(installedIntegrations, /install-all-agent-skills|一键安装|一键修复/);
  const mismatchedIntegrations = renderAgentIntegrationsPanel({
    status: "ready",
    report: {
      ...integrationsFixture(),
      skills: {
        targets: [
          { target: "codex", expected_path: "~/.agents/skills/agentmesh/SKILL.md", status: "content_mismatch", ok: false, expected: true, hint: "Re-run `agentmesh skill install --target <host> --force` to refresh this file." },
          { target: "claude", expected_path: "~/.claude/skills/agentmesh/SKILL.md", status: "unreadable", ok: false, expected: true, hint: "Check file permissions and parent directory ownership." },
        ],
      },
      provider_clis: {
        tools: [
          { tool: "codex", label: "Codex", adapter: "codex-cli", command: "codex", found: true, source: "path" as const, path: "/usr/local/bin/codex", version: "1.0.0", diagnostics: [] },
          { tool: "claude", label: "Claude Code", adapter: "claude-code-cli", command: "claude", found: true, source: "path" as const, path: "/usr/local/bin/claude", version: "1.0.0", diagnostics: [] },
        ],
      },
    },
  });
  // The first actionable tool opens; codex carries the mismatch here.
  assert.match(mismatchedIntegrations, />内容不一致</);
  assert.doesNotMatch(mismatchedIntegrations, /Re-run `agentmesh skill install|Check file permissions/);
  assert.match(mismatchedIntegrations, />0 \/ 4 已就绪</);
  // A mismatch/unreadable mix is a repair, not a fresh install.
  assert.match(mismatchedIntegrations, /mantine-Button-label">一键修复</);
  const unreadableIntegrations = renderAgentIntegrationsPanel({
    status: "ready",
    report: {
      ...integrationsFixture(),
      skills: {
        targets: [
          { target: "codex", expected_path: "~/.agents/skills/agentmesh/SKILL.md", status: "ok", ok: true, expected: true },
          { target: "claude", expected_path: "~/.claude/skills/agentmesh/SKILL.md", status: "unreadable", ok: false, expected: true, hint: "Check file permissions and parent directory ownership." },
        ],
      },
      provider_clis: {
        tools: [
          { tool: "codex", label: "Codex", adapter: "codex-cli", command: "codex", found: true, source: "path" as const, path: "/usr/local/bin/codex", version: "1.0.0", diagnostics: [] },
          { tool: "claude", label: "Claude Code", adapter: "claude-code-cli", command: "claude", found: true, source: "path" as const, path: "/usr/local/bin/claude", version: "1.0.0", diagnostics: [] },
        ],
      },
    },
  });
  assert.match(unreadableIntegrations, />无法读取</);
  assert.match(unreadableIntegrations, /请检查文件与上级目录的权限/);
  assert.doesNotMatch(installedIntegrations, />安装<|>修复</);
  assert.doesNotMatch(installedIntegrations, />未安装</);
  assert.match(installedIntegrations, /data-studio-section="agent-tool-codex"/);

  const cliMissingIntegrations = renderAgentIntegrationsPanel({
    status: "ready",
    report: {
      ...integrationsFixture(),
      skills: {
        targets: [
          { target: "codex", expected_path: "~/.agents/skills/agentmesh/SKILL.md", status: "missing", ok: false, expected: true },
        ],
      },
      provider_clis: {
        tools: [
          { tool: "codex", label: "Codex", adapter: "codex-cli", command: "codex", found: false, source: "path" as const, version: "", diagnostics: [] },
        ],
      },
    },
  });
  assert.match(cliMissingIntegrations, />未找到</);
  assert.match(cliMissingIntegrations, />未安装</);
  assert.doesNotMatch(cliMissingIntegrations, />安装<|>修复</);
  assert.match(cliMissingIntegrations, /未检测到该 CLI/);

  const settingsResources = renderSettingsView("resources");
  assert.match(settingsResources, /data-studio-section="studio-settings-view"/);
  assert.match(settingsResources, /settings-section-tabs/);
  assert.match(settingsResources, />通用</);
  assert.match(settingsResources, />Agents</);
  assert.match(settingsResources, />资源</);
  assert.doesNotMatch(settingsResources, />高级</);
  assert.match(settingsResources, />关于</);
  assert.match(settingsResources, />Skill 集成</);
  assert.match(settingsResources, />使用手册</);
  assert.doesNotMatch(settingsResources, />环境</);
  assert.ok(settingsResources.indexOf(">通用") < settingsResources.indexOf(">Agents"));
  assert.ok(settingsResources.indexOf(">Agents") < settingsResources.indexOf(">资源"));
  assert.ok(settingsResources.indexOf(">资源") < settingsResources.indexOf(">Skill 集成"));
  assert.ok(settingsResources.indexOf(">Skill 集成") < settingsResources.indexOf(">关于"));
  assert.ok(settingsResources.indexOf(">关于") < settingsResources.indexOf(">使用手册"));
  assert.match(settingsResources, /settings-section-tabs-vertical/);
  assert.match(settingsResources, /orientation="vertical"|data-orientation="vertical"/);
  assert.match(settingsResources, /data-studio-section="settings-resource-workspace"/);
  assert.match(settingsResources, /data-studio-section="react-catalog-pilot"/);
  assert.match(settingsResources, /data-catalog-section="resources"/);
  assert.match(settingsResources, /data-studio-section="resource-workflows-section"/);
  assert.match(settingsResources, /data-studio-section="resource-mcp-section"/);
  assert.doesNotMatch(settingsResources, /data-studio-section="resource-agents-section"/);
  assert.doesNotMatch(settingsResources, /agent source timed out/);

  const settingsAgents = renderSettingsView("agents");
  assert.match(settingsAgents, /data-studio-section="settings-agents-workspace"/);
  assert.match(settingsAgents, /data-catalog-section="agents"/);
  assert.match(settingsAgents, /data-studio-section="resource-agents-section"/);
  assert.match(settingsAgents, /data-studio-section="agent-create-open"/);
  assert.match(settingsAgents, /agent source timed out/);
  assert.doesNotMatch(settingsAgents, /data-studio-section="resource-workflows-section"/);
  assert.doesNotMatch(settingsAgents, /data-studio-section="resource-mcp-section"/);
  assert.match(renderSettingsView("about", undefined, true), /settings-update-dot[^>]*aria-label="有可用更新"/);
  assert.doesNotMatch(renderSettingsView("about"), /settings-update-dot/);
  const settingsGeneral = renderSettingsView("general");
  assert.match(settingsGeneral, /data-studio-section="settings-general-workspace"/);
  assert.match(settingsGeneral, /data-studio-section="general-settings"/);
  assert.match(settingsGeneral, /折叠成员回复/);
  assert.match(settingsGeneral, /默认权限模式/);
  assert.match(settingsGeneral, /每条请求最长运行/);
  assert.match(settingsGeneral, /服务配置变化/);
  assert.doesNotMatch(settingsGeneral, /自动检测更新/);
  // Run (workflow) policy settings live in General under the Run group, not a separate Advanced tab.
  assert.match(settingsGeneral, /data-studio-section="advanced-settings"/);
  assert.match(settingsGeneral, /data-studio-section="general-session-defaults"/);
  assert.match(settingsGeneral, />会话</);
  assert.match(settingsGeneral, />Run</);
  assert.doesNotMatch(settingsGeneral, /运行（run）/);
  assert.match(settingsGeneral, /重试次数/);
  assert.match(settingsGeneral, /Agent 超时秒数/);
  assert.match(settingsGeneral, /data-studio-section="advanced-settings-tabs"/);
  assert.match(settingsGeneral, /data-studio-section="advanced-user-defaults-tab"/);
  assert.match(settingsGeneral, /data-studio-section="advanced-allow-auto-dispatch-help"/);
  assert.match(settingsGeneral, /data-studio-section="advanced-require-user-gate-help"/);
  assert.match(settingsGeneral, /自动分发阶段/);
  assert.match(settingsGeneral, /决策阶段由用户确认/);
  assert.doesNotMatch(settingsGeneral, /允许自动分发|需要用户确认/);
  assert.doesNotMatch(settingsGeneral, /用户配置|config\.toml/);
  assert.doesNotMatch(settingsGeneral, /保存运行设置|保存高级设置/);
  assert.doesNotMatch(settingsGeneral, /data-studio-section="settings-advanced-workspace"/);
  assert.doesNotMatch(settingsGeneral, /当前生效/);
  assert.ok(settingsGeneral.indexOf(">会话<") < settingsGeneral.indexOf(">Run<"));
  assert.ok(settingsGeneral.indexOf("默认权限模式") < settingsGeneral.indexOf(">Run<"));
  const advancedSettingsSource = readFileSync(path.resolve("apps/studio-web/src/features/settings/AdvancedSettingsPanel.tsx"), "utf-8");
  assert.match(advancedSettingsSource, /className="general-settings-group" data-studio-section="advanced-settings"/);
  assert.match(advancedSettingsSource, /className="general-settings-group-title" data-studio-section="advanced-settings-tabs">Run</);
  assert.doesNotMatch(advancedSettingsSource, /运行（run）|advancedUserMeta|userDefaults|settings-advanced-page/);
  assert.doesNotMatch(advancedSettingsSource, /<Tabs|setAdvancedTab|ADVANCED_TAB_META|advancedTab/);
  assert.doesNotMatch(advancedSettingsSource, /advanced-stage-defaults-tab|advanced-fallback-tab|advanced-default-agents-select/);
  assert.doesNotMatch(advancedSettingsSource, /user_config_path|t\("userConfig"\)/);
  assert.match(advancedSettingsSource, /默认 900 秒/);
  assert.doesNotMatch(advancedSettingsSource, /留空不设超时|不限制/);
  assert.match(advancedSettingsSource, /DEFAULT_RETRY_ATTEMPTS = 1/);
  assert.match(advancedSettingsSource, /DEFAULT_ADAPTER_TIMEOUT_SECONDS = 900/);
  assert.match(advancedSettingsSource, /Array\.from\(\{ length: 11 \}/);
  assert.match(advancedSettingsSource, /value: "2700", label: "2700 秒"/);
  assert.match(advancedSettingsSource, /import \{ MemberSelect \} from "\.\.\/workspaces\/MemberSelect\.js"/);
  assert.match(advancedSettingsSource, /data-studio-section="advanced-retry-attempts"/);
  assert.match(advancedSettingsSource, /data-studio-section="advanced-adapter-timeout"/);
  assert.match(advancedSettingsSource, /data-studio-section="advanced-max-fanout-concurrency"/);
  assert.match(advancedSettingsSource, /DEFAULT_FANOUT_CONCURRENCY = 3/);
  assert.match(advancedSettingsSource, /Array\.from\(\{ length: 10 \}/);
  assert.match(advancedSettingsSource, /范围 1–10，默认 3/);
  assert.match(advancedSettingsSource, /execution_policy: \{ max_fanout_concurrency: value \}/);
  assert.match(advancedSettingsSource, /className="general-setting-select"/);
  assert.match(advancedSettingsSource, /<MemberSelect[\s\S]*aria-label=\{t\("retryAttempts"\)\}[\s\S]*data=\{optionsWithCurrent\(RETRY_ATTEMPTS_OPTIONS/);
  assert.match(advancedSettingsSource, /<MemberSelect[\s\S]*aria-label=\{t\("adapterTimeout"\)\}[\s\S]*data=\{optionsWithCurrent\(ADAPTER_TIMEOUT_OPTIONS/);
  assert.doesNotMatch(advancedSettingsSource, /TextInput|sanitizeIntegerText|optionalInteger|pattern="\[0-9\]\*"/);
  assert.match(advancedSettingsSource, /"advanced-allow-auto-dispatch-help"/);
  assert.match(advancedSettingsSource, /"advanced-require-user-gate-help"/);
  assert.match(advancedSettingsSource, /<AdvancedSwitchRow[\s\S]*help=\{ALLOW_AUTO_DISPATCH_HELP\}[\s\S]*section="advanced-allow-auto-dispatch-help"[\s\S]*checked=\{formSettings\.execution_policy\.allow_auto_dispatch \?\? true\}[\s\S]*onChange=\{\(checked\) => void persist\(\{ execution_policy: \{ allow_auto_dispatch: checked \} \}\)\}/);
  assert.match(advancedSettingsSource, /<AdvancedSwitchRow[\s\S]*help=\{REQUIRE_USER_GATE_HELP\}[\s\S]*section="advanced-require-user-gate-help"[\s\S]*checked=\{formSettings\.execution_policy\.require_user_gate \?\? false\}[\s\S]*onChange=\{\(checked\) => void persist\(\{ execution_policy: \{ require_user_gate: checked \} \}\)\}/);
  assert.match(advancedSettingsSource, /onChange=\{commitRetryAttempts\}/);
  assert.match(advancedSettingsSource, /onChange=\{commitAdapterTimeout\}/);
  assert.match(advancedSettingsSource, /execution_policy: \{ max_retry_attempts: value \}/);
  assert.match(advancedSettingsSource, /run_defaults: \{ adapter_timeout_secs: value \}/);
  assert.doesNotMatch(advancedSettingsSource, /run_defaults\.retry_attempts|\bretry_attempts\b/);
  assert.doesNotMatch(advancedSettingsSource, /async function save\(|saveAdvancedSettings|setAllowAutoDispatch|setRequireUserGate/);
  assert.match(advancedSettingsSource, /function AdvancedSwitchRow/);
  assert.match(advancedSettingsSource, /<Switch[\s\S]*aria-label=\{label\}[\s\S]*checked=\{checked\}[\s\S]*onChange=\{\(event\) => onChange\(event\.currentTarget\.checked\)\}/);
  assert.match(advancedSettingsSource, /<HelpHint title=\{label\} label=\{help\} width=\{280\} section=\{section\}\/>/);
  assert.doesNotMatch(advancedSettingsSource, /HelpTooltip|ActionIcon|variant="outline"|fontSize: 12/);
  assert.match(advancedSettingsSource, /className="general-setting-label"/);
  const agentLifecycleSource = readFileSync(path.resolve("apps/studio-web/src/features/agents/AgentLifecyclePanel.tsx"), "utf-8");
  const agentServerSource = readFileSync(path.resolve("packages/app-server/src/agent-lifecycle.ts"), "utf-8");
  const catalogViewSource = readCatalogSources();
  const themeSource = readFileSync(path.resolve("apps/studio-web/src/app/StudioThemeProvider.tsx"), "utf-8");
  const copySource = readFileSync(path.resolve("apps/studio-web/src/app/copy.ts"), "utf-8");
  assert.match(themeSource, /Select\.extend\(\{[\s\S]*defaultProps:\s*\{[\s\S]*searchable:\s*true/s);
  assert.match(themeSource, /MultiSelect\.extend\(\{[\s\S]*defaultProps:\s*\{[\s\S]*searchable:\s*true/s);
  assert.match(themeSource, /MultiSelect\.extend\(\{[\s\S]*defaultProps:\s*\{[\s\S]*hidePickedOptions:\s*false/s);
  assert.match(themeSource, /MultiSelect\.extend\(\{[\s\S]*defaultProps:\s*\{[\s\S]*withCheckIcon:\s*true/s);
  assert.doesNotMatch(`${advancedSettingsSource}\n${agentLifecycleSource}`, /hidePickedOptions/);
  assert.match(agentLifecycleSource, /showStudioSuccess/);
  assert.match(agentLifecycleSource, /showStudioError/);
  assert.match(agentLifecycleSource, /setCreateError/);
  assert.match(agentLifecycleSource, /setSubmitError/);
  assert.doesNotMatch(agentLifecycleSource, /formatAgentLifecycleOperation|state\.lastOperation/);
  assert.match(catalogViewSource, /studioMutationSucceeded/);
  assert.match(catalogViewSource, /studioMutationError/);
  assert.doesNotMatch(catalogViewSource, /formatWorkflowLifecycleOperation|formatPresetLifecycleOperation/);
  const workflowCreateModalSource = catalogViewSource.match(/data-studio-section="workflow-create-modal"[\s\S]*?<\/Modal>/)?.[0] ?? "";
  assert.match(workflowCreateModalSource, /errorMessage \? <Alert/);
  assert.match(agentLifecycleSource, /onLoadAgentModels/);
  assert.match(agentLifecycleSource, /loadAgentModelOptionCache/);
  assert.match(agentLifecycleSource, /<AgentEditForm[\s\S]*opened=\{opened\}/);
  assert.match(agentLifecycleSource, /if \(!opened \|\| !agent \|\| !isAgentToolId\(adapter\)/);
  assert.match(agentLifecycleSource, /\}, \[opened, agent\?\.id, adapter\]\);/);
  assert.doesNotMatch(agentLifecycleSource, /\}, \[agent\?\.id, adapter, modelEntry\.status\]\);/);
  assert.doesNotMatch(agentLifecycleSource, /\}, \[createModalOpen, toolId, createModelEntry\.status\]\);/);
  assert.match(agentLifecycleSource, /\[toolId\]/);
  assert.match(agentLifecycleSource, /\[adapter\]/);
  assert.doesNotMatch(agentLifecycleSource, /void onLoadAgentModels/);
  assert.doesNotMatch(agentLifecycleSource, /loadAgentModelOptionCache\([\s\S]*AGENT_TOOLS\.map\(\(tool\) => tool\.id\)/);
  assert.match(agentLifecycleSource, /agentModelSelectData\(toolId, createModelEntry\.options, model, createModelEntry\.modelLabels\)/);
  assert.match(agentLifecycleSource, /agentModelSelectData\(adapter, modelEntry\.options, model, modelEntry\.modelLabels\)/);
  assert.match(agentLifecycleSource, /values\.map\(\(value\) => \(\{ value, label: modelLabels\?\.\[value\] \|\| value \}\)\)/);
  assert.match(agentLifecycleSource, /payload\.modelLabels \? \{ modelLabels: payload\.modelLabels \}/);
  assert.match(agentLifecycleSource, /currentModel\.trim\(\)\.length > 0/);
  assert.match(agentLifecycleSource, /entry\.status !== "ready" && data\.length === 0/);
  assert.doesNotMatch(agentLifecycleSource, /agentModelSelectData\(createModelEntry\.options, model\)/);
  assert.doesNotMatch(agentLifecycleSource, /staticModelsForAdapter|defaultModelForTool|models:\s*\[/);
  assert.doesNotMatch(agentLifecycleSource, /suggestAgentName/);
  assert.doesNotMatch(agentLifecycleSource, /agent-create-id-field/);
  assert.doesNotMatch(agentLifecycleSource, /agentIdTouched|changeAgentId|submittedAgentId/);
  assert.match(agentLifecycleSource, /const createModelDisabled = isModelSelectDisabled\(createModelEntry, createModelData\);/);
  assert.match(agentLifecycleSource, /const canCreate = !createModelDisabled && model\.trim\(\)\.length > 0;/);
  assert.doesNotMatch(agentLifecycleSource, /disabled=\{createToolDisabled\}/);
  assert.match(agentLifecycleSource, /disabled=\{createModelDisabled\}/);
  assert.match(agentLifecycleSource, /disabled=\{modelDisabled\}/);
  assert.doesNotMatch(agentLifecycleSource, /disabled=\{toolDisabled\}/);
  assert.doesNotMatch(agentLifecycleSource, /function isToolOptionDisabled/);
  assert.doesNotMatch(agentLifecycleSource, /function areAllToolOptionsDisabled/);
  assert.doesNotMatch(agentLifecycleSource, /ANTIGRAVITY_CURRENT_MODEL/);
  assert.doesNotMatch(agentLifecycleSource, /payload\.adapter_id === "antigravity-cli"[\s\S]*\["current"\]/);
  assert.doesNotMatch(agentLifecycleSource, /agent-create-model-help|agent-create-name-help|agent-edit-model-help|agent-edit-name-help/);
  assert.match(agentLifecycleSource, /reasoning_effort: selectedTool\.supportsReasoning\s*\? effectiveReasoning\s*: "none"/);
  assert.match(agentLifecycleSource, /label: "Claude Code CLI"/);
  assert.doesNotMatch(agentLifecycleSource, /label: "Claude Code",/);
  const agentApiSource = readFileSync(path.resolve("apps/studio-web/src/api/agents.ts"), "utf-8");
  const createAgentRequestSource = agentApiSource.match(/export interface StudioAgentCreateRequest \{[\s\S]*?\n\}/)?.[0] ?? "";
  const updateAgentRequestSource = agentApiSource.match(/export interface StudioAgentUpdateRequest \{[\s\S]*?\n\}/)?.[0] ?? "";
  const serverCreateRequestSource = agentServerSource.match(/export interface StudioAgentCreateRequest \{[\s\S]*?\n\}/)?.[0] ?? "";
  const serverUpdateRequestSource = agentServerSource.match(/export interface StudioAgentUpdateRequest \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(agentApiSource, /loadStudioAgentModels/);
  assert.match(agentApiSource, /\/api\/v1\/agents\/models\?adapter=/);
  assert.doesNotMatch(createAgentRequestSource, /agent_id/);
  assert.doesNotMatch(updateAgentRequestSource, /agent_id/);
  assert.doesNotMatch(serverCreateRequestSource, /agent_id/);
  assert.doesNotMatch(serverUpdateRequestSource, /agent_id/);
  assert.doesNotMatch(agentServerSource, /generateStudioAgentId/);
  assert.match(catalogViewSource, /data-studio-section=\{`\$\{section\}-source-mode`\}/);
  assert.match(catalogViewSource, /manualWorkflowFields/);
  assert.match(advancedSettingsSource, /const formSettings = settings\.user;/);
  assert.match(advancedSettingsSource, /data-studio-section="advanced-effective-override"/);
  assert.match(advancedSettingsSource, /显式覆盖配置使实际生效值不同/);
  assert.doesNotMatch(`${advancedSettingsSource}\n${catalogViewSource}`, /agent\.label\} · \$\{agent\.id\}/);
  assert.doesNotMatch(advancedSettingsSource, /setDefaultAgents\(settings\.user|setFallbackAgents\(settings\.user|SettingSummary/);
  assert.doesNotMatch(copySource, /当前生效/);

  const settingsAbout = renderSettingsView("about");
  assert.match(settingsAbout, /data-studio-section="settings-about-workspace"/);
  assert.match(settingsAbout, /data-studio-section="settings-about"/);
  assert.match(settingsAbout, /data-studio-section="recent-updates-open"/);
  assert.match(settingsAbout, />更新日志</);
  assert.match(settingsAbout, /版本与更新/);
  assert.match(settingsAbout, /data-studio-section="settings-version-update"/);
  assert.doesNotMatch(settingsAbout, /data-studio-section="settings-about-tabs"|data-studio-section="agent-integrations"/);
  assert.doesNotMatch(settingsAbout, /CLI 检测/);
  assert.doesNotMatch(settingsAbout, />studio-desktop</);
  assert.match(settingsAbout, /AgentMesh CLI/);
  assert.match(settingsAbout, /桌面应用/);
  assert.doesNotMatch(settingsAbout, /运行时版本/);

  const settingsSkills = renderSettingsView("skills");
  assert.match(settingsSkills, /data-studio-section="settings-skills-workspace"/);
  assert.match(settingsSkills, /data-studio-section="agent-integrations"/);
  assert.match(settingsSkills, /data-studio-section="agent-integrations-tools"/);
  assert.doesNotMatch(settingsSkills, /CLI 可用后才需要安装 Agent Skill/);
  assert.match(settingsSkills, /data-studio-action="refresh-agent-integrations"/);
  assert.doesNotMatch(settingsSkills, /data-studio-section="settings-version-update"/);

  const settingsManual = renderSettingsView("manual");
  assert.match(settingsManual, /data-studio-section="settings-manual-workspace"/);
  assert.match(settingsManual, /data-studio-section="react-manual"/);
  assert.match(settingsManual, /manual-section-tabs/);
  assert.match(settingsManual, /aria-label="手册章节"/);
  assert.match(settingsManual, />入门</);
  assert.match(settingsManual, />退出、删除与恢复</);
  assert.doesNotMatch(settingsManual, /workspace-settings-heading/);

  const lifecycle = renderAgentLifecyclePanel({
    status: "ready",
    agents: studioAgentsFixture(),
  });
  assert.match(lifecycle, /创建 Agent/);
  assert.match(lifecycle, /data-studio-section="agent-create-open"/);
  assert.doesNotMatch(lifecycle, /placeholder="agent-id"/);
  assert.match(lifecycle, /<p[^>]*>Codex GPT-5\.5<\/p>[\s\S]*?<p[^>]*>codex · gpt-5\.5/);
  assert.doesNotMatch(lifecycle, /<p[^>]*>codex-gpt-5-5<\/p>[\s\S]*?<p[^>]*>Codex GPT-5\.5 · codex/);
  assert.match(lifecycle, /data-agent-action="edit"/);
  assert.doesNotMatch(lifecycle, /agentmesh agents add/);
  const loadingLifecycle = renderAgentLifecyclePanel({ status: "loading" });
  assert.match(loadingLifecycle, />加载中</);
  assert.doesNotMatch(loadingLifecycle, />loading</);
  const editModal = renderAgentEditModal();
  assert.match(editModal, /data-studio-section="agent-edit-tool-select"/);
  assert.match(editModal, /data-studio-section="agent-edit-id-field"/);
  assert.match(editModal, /data-studio-section="agent-edit-id-line"/);
  assert.match(editModal, /data-studio-section="agent-edit-id-field"[\s\S]*?>ID<\/span>[\s\S]*?>claude-claude-opus-4-7<\/span>/);
  assert.doesNotMatch(editModal, /<input[^>]*data-studio-section="agent-edit-id-field"/);
  assert.match(editModal, /data-studio-section="agent-edit-name-field"/);
  assert.doesNotMatch(editModal, /agent-edit-name-help|agent-edit-model-help/);
  assert.match(editModal, />名称</);
  assert.doesNotMatch(editModal, /<input[^>]*data-studio-section="agent-edit-tool-select"[^>]*(?:readOnly|readonly)/);
  assert.match(editModal, /data-studio-section="agent-edit-model-select"/);
  assert.doesNotMatch(editModal, /<input[^>]*data-studio-section="agent-edit-model-select"[^>]*disabled=""/);
  assert.match(editModal, /data-studio-section="agent-edit-reasoning-select"/);
  assert.match(editModal, /data-studio-section="agent-edit-context-level"/);
  const editSource = agentLifecycleSource.slice(agentLifecycleSource.indexOf("export function AgentEditForm"));
  assert.match(editSource, /<AgentFormSection title="基本信息">[\s\S]*agent-edit-name-field[\s\S]*<\/AgentFormSection>/);
  assert.match(editSource, /<AgentFormSection title="工具与模型">[\s\S]*agent-edit-tool-select[\s\S]*agent-edit-model-select[\s\S]*<\/AgentFormSection>/);
  assert.match(editSource, /<AgentFormSection title="运行配置">[\s\S]*agent-edit-reasoning-select[\s\S]*<ContextLevelSelect section="agent-edit-context-level"[\s\S]*<\/AgentFormSection>/);
  assert.equal((editSource.match(/<div className="agent-form-field-row">/g) ?? []).length, 3);
            assert.match(editSource, /data-studio-section="agent-edit-timeout-select"/);
  assert.doesNotMatch(editSource, /agent-create-field-grid/);
  const createSource = agentLifecycleSource.slice(agentLifecycleSource.indexOf('data-studio-section="agent-create-modal"'), agentLifecycleSource.indexOf("<AgentEditModal"));
  assert.match(createSource, /<AgentFormSection title="基本信息">[\s\S]*<TextInput[\s\S]*data-studio-section="agent-create-name-field"[\s\S]*<\/AgentFormSection>/, "create keeps the name field first");
  assert.match(createSource, /<AgentFormSection title="工具与模型">[\s\S]*agent-create-tool-select[\s\S]*agent-create-model-select[\s\S]*<\/AgentFormSection>/);
  assert.match(createSource, /<AgentFormSection title="运行配置">[\s\S]*agent-create-reasoning-select[\s\S]*<ContextLevelSelect section="agent-create-context-level"[\s\S]*<\/AgentFormSection>/);
  assert.equal((createSource.match(/<div className="agent-form-field-row">/g) ?? []).length, 3);
            assert.match(createSource, /data-studio-section="agent-create-timeout-select"/);
  assert.doesNotMatch(createSource, /agent-create-field-grid/);
  assert.match(editModal, /agent-context-level-label[^>]*>上下文加载[\s\S]*?help-hint/);
  assert.match(agentLifecycleSource, /function changeTool[\s\S]*?setContextLevel\(current => contextLevelForAdapter\(current, nextToolId, "direct"\)\)/, "changing the create adapter keeps the context level valid");
  assert.equal((agentLifecycleSource.match(/<ContextLevelSelect/g) ?? []).length, 2, "create and edit share the three-level context selector");
  assert.doesNotMatch(agentLifecycleSource, /LeanContext|lean_context/);
  assert.doesNotMatch(editModal, /agent-edit-capabilities-select|>能力</);
  assert.match(editModal, /claude-code-cli/);
  const editModalWithoutModels = renderAgentEditModalWithoutModels();
  assert.doesNotMatch(editModalWithoutModels, /<input[^>]*data-studio-section="agent-edit-tool-select"[^>]*disabled=""/);
  assert.match(editModalWithoutModels, /data-studio-section="agent-edit-model-select"/);
  assert.match(editModalWithoutModels, /未发现可选模型/);
  assert.match(editModalWithoutModels, /disabled=""/);
  assert.match(editModalWithoutModels, /<input[^>]*data-studio-section="agent-edit-reasoning-select"[^>]*disabled=""/);
  assert.match(editModalWithoutModels, />推理等级</);
  assert.equal(
    suggestAgentLabel("antigravity-cli", "gemini-3.5-flash"),
    "Antigravity Gemini 3.5 Flash",
  );
  assert.equal(
    suggestAgentLabel("codex-cli", "gpt-6-astra", "high"),
    "Codex GPT 6 Astra High",
  );
  assert.equal(
    suggestAgentLabel("codex-cli", "gpt-6-astra", "none"),
    "Codex GPT 6 Astra",
  );
  assert.equal(
    suggestAgentLabel("claude-code-cli", "claude-opus-4-1", "high"),
    "Claude Claude Opus 4.1 High",
  );
  assert.equal(modelOptionLabel("zz-claude-opus-5-5[1M]"), "Claude Opus 5.5");
  assert.equal(
    buildWorkflowTomlFromManualFields({
      name: "Manual Flow",
      stages: "plan, review, decide",
      description: "Manual workflow from fields.",
      whenToUse: "需要字段创建 Workflow",
      packetArtifacts: "",
      qualityGates: "决策记录风险",
      requirements: "", supportedRequirements: "", enforcedRequirements: "", releaseGate: false, reviewSessionMode: "auto", copyOf: "", assignments: "",
    }),
    [
      "schema_version = 1",
      "workflow_recipe_version = 1",
      "compatible_packet_schema_versions = [2]",
      'name = "Manual Flow"',
      'stages = ["plan", "review", "decide"]',
      'description = "Manual workflow from fields."',
      'when_to_use = ["需要字段创建 Workflow"]',
      'packet_artifacts = ["request.md", "plan.md", "findings.md", "decision.md"]',
      'quality_gates = ["决策记录风险"]',
      "requirements = []",
      "supported_requirements = []",
      "enforced_requirements = []",
      "release_gate = false",
      'review_session_mode = "auto"',
      "failure_policy = { stage_types = {}, nodes = {} }",
      "fallback = { stage_types = {}, nodes = {} }",
      "",
    ].join("\n"),
  );
  const manual = renderStudioElement(React.createElement(ManualView));
  assert.match(manual, /使用手册/);
  assert.match(manual, /统一消息流/);
  assert.match(manual, />入门</);
  assert.match(manual, />会话与消息</);
  assert.match(manual, />团队协作</);
  assert.match(manual, />运行记录</);
  assert.match(manual, />退出、删除与恢复</);
  assert.doesNotMatch(manual, />对象</);
  assert.doesNotMatch(manual, />架构</);
  assert.doesNotMatch(manual, />协作</);
  assert.doesNotMatch(manual, /个章节/);
  assert.match(manual, /manual-section-tabs/);
  const manualTabsIndex = manual.indexOf('aria-label="手册章节"');
  const manualPanelIndex = manual.indexOf('data-studio-section="react-manual"');
  assert.ok(manualTabsIndex >= 0);
  assert.ok(manualPanelIndex >= 0);
  assert.ok(manualTabsIndex < manualPanelIndex);
  assert.doesNotMatch(manual, />组件</);
  assert.doesNotMatch(manual, />Packet</);
  assert.doesNotMatch(manual, />使用教程</);

  assert.deepEqual(MANUAL_SECTIONS.map(section => section.label), ["入门", "会话与消息", "团队协作", "运行记录", "退出、删除与恢复"]);
  const overview = MANUAL_SECTIONS.find(section => section.id === "overview");
  assert.ok(overview);
  assert.deepEqual(overview.items.map(item => item.title), ["认识界面与核心概念", "安装与升级", "首次启动"]);
  const overviewCopy = overview.items.flatMap(item => [item.body, ...item.details]).join("\n");
  assert.match(overviewCopy, /统一消息流/);
  assert.match(overviewCopy, /共享服务/);
  assert.match(overviewCopy, /运行记录/);
  assert.match(overviewCopy, /自动收起/);
  assert.match(overviewCopy, /30 秒/);
  const quickstart = MANUAL_SECTIONS.find(section => section.id === "quickstart");
  assert.ok(quickstart);
  assert.deepEqual(quickstart.items.map(item => item.title), ["创建会话", "发送消息与定向成员", "修改最后一条消息", "发送文件", "文件面板与 Git"]);
  const quickstartCopy = quickstart.items.flatMap(item => [item.body, ...item.details]).join("\n");
  assert.match(quickstartCopy, /1–5 位成员/);
  assert.match(quickstartCopy, /worktree[\s\S]*显式确认/);
  const team = MANUAL_SECTIONS.find(section => section.id === "team");
  assert.ok(team);
  assert.deepEqual(team.items.map(item => item.title), ["创建团队会话", "添加成员", "谁来接收和协调", "成员设置与主 Agent", "管理请求"]);
  const teamCopy = team.items.flatMap(item => [item.body, ...item.details]).join("\n");
  assert.match(teamCopy, /2–5 位成员/);
  assert.match(teamCopy, /主 Agent/);
  assert.match(teamCopy, /添加成员/);
  assert.doesNotMatch(teamCopy, /移除成员/, "the manual only documents the currently available member actions");
  assert.match(teamCopy, /8 次调用/);
  assert.match(teamCopy, /仍由主 Agent 协调并分派/);
  const records = MANUAL_SECTIONS.find(section => section.id === "records");
  assert.ok(records);
  assert.deepEqual(records.items.map(item => item.title), ["打开、筛选与搜索", "查看 Call 详情", "查看 Run 详情与产物", "删除运行记录"]);
  const recordsCopy = records.items.flatMap(item => [item.body, ...item.details]).join("\n");
  assert.match(recordsCopy, /Markdown/);
  assert.match(recordsCopy, /单条删除/);
  assert.doesNotMatch(recordsCopy, /批量删除/);
  assert.match(recordsCopy, /正在运行的记录会被拒绝删除/);
  assert.match(recordsCopy, /产物/);
  assert.match(recordsCopy, /收起或展开详情栏/);
  const operations = MANUAL_SECTIONS.find(section => section.id === "operations");
  assert.ok(operations);
  assert.deepEqual(operations.items.map(item => item.title), ["关闭窗口、退出与停止", "启动失败与自动重试", "重启或失败后继续", "三种删除的区别", "数据位置、备份与旧数据"]);
  const operationsCopy = operations.items.flatMap(item => [item.body, ...item.details]).join("\n");
  assert.match(operationsCopy, /窗口关闭按钮[^\n]*有会话正在进行会先确认[^\n]*CLI 的 call \/ run 继续执行/);
  assert.match(operationsCopy, /没有会话在进行时直接退出/);
  assert.match(operationsCopy, /约 3 秒空闲确认后自动停止/);
  assert.match(operationsCopy, /停止后台服务并退出/);
  assert.match(operationsCopy, /不会自动删除/);
  assert.match(operationsCopy, /历史 Call \/ Run 可在运行记录中查看/);
  assert.match(operationsCopy, /无法恢复/);
  assert.match(operationsCopy, /AGENTMESH_HOME/);
  assert.match(operationsCopy, /REMOVED_COMMAND/);
  assert.equal(MANUAL_SECTIONS.length, 5);

}],
  ["browser Studio keeps native updater APIs unavailable", async () => {
  assert.equal(isDesktopUpdaterAvailable(), false);
  assert.deepEqual(await checkDesktopAppUpdate(), { status: "unavailable" });
  await assert.rejects(
    installDesktopAppUpdate(() => undefined),
    /Check for an app update before installing it/,
  );
  await assert.rejects(
    relaunchDesktopApp(),
    /Desktop app updater is only available from AgentMesh\.app/,
  );
  assert.equal(isDesktopPreferencesAvailable(), false);
  await assert.rejects(loadDesktopPreferences(), /desktop preferences are only available/i);
  await assert.rejects(saveDesktopAutoUpdatePreference(false), /desktop preferences are only available/i);
  const preferencesSource = readFileSync(
    path.resolve("apps/studio-web/src/api/desktop-preferences.ts"),
    "utf-8",
  );
  assert.match(preferencesSource, /get_desktop_preferences|set_desktop_preferences/);
  assert.doesNotMatch(preferencesSource, /localStorage|sessionStorage|indexedDB/);
}],
  ["Studio API clients encode run and call ids", async () => {
  const calls: string[] = [];
  const client = createStudioApiClient({ baseUrl: "http://studio.test", fetch: async (url) => { calls.push(new URL(url).pathname); return jsonResponse({}); } });
  await loadStudioRunDetail(client, "run/with space");
  await loadStudioCallDetail(client, "call/with space");
  assert.deepEqual(calls, ["/api/runs/run%2Fwith%20space", "/api/calls/call%2Fwith%20space"]);
  const fullUrls: string[] = [];
  const fullClient = createStudioApiClient({ baseUrl: "http://studio.test", fetch: async (url) => { fullUrls.push(String(url)); return jsonResponse({}); } });
  await loadStudioCallDetail(fullClient, "call-1", "workspace-1", { full: true });
  const fullUrl = new URL(fullUrls[0]);
  assert.equal(fullUrl.searchParams.get("workspace_id"), "workspace-1");
  assert.equal(fullUrl.searchParams.get("full"), "1");
}],
  ["Studio write operations use shared toast feedback while preserving diagnostics", () => {
  const sources = {
    advanced: readFileSync(path.resolve("apps/studio-web/src/features/settings/AdvancedSettingsPanel.tsx"), "utf-8"),
    integrations: readFileSync(path.resolve("apps/studio-web/src/features/settings/AgentIntegrationsPanel.tsx"), "utf-8"),
    about: readFileSync(path.resolve("apps/studio-web/src/features/settings/SettingsAboutPanel.tsx"), "utf-8"),
  };
  for (const source of [sources.advanced, sources.integrations]) {
    assert.match(source, /showStudioSuccess/);
    assert.match(source, /showStudioError/);
  }
  assert.match(sources.integrations, /refreshBusyRef\.current/);
  assert.match(sources.integrations, /async function refreshIntegrations\(\s*successTitle: string,\s*failureTitle: string/);
  assert.match(sources.integrations, /showStudioSuccess\(successTitle\)/);
  assert.match(sources.integrations, /showStudioError\(failureTitle/);
  assert.match(sources.integrations, /"环境状态已刷新"/);
  assert.match(sources.integrations, /"环境状态刷新失败"/);
  assert.doesNotMatch(sources.integrations, /命令行工具状态已刷新|命令行工具状态刷新失败/);
  assert.doesNotMatch(sources.advanced, /const \[saved, setSaved\]/);
  assert.doesNotMatch(sources.integrations, /commandResultText|skillResultText/);
  assert.match(sources.about, /nativeState\.status === "downloading"/);
}],
  ["desktop updater errors preserve safe native diagnostics", () => {
  assert.equal(
    normalizeDesktopUpdaterError(new Error("Could not fetch a valid release JSON")),
    "Could not fetch a valid release JSON",
  );
  assert.equal(
    normalizeDesktopUpdaterError("the platform `darwin-aarch64` was not found"),
    "the platform `darwin-aarch64` was not found",
  );
  assert.equal(normalizeDesktopUpdaterError("  "), "应用更新检查失败");
  assert.equal(normalizeDesktopUpdaterError(undefined), "应用更新检查失败");
  assert.equal(
    normalizeDesktopUpdaterError(
      "request https://release-assets.githubusercontent.com/archive?token=secret#fragment failed for /Users/zz/Downloads",
    ),
    "request https://release-assets.githubusercontent.com/archive?<redacted> failed for ~/Downloads",
  );
  assert.equal(normalizeDesktopUpdaterError("x".repeat(300)).length, 240);
}],
  ["Studio API clients keep App Server endpoint contracts", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = createStudioApiClient({
    baseUrl: "http://studio.test",
    token: "secret-token",
    fetch: async (url, init) => {
      calls.push({ url, init });
      const pathname = new URL(url).pathname;
      const payload = apiPayloadFor(pathname);
      return jsonResponse(payload);
    },
  });

  await loadStudioRuns(client);
  await loadStudioRunDetail(client, "run-1", { eventOffset: 50, eventLimit: 25 });
  await deleteStudioRun(client, "run-1", "workspace one");
  await loadStudioArtifactPreview(client, "run-1", "output.md");
  await closeStudioReviewerSession(client, "rs-0123456789abcdef");
  await purgeExpiredStudioReviewerSessions(client);
  await loadStudioCatalog(client);
  await loadStudioCalls(client);
  await loadStudioCallDetail(client, "call-1");
  await deleteStudioCall(client, "call-1", "workspace one");
  await loadStudioAdvancedSettings(client);
  await updateStudioAdvancedSettings(client, { execution_policy: { max_retry_attempts: 2 } });
  await loadStudioAgents(client);
  await loadStudioAgentModels(client, "claude-code-cli");
  await submitStudioAgentLifecycleOperation(client, {
    action: "update",
    agentId: "codex-gpt-5-5",
    request: {
      adapter: "codex-cli",
      model: "gpt-5.4",
      label: "Codex GPT-5.4",
    },
  });
  await submitStudioWorkflowCreate(client, { workflow_file: "/workspace/custom-flow.toml" });
  await submitStudioWorkflowUpdate(client, "w-custom", { workflow_file: "/workspace/custom-flow.toml" });
  await submitStudioWorkflowDelete(client, "w-custom");
  await loadStudioIntegrations(client);
  await installCommandLineTool(client, {});
  await installAgentSkills(client, { targets: ["codex"], force: false });
  await loadStudioUpdate(client);
  await loadStudioGeneralSettings(client);
  await updateStudioGeneralSettings(client, { defaultPermissionMode: "read-only", requestDurationMs: 600000 });

  assert.deepEqual(calls.map((call) => `${call.init?.method ?? "GET"} ${new URL(call.url).pathname}`), [
    "GET /api/runs",
    "GET /api/runs/run-1",
    "DELETE /api/runs/run-1",
    "GET /api/runs/run-1/artifacts/output.md",
    "DELETE /api/v1/reviewer-sessions/rs-0123456789abcdef",
    "POST /api/v1/reviewer-sessions/purge-expired",
    "GET /api/catalog",
    "GET /api/calls",
    "GET /api/calls/call-1",
    "DELETE /api/calls/call-1",
    "GET /api/v1/settings/advanced",
    "PUT /api/v1/settings/advanced",
    "GET /api/v1/agents",
    "GET /api/v1/agents/models",
    "PUT /api/v1/agents/codex-gpt-5-5",
    "POST /api/v1/workflows",
    "PUT /api/v1/workflows/w-custom",
    "DELETE /api/v1/workflows/w-custom",
    "GET /api/desktop/integrations",
    "POST /api/desktop/integrations/command-line-tool",
    "POST /api/desktop/integrations/skills",
    "GET /api/v1/update/check",
    "GET /api/v1/settings/general",
    "PUT /api/v1/settings/general",
  ]);
  assert.equal(new URL(calls[2].url).searchParams.get("workspace_id"), "workspace one");
  assert.equal(new URL(calls[9].url).searchParams.get("workspace_id"), "workspace one");
  assert.equal(new URL(calls[13].url).search, "?adapter=claude-code-cli");
  assert.equal((calls[0].init?.headers as Headers).get("authorization"), "Bearer secret-token");
}],
  ["Agent model option cache loads only the requested Studio tool", async () => {
  const calls: string[] = [];
  const cache = await loadAgentModelOptionCache(async (adapter) => {
    calls.push(adapter);
    if (adapter === "antigravity-cli") {
      return {
        adapter_id: adapter,
        status: "unsupported",
        source: "unsupported",
        models: [],
        reason: "not available",
      };
    }
    return {
      adapter_id: adapter,
      status: "discovered",
      source: "adapter-cli",
      models: [`${adapter}-model`],
    };
  }, ["codex-cli"]);

  assert.deepEqual(calls, ["codex-cli"]);
  assert.deepEqual(cache["codex-cli"], {
    status: "ready",
    options: ["codex-cli-model"],
  });
  assert.deepEqual(cache["antigravity-cli"], {
    status: "idle",
    options: [],
  });

  const readyCache = await loadAgentModelOptionCache(async (adapter) => ({
    adapter_id: adapter,
    status: "discovered",
    source: "adapter-cli",
    models: adapter === "antigravity-cli" ? ["gemini-3.5-flash"] : [`${adapter}-model`],
  }), ["antigravity-cli"]);

  assert.deepEqual(readyCache["antigravity-cli"], {
    status: "ready",
    options: ["gemini-3.5-flash"],
  });

  const labeledCache = await loadAgentModelOptionCache(async (adapter) => ({
    adapter_id: adapter,
    status: "discovered",
    source: "adapter-cli",
    models: ["claude-sonnet-5[1m]"],
    modelLabels: { "claude-sonnet-5[1m]": "zz-claude-sonnet-5-6" },
  }), ["claude-code-cli"]);

  assert.deepEqual(labeledCache["claude-code-cli"], {
    status: "ready",
    options: ["claude-sonnet-5[1m]"],
    modelLabels: { "claude-sonnet-5[1m]": "zz-claude-sonnet-5-6" },
  });
}],
  ["Agent model discovery reuses the same adapter request", async () => {
  let requestCount = 0;
  const client = createStudioApiClient({
    baseUrl: "http://studio.test",
    fetch: async () => {
      requestCount += 1;
      return new Response(JSON.stringify({
        adapter_id: "codex-cli",
        status: "discovered",
        source: "adapter-cli",
        models: ["gpt-5.6-terra"],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const [first, second] = await Promise.all([
    loadStudioAgentModels(client, "codex-cli"),
    loadStudioAgentModels(client, "codex-cli"),
  ]);

  assert.equal(requestCount, 1);
  assert.deepEqual(second, first);
}],
  ["Agent model discovery cache expires after fifteen seconds", async () => {
  const originalDateNow = Date.now;
  let now = 1_000;
  let requestCount = 0;
  Date.now = () => now;
  try {
    const client = createStudioApiClient({
      baseUrl: "http://studio.test",
      fetch: async () => {
        requestCount += 1;
        return new Response(JSON.stringify({
          adapter_id: "codex-cli",
          status: "discovered",
          source: "adapter-cli",
          models: ["gpt-5.6-terra"],
        }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await loadStudioAgentModels(client, "codex-cli");
    now += 14_999;
    await loadStudioAgentModels(client, "codex-cli");
    assert.equal(requestCount, 1);

    now += 1;
    await loadStudioAgentModels(client, "codex-cli");
    assert.equal(requestCount, 2);
  } finally {
    Date.now = originalDateNow;
  }
}],
]));


function renderStudioElement(element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      StudioThemeProvider,
      null,
      element,
    ),
  );
}

function renderReactCatalog(
  state: CatalogViewState,
  agentLifecycle?: AgentLifecyclePanelProps,
): string {
  return renderStudioElement(React.createElement(CatalogView, {
    state,
    agentLifecycle,
    onCreateWorkflow: async () => workflowOperationResponseFixture(),
    onUpdateWorkflow: async () => workflowOperationResponseFixture(),
    onDeleteWorkflow: async () => workflowOperationResponseFixture(),
  }));
}

function renderTomlRegistrationFields(
  section: string,
  submitLabel: string,
): string {
  return renderStudioElement(React.createElement(TomlRegistrationFields, {
    sourceMode: "manual",
    sourceFile: null,
    manualContent: React.createElement("div", { "data-studio-section": `${section}-manual-placeholder` }),
    section,
    submitLabel,
    submitDisabled: true,
    onSourceModeChange: () => {},
    onSourceFileChange: () => {},
    onSubmit: () => {},
  }));
}

function renderWorkflowManualFields(): string {
  return renderStudioElement(React.createElement(WorkflowManualFieldsForm, {
    fields: {
      name: "",
      stages: "plan, review, decide",
      description: "",
      whenToUse: "",
      packetArtifacts: "",
      qualityGates: "",
      requirements: "", supportedRequirements: "", enforcedRequirements: "", releaseGate: false, reviewSessionMode: "auto", copyOf: "", assignments: "",
    },
    onChange: () => {},
  }));
}

function renderSettingsAboutPanel(
  state: SettingsAboutState,
  desktopUpdater?: unknown,
  commandLineTool: unknown = {
    state: { status: "ready", report: integrationsFixture().command_line_tool },
    onInstall: async () => {},
    onRefresh: async () => {},
  },
  desktopAutoUpdate?: unknown,
  cliAutoCheck?: unknown,
): string {
  return renderStudioElement(React.createElement(SettingsAboutPanel, {
    state,
    onRefreshUpdate: async () => {},
    desktopUpdater,
    commandLineTool,
    desktopAutoUpdate,
    cliAutoCheck,
  } as Parameters<typeof SettingsAboutPanel>[0]));
}

function renderGeneralSettingsPanel(state: GeneralSettingsState): string {
  return renderStudioElement(React.createElement(GeneralSettingsPanel, {
    state,
    onSave: async (patch) => ({ ...DEFAULT_STUDIO_GENERAL_SETTINGS, ...patch }),
  }));
}

function renderAgentIntegrationsPanel(state: AgentIntegrationsState): string {
  return renderStudioElement(React.createElement(AgentIntegrationsPanel, {
    state,
    onRefreshIntegrations: async () => {},
    onInstallAgentSkills: async () => {},
  }));
}

function renderSettingsView(initialTab: SettingsTabId, header?: React.ReactNode | ((tab: SettingsTabId) => React.ReactNode), updateAvailable = false): string {
  return renderStudioElement(React.createElement(SettingsView, {
    initialTab,
    header,
    updateAvailable,
    general: {
      state: { status: "ready", settings: DEFAULT_STUDIO_GENERAL_SETTINGS },
      onSave: async (patch) => ({ ...DEFAULT_STUDIO_GENERAL_SETTINGS, ...patch }),
    },
    resources: {
      state: { status: "ready", catalog: studioCatalogFixture() },
      agentLifecycle: {
        state: { status: "ready", agents: studioAgentsFixture() },
        onCreateAgent: async () => {},
        onAgentAction: async () => {},
        onLoadAgentModels: async (adapter) => agentModelsFixture(adapter),
      },
      onCreateWorkflow: async () => workflowOperationResponseFixture(),
    },
    environment: {
      state: { status: "ready", report: integrationsFixture() },
      onRefreshIntegrations: async () => {},
      onInstallAgentSkills: async () => {},
    },
    advanced: {
      state: { status: "ready", settings: advancedSettingsFixture() },
      onSaveAdvancedSettings: async () => advancedSettingsFixture(),
    },
    about: {
      state: { status: "ready", compatibility: compatibilityFixture(), update: { status: "ready", report: updateFixture() } },
      commandLineTool: {
        state: { status: "ready", report: integrationsFixture().command_line_tool },
        onInstall: async () => {},
      },
    },
  }));
}

function renderAgentLifecyclePanel(state: AgentLifecycleState): string {
  return renderStudioElement(React.createElement(AgentLifecyclePanel, {
    state,
    onCreateAgent: async () => {},
    onAgentAction: async () => {},
    onLoadAgentModels: async (adapter) => agentModelsFixture(adapter),
  }));
}

function renderAgentEditModal(): string {
  return renderStudioElement(React.createElement(AgentEditForm, {
    opened: true,
    agent: {
      id: "claude-claude-opus-4-7",
      label: "Claude Opus 4.7 High",
      adapter: "claude-code-cli",
      model: "claude-opus-4-7",
      reasoning_effort: "high",
      source_layer: "user",
    },
    busy: false,
    onSubmit: async () => {},
    onLoadAgentModels: async (adapter) => agentModelsFixture(adapter),
  }));
}

function renderAgentEditModalWithoutModels(): string {
  return renderStudioElement(React.createElement(AgentEditForm, {
    opened: true,
    agent: {
      id: "a-empty",
      label: "Antigravity Empty",
      adapter: "antigravity-cli",
      model: "",
      reasoning_effort: "none",
      source_layer: "user",
    },
    busy: false,
    onSubmit: async () => {},
    onLoadAgentModels: async (adapter) => ({
      adapter_id: adapter,
      status: "unsupported",
      source: "unsupported",
      models: [],
      reason: "no stable list models command",
    }),
  }));
}

function studioRunSummariesFixture(): StudioRunSummary[] {
  return [
    {
      run_id: "run-1",
      title: "编排发布流程",
      workspace: {
        id: "ws-project",
        label: "project",
        path: "/workspace/project",
        current: true,
      },
      run_status: "running",
      workflow: "w-7db15660",
      latest_event: "stage.started",
      latest_event_timestamp: "2026-05-18T07:00:00.000Z",
      created_at: "2026-05-18T06:50:00.000Z",
      updated_at: "2026-05-18T07:00:00.000Z",
    },
    {
      run_id: "run-2",
      workspace: {
        id: "ws-project",
        label: "project",
        path: "/workspace/project",
        current: true,
      },
      run_status: "awaiting_current",
      workflow: "w-9d94d0db",
      latest_event: "review.completed",
      latest_event_timestamp: "2026-05-17T07:00:00.000Z",
      created_at: "2026-05-17T06:50:00.000Z",
      updated_at: "2026-05-17T07:00:00.000Z",
    },
  ];
}

function studioRunDetailFixture(): StudioRunDetail {
  return {
    summary: {
      ...studioRunSummariesFixture()[0],
      run_dir: "/workspace/.agentmesh/runs/run-1",
      stages: ["plan", "execute", "review"],
      stage_nodes: [
        { id: "plan", type: "plan", occurrence: 1 },
        { id: "execute", type: "execute", occurrence: 1 },
        { id: "review", type: "review", occurrence: 1 },
      ],
      stage_status: { plan: "completed", execute: "completed", review: "planned" },
      current_stage: "review",
      stage_assignments: {
        plan: ["planner"],
        execute: ["worker"],
        review: ["current"],
      },
      stage_invocations: {
        plan: [{ agent: "planner", kind: "primary" }],
        execute: [{ agent: "worker", kind: "primary" }],
        review: [{ agent: "current", kind: "current" }],
      },
      stage_attempts: {
        execute: [{ actual_agent: "worker", exit_code: 0, status: "completed" }],
      },
      resolved_context_policy: {
        required_sources: ["project.toml"],
        denied_paths: [".agentmesh/runs", "docs/archive", "dist-node", "node_modules"],
        redact_patterns: ["API_KEY=[A-Za-z0-9]+"],
        max_bytes: 262144,
        max_files: 12,
      },
      resolved_execution_policy: {
        source_layers: [{ source: "user", path: "/Users/zz/.config/agentmesh/config.toml" }],
        require_user_gate: false,
        allow_auto_dispatch: true,
        max_retry_attempts: 2,
        policy_hash: "sha256:fixture",
      },
      stage_timing: [
        {
          stage: "plan",
          attempt_count: 1,
          started_at: "2026-05-18T06:50:00.000Z",
          completed_at: "2026-05-18T06:55:00.000Z",
          duration_ms: 300000,
          exit_code: 0,
        },
        {
          stage: "execute",
          attempt_count: 2,
          started_at: "2026-05-18T06:55:00.000Z",
          completed_at: "2026-05-18T07:00:00.000Z",
          duration_ms: 300000,
        },
      ],
    },
    run_actions: {
      state: "awaiting_current",
      current_stage: "review",
      next_stage: "review",
      actions: [{ action: "attach", stage: "review" }],
    },
    events: [
      {
        event: "run.created",
        timestamp: "2026-05-18T06:40:00.000Z",
        run_id: "run-1",
        workflow: "w-1",
        stages: ["plan", "execute"],
        stage_nodes: [{ id: "plan", type: "plan", occurrence: 1 }],
      },
      { event: "stage.started", timestamp: "2026-05-18T06:50:00.000Z", stage: "plan" },
      { event: "stage.completed", timestamp: "2026-05-18T07:00:00.000Z", stage: "execute", exit_code: 0 },
      { event: "artifact.written", timestamp: "2026-05-18T07:01:00.000Z", stage: "execute", artifact: "output.md", path: "artifacts/output.md" },
    ],
    events_page: {
      offset: 0,
      limit: 50,
      total: 120,
    },
    artifacts: [
      {
        name: "prompt.md",
        path: "prompts/execute.md",
        kind: "prompt",
        stage: "execute",
        agent: "codex",
        written_at: "2026-05-18T06:55:00.000Z",
      },
      {
        name: "output.md",
        path: "artifacts/output.md",
        kind: "markdown",
        stage: "execute",
        agent: "codex",
        written_at: "2026-05-18T07:01:00.000Z",
      },
    ],
    review_release: {
      release_verdict: {
        value: "needs_decision",
        diagnostic: "manual approval required",
      },
      findings: {
        present: true,
        accepted: ["fix run scroll"],
        rejected: [],
        needs_decision: ["ship now?"],
      },
      raw_reviews: [
        {
          reviewer: "cursor",
          reviewer_label: "Cursor Reviewer",
          path: ".agentmesh/calls/review.md",
          content: "LGTM with one question",
          truncated: false,
        },
      ],
      release_summary: {
        present: true,
        path: "release-summary.md",
        truncated: false,
        sections: [
          {
            heading: "Verification",
            content: "tests passed",
            items: ["npm run build"],
          },
        ],
      },
      skipped_checks: ["full npm test sidecar"],
      residual_risk: ["manual Safari check"],
    },
  };
}

function studioCatalogFixture(): StudioCatalog {
  return {
    agents: [
      {
        id: "claude-claude-opus-4-7",
        label: "Claude Opus 4.7 High",
        adapter: "claude-code-cli",
        model: "claude-opus-4-7",
          source_layer: "user",
      },
      {
        id: "codex-gpt-5-5",
        label: "Codex GPT-5.5 High",
        adapter: "codex-cli",
        model: "gpt-5.5",
          source_layer: "user",
      },
    ],
    workflows: [
      {
        workflowId: "w-7db15660",
        name: "Bug Fix",
        source: "builtin",
        stages: ["plan", "execute", "review"],
      },
      {
        workflowId: "custom-flow",
        name: "Custom Flow",
        source: "user",
        stages: ["plan", "decide"],
      },
    ],
    mcpServers: [
      {
        id: "docs",
        command: "docs-mcp",
        args: ["--stdio"],
        resource_hints: ["memory://configured"],
        source_layer: "user",
      },
    ],
    diagnostics: [
      { target: "agents", message: "agent source timed out" },
    ],
  };
}

function studioCallSummariesFixture(): StudioCallSummary[] {
  return [
    studioCallSummaryFixture(),
    {
      ...studioCallSummaryFixture(),
      schema_version: 99,
      id: "call-unsupported",
      status: "stale",
      unsupported_schema: true,
      warnings: [{ code: "unsupported_schema", message: "future schema" }],
    },
  ];
}

function studioCallSummaryFixture(): StudioCallSummary {
  return {
    schema_version: 1,
    id: "call-1",
    title: "审查发布结果",
    workspace: {
      id: "ws-project",
      label: "project",
      path: "/workspace/project",
      current: true,
    },
    agent_id: "reviewer",
    adapter: "codex",
    model: "gpt-5.5",
    status: "failed",
    cwd: "/workspace/project",
    created_at: "2026-05-18T07:00:00.000Z",
    started_at: "2026-05-18T07:00:00.000Z",
    completed_at: "2026-05-18T07:02:00.000Z",
    duration_ms: 120000,
    heartbeat_at: "2026-05-18T07:02:00.000Z",
    prompt_source: "inline",
    prompt_ref: {
      kind: "file",
      path: "prompt.md",
      sha256: "sha256:prompt",
      redaction_state: "not_applied",
      authoritative: true,
    },
    output_ref: {
      kind: "file",
      path: "output.md",
      sha256: "sha256:output",
      redaction_state: "not_applied",
      authoritative: true,
    },
    output_path: "output.md",
    exit_code: 1,
    error_kind: "process_failed",
    error_summary: "review failed",
    redaction_state: "not_applied",
    redactions_applied: [],
    related_files: ["apps/studio-web/src/app/App.tsx"],
    related_run_ids: ["run-1"],
    related_call_ids: [],
    tokens_in: 100,
    tokens_out: 200,
    result_status: "unprocessed",
    comparison_group_id: null,
    replaced_by_call_id: null,
    unsupported_schema: false,
    warnings: [{ code: "dangling_output_path", message: "Output path missing", path: "output.md" }],
  };
}

function studioCallDetailFixture(): StudioCallDetail {
  return {
    schema_version: 1,
    call: studioCallSummaryFixture(),
    prompt: {
      present: true,
      path: "prompt.md",
      content: "Please review this change",
      truncated: false,
      sha256: "sha256:prompt",
      redaction_state: "not_applied",
      authoritative: true,
    },
    output: {
      present: true,
      path: "output.md",
      content: "Review output",
      truncated: false,
      sha256: "sha256:output",
      redaction_state: "not_applied",
      authoritative: true,
    },
    stderr: {
      present: false,
      path: null,
      content: "",
      truncated: false,
      sha256: null,
      redaction_state: null,
      authoritative: null,
    },
    result_events: [
      {
        schema_version: 1,
        call_id: "call-1",
        previous_status: "unprocessed",
        status: "accepted",
        updated_at: "2026-05-18T07:03:00.000Z",
        updated_by_entrypoint: "studio",
        reason: "useful",
        replaced_by_call_id: null,
      },
    ],
    warnings: [{ code: "dangling_output_path", message: "Output path missing", path: "output.md" }],
  };
}

function compatibilityFixture(): Extract<SettingsAboutState, { status: "ready" }>["compatibility"] {
  return {
    decision: "read_write",
    metadata_state: "ok",
    current_runtime_version: "0.1.8",
    current_entrypoint: "studio",
    compatibility_path: ".agentmesh/compatibility.json",
    metadata: {
      schema_version: 1,
      packet_schema_version: 2,
      min_read_runtime_version: "0.1.8",
      min_write_runtime_version: "0.1.8",
      last_writer_runtime_version: "0.1.8",
      last_writer_entrypoint: "codex",
      updated_at: "2026-05-18T07:00:00.000Z",
    },
    reasons: [],
  };
}

function updateFixture(): StudioUpdateReport {
  return {
    schema_version: 1,
    current_version: "0.1.8",
    latest_version: "0.1.9",
    update_available: true,
    release_url: "https://example.invalid/releases/tag/v0.1.9",
    checked_at: "2026-05-23T13:00:00.000Z",
    cli: {
      status: "update_available",
      asset_name: "agentmesh-0.1.9.tgz",
      asset_url: "https://example.invalid/agentmesh-0.1.9.tgz",
      install_command: ["npm", "install", "-g", "https://example.invalid/agentmesh-0.1.9.tgz"],
    },
    desktop: {
      status: "manual_update_available",
      asset_name: "AgentMesh_0.1.9_aarch64.dmg",
      asset_url: "https://example.invalid/AgentMesh_0.1.9_aarch64.dmg",
      reason: "Desktop auto-update is not enabled for this release channel; download and install the DMG manually.",
    },
  };
}

function legacyCompatibilityFixture(): Extract<SettingsAboutState, { status: "ready" }>["compatibility"] {
  return {
    decision: "read_write",
    metadata_state: "missing_legacy",
    current_runtime_version: "0.1.8",
    current_entrypoint: "cli",
    compatibility_path: ".agentmesh/compatibility.json",
    metadata: null,
    reasons: [
      "compatibility metadata is missing; treating workspace as legacy readable until the next successful mutation backfills it",
    ],
  };
}

function integrationsFixture(): Extract<AgentIntegrationsState, { status: "ready" }>["report"] {
  return {
    schema_version: 1,
    entrypoint: "studio-desktop",
    workspace: "/workspace/project",
    command_line_tool: {
      supported: true,
      package_name: "@jinhx128/agentmesh",
      installed: true,
      path: "/usr/local/bin/agentmesh",
      source: "path",
      app_managed: false,
      launcher_path: "/home/x/.local/bin/agentmesh",
      launcher_blocked: false,
      path_shadowed: false,
      shell_verified: true,
      installations: [{
        id: "npm", kind: "npm", path: "/usr/local/bin/agentmesh", managed: true,
        version: "0.1.9", active: true, latest_version: "0.1.10", update_available: true,
      }],
      installed_version: "0.1.9",
      latest_version: "0.1.10",
      status: "update_available",
      diagnostics: [],
    },
    skills: {
      targets: [
        {
          target: "codex",
          expected_path: "~/.codex/skills/agentmesh/SKILL.md",
          status: "ok",
          ok: true,
          expected: true,
        },
      ],
    },
    provider_clis: {
      tools: [
        {
          tool: "opencode",
          adapter: "opencode-cli",
          label: "OpenCode CLI",
          command: "opencode",
          found: true,
          source: "well_known",
          path: "/Users/example/.opencode/bin/opencode",
          version: "opencode 9.9.9",
          diagnostics: ["well-known provider path found: /Users/example/.opencode/bin/opencode"],
        },
        {
          tool: "codex",
          adapter: "codex-cli",
          label: "Codex CLI",
          command: "codex",
          found: false,
          source: "missing",
          version: "missing",
          diagnostics: ["provider command not found through desktop resolver: codex"],
          diagnostic: "provider command not found through desktop resolver: codex",
        },
      ],
    },
  };
}

function advancedSettingsFixture(): StudioAdvancedSettingsPayload {
  const userConfigPath = "/home/agentmesh/.config/agentmesh/config.toml";
  return {
    user_config_path: userConfigPath,
    layers: [{ source: "user", path: userConfigPath }],
    diagnostics: [],
    user: {
      run_defaults: {
        adapter_timeout_secs: 600,
      },
      execution_policy: {
        allow_auto_dispatch: true,
        require_user_gate: false,
      },
      model_aliases: {
        fast: { adapter: "codex-cli", model: "gpt-5.4" },
      },
      capability_profile_preferences: {},
    },
    resolved: {
      run_defaults: {
        adapter_timeout_secs: 600,
      },
      execution_policy: {
        allow_auto_dispatch: true,
        require_user_gate: false,
      },
      model_aliases: {
        fast: { adapter: "codex-cli", model: "gpt-5.4" },
      },
      capability_profile_preferences: {},
    },
  };
}

function studioAgentsFixture(): StudioAgentSummary[] {
  return [
    {
      id: "codex-gpt-5-5",
      label: "Codex GPT-5.5",
      adapter: "codex",
      command: "codex",
      args: ["exec", "--skip-git-repo-check"],
      env: [],
      model: "gpt-5.5",
      source_layer: "user",
    },
  ];
}

function agentModelsFixture(adapter = "claude-code-cli"): StudioAgentModelListPayload {
  return {
    adapter_id: adapter,
    status: "discovered",
    source: "adapter-cli",
    models: ["claude-opus-4-7", "claude-sonnet-4.5", "claude-sonnet-4-6", "opus-4.7"],
  };
}

function agentOperationFixture(): StudioAgentLifecycleOperation {
  return {
    operation_id: "op-1",
    action: "create",
    status: "succeeded",
    command: ["agentmesh", "agents", "add", "--adapter", "codex", "--model", "gpt-5.5"],
    exit_code: 0,
    stdout: "created",
    stderr: "",
    started_at: "2026-05-18T07:00:00.000Z",
    completed_at: "2026-05-18T07:00:01.000Z",
    duration_ms: 1000,
    agent_id: "a-12345678",
  };
}

function workflowOperationFixture(): StudioWorkflowLifecycleOperation {
  return {
    operation_id: "workflow-op-1",
    action: "create",
    status: "succeeded",
    command: ["agentmesh", "workflows", "add", "/workspace/custom-flow.toml"],
    exit_code: 0,
    stdout: "Added workflow: custom-flow",
    stderr: "",
    started_at: "2026-05-18T07:00:00.000Z",
    completed_at: "2026-05-18T07:00:01.000Z",
    duration_ms: 1000,
    workflow_id: "custom-flow",
    workflow_file: "/workspace/custom-flow.toml",
  };
}

function workflowOperationResponseFixture(): StudioWorkflowLifecycleResponse {
  return {
    ok: true,
    status: 200,
    payload: workflowOperationFixture(),
  };
}

function mutationResponseFixture(): StudioMutationResponse {
  return {
    ok: true,
    status: 200,
    payload: {
      action: "dispatch",
      command: ["node", "agentmesh", "flow", "dispatch", "run-1"],
      exit_code: 0,
      stdout: "done",
      stderr: "",
      duration_ms: 10,
    },
  };
}

function apiPayloadFor(pathname: string): unknown {
  if (pathname === "/api/runs") {
    return {
      schema_version: 1,
      total: studioRunSummariesFixture().length,
      runs: studioRunSummariesFixture(),
      workspaces: [studioRunSummariesFixture()[0].workspace],
      diagnostics: [],
    };
  }
  if (pathname === "/api/runs/run-1") {
    return studioRunDetailFixture();
  }
  if (pathname === "/api/runs/run-1/artifacts/output.md") {
    return {
      ...studioRunDetailFixture().artifacts[1],
      content: "artifact preview",
      truncated: false,
    } satisfies StudioArtifactPreview;
  }
  if (pathname === "/api/catalog") {
    return studioCatalogFixture();
  }
  if (pathname === "/api/calls") {
    return {
      schema_version: 1,
      total: 1,
      calls: studioCallSummariesFixture(),
      groups: [],
      workspaces: [studioCallSummaryFixture().workspace],
      diagnostics: [],
    };
  }
  if (pathname === "/api/calls/call-1") {
    return studioCallDetailFixture();
  }
  if (pathname === "/api/mutations") {
    return mutationResponseFixture().payload;
  }
  if (pathname === "/api/v1/settings/advanced") {
    return advancedSettingsFixture();
  }
  if (pathname === "/api/v1/settings/general") {
    return { ...DEFAULT_STUDIO_GENERAL_SETTINGS };
  }
  if (pathname === "/api/v1/agents") {
    return { agents: studioAgentsFixture() };
  }
  if (pathname === "/api/v1/agents/models") {
    return agentModelsFixture();
  }
  if (pathname === "/api/v1/agents/codex-gpt-5-5") {
    return agentOperationFixture();
  }
  if (pathname === "/api/v1/workflows") {
    return workflowOperationFixture();
  }
  if (pathname === "/api/desktop/integrations" || pathname === "/api/desktop/integrations/command-line-tool") {
    return {
      ...integrationsFixture(),
      operation: {
        tool: "app",
        path: "/Users/test/.local/bin/agentmesh",
        active: true,
      },
    };
  }
  if (pathname === "/api/desktop/integrations/skills") {
    return {
      ...integrationsFixture(),
      installed_targets: [{ target: "codex", ok: true, files: integrationsFixture().skills.targets }],
    };
  }
  if (pathname === "/api/v1/update/check") {
    return updateFixture();
  }
  return {};
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  assert.equal(response.ok, true);
  return response.text();
}

async function listen(server: Server): Promise<{ server: Server; url: string }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
  };
}

test("studio ui scenarios (part 2)", groupedScenarios([
  ["settings header follows the selected tab", () => {
  const heading = (tab: SettingsTabId) => React.createElement("div", { className: "workspace-settings-heading" }, `header-${tab}`);
  for (const tab of ["general", "resources", "about", "skills", "manual"] as const) {
    const html = renderSettingsView(tab, heading);
    assert.match(html, new RegExp(`header-${tab}`), `${tab} tab updates the header`);
  }
  const source = readFileSync("apps/studio-web/src/features/workspaces/WorkspaceSettingsView.tsx", "utf8");
  assert.match(source, /header=\{\(tab\) => \{ const heading = SETTINGS_HEADERS\[tab\]/);
  for (const tab of ["general", "resources", "about", "skills", "manual"]) assert.match(source, new RegExp(`${tab}: \\{ title:`));
}],
  ["recent updates expose concise release entries and link to the latest GitHub release", () => {
  assert.equal(recentReleaseUrl("1.0.14"), "https://github.com/jinhx128/agentmesh/releases#release-v1.0.14");
  assert.ok(RECENT_UPDATES.length >= 3);
  assert.deepEqual(RECENT_UPDATES.slice(0, 3).map(release => release.version), ["2.1.12", "2.1.11", "2.1.10"]);
  assert.ok(RECENT_UPDATES[1]?.items.length);
  assert.equal(recentReleaseUrl("2.0.0"), "https://github.com/jinhx128/agentmesh/releases#release-v2.0.0");
  assert.equal(recentReleaseUrl("2.1.0"), "https://github.com/jinhx128/agentmesh/releases#release-v2.1.0");
  const html = renderStudioElement(React.createElement(RecentUpdatesButton, { latestVersion: "2.1.12" }));
  assert.match(html, /更新日志/);
  const source = readFileSync("apps/studio-web/src/features/settings/RecentUpdatesButton.tsx", "utf8");
  assert.match(source, /#release-v/);
  assert.match(source, /size=\{580\}/);
  assert.match(source, /recent-updates-actions/);
  assert.match(source, /RECENT_UPDATES\.slice\(0, MAX_RECENT_UPDATES\)/);
  assert.match(source, /MAX_RECENT_UPDATES = 10/);
  assert.match(source, /查看完整内容/);
  assert.match(source, /知道了/);
}],
  ["question hint affordances use the pointer cursor", () => {
  const css = readFileSync("apps/studio-web/src/features/workspaces/workspace-client.css", "utf8");
  assert.match(css, /\.help-hint\s*\{[^}]*cursor:\s*pointer/);
  assert.doesNotMatch(css, /\.help-hint\s*\{[^}]*cursor:\s*help/);
  assert.match(readFileSync("apps/studio-web/src/features/settings/SettingsAboutPanel.tsx", "utf8"), /cursor: "pointer"/);
  const advancedSource = readFileSync("apps/studio-web/src/features/settings/AdvancedSettingsPanel.tsx", "utf8");
  assert.match(advancedSource, /import \{ HelpHint \} from "\.\.\/workspaces\/HelpHint\.js"/);
  assert.match(advancedSource, /<HelpHint title=\{label\} label=\{help\} width=\{280\} section=\{section\}\/>/);
  const helpSource = readFileSync("apps/studio-web/src/features/workspaces/HelpHint.tsx", "utf8");
  assert.match(helpSource, /classNames=\{\{ tooltip: "help-tooltip" \}\}/);
  assert.match(helpSource, /help-tooltip-title[\s\S]*help-tooltip-body/);
  assert.match(css, /\.help-tooltip\s*\{[^}]*--tooltip-bg:\s*#fff/);
  assert.match(css, /\.help-tooltip\s*\{[^}]*border:\s*1px solid var\(--studio-n-3\)/);
  assert.match(helpSource, /HelpHint[\s\S]*HelpTooltip/, "AdvancedSettingsPanel 的问号提示复用共享 HelpHint 白底卡片");
  assert.match(readFileSync("apps/studio-web/src/features/settings/SettingsAboutPanel.tsx", "utf8"), /HelpTooltip/);
}],
  ["app-managed CLI version summary only reports a newer semantic version", () => {
  assert.equal(compareVersionStrings("0.1.9", "0.1.9"), 0);
  assert.equal(compareVersionStrings("1.0.9", "1.0.10"), -1);
  assert.equal(isNewerVersion("v1.0.10", "1.0.9"), true);
  assert.equal(isNewerVersion("1.0.9", "1.0.10"), false);
  const report = integrationsFixture().command_line_tool!;
  const localNewer = {
    ...report,
    installations: [{ id: "app", kind: "app", path: "/Applications/AgentMesh.app", managed: true, version: "0.1.10", active: true }],
  };
  const html = renderSettingsAboutPanel(
    { status: "ready", compatibility: compatibilityFixture(), update: { status: "ready", report: updateFixture() } },
    undefined,
    { state: { status: "ready", report: localNewer }, onInstall: async () => {}, onRefresh: async () => {} },
  );
  const cli = html.slice(html.indexOf('data-studio-section="settings-command-line-tool"'));
  assert.match(cli, /已是最新/);
  assert.doesNotMatch(cli, /有新版本/);
}],
]));
