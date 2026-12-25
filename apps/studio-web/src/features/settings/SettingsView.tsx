import {
  Group,
  Tabs,
  Text,
} from "@mantine/core";
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode } from "react";
import { useStudioCopy, type StudioCopyKey } from "../../app/copy.js";
import { useSidebarWidth } from "../workspaces/sidebar-width.js";
import { clampNavigationWidth, NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH } from "../workspaces/storage.js";
import {
  CatalogView,
  type CatalogViewProps,
} from "../catalog/CatalogView.js";
import {
  AgentIntegrationsPanel,
  type AgentIntegrationsPanelProps,
} from "./AgentIntegrationsPanel.js";
import {
  SettingsAboutPanel,
  type SettingsAboutPanelProps,
} from "./SettingsAboutPanel.js";
import {
  AdvancedSettingsPanel,
  type AdvancedSettingsPanelProps,
} from "./AdvancedSettingsPanel.js";
import {
  GeneralSettingsPanel,
  type GeneralSettingsPanelProps,
} from "./GeneralSettingsPanel.js";
import { ManualView } from "../manual/ManualView.js";
import { RecentUpdatesButton } from "./RecentUpdatesButton.js";

export type SettingsTabId = "general" | "agents" | "resources" | "advanced" | "about" | "skills" | "manual";

export interface SettingsViewProps {
  general: GeneralSettingsPanelProps;
  resources: CatalogViewProps;
  advanced: AdvancedSettingsPanelProps;
  environment: AgentIntegrationsPanelProps;
  about: SettingsAboutPanelProps;
  initialTab?: SettingsTabId;
  /** Marks the About tab when an update is available. */
  updateAvailable?: boolean;
  /** Brand or navigation header shown above the vertical tab list. */
  sidebarHeader?: ReactNode;
  /** Page heading shown above the active tab panel; pass a function to follow the selected tab. */
  header?: ReactNode | ((tab: SettingsTabId) => ReactNode);
}

const SETTINGS_TABS: Array<{
  id: SettingsTabId;
  labelKey: StudioCopyKey;
}> = [
  { id: "general", labelKey: "general" },
  { id: "agents", labelKey: "agents" },
  { id: "resources", labelKey: "resources" },
  { id: "advanced", labelKey: "advanced" },
  { id: "skills", labelKey: "agentSkill" },
  { id: "about", labelKey: "about" },
  { id: "manual", labelKey: "manual" },
];

export function SettingsView({
  general,
  resources,
  advanced,
  environment,
  about,
  initialTab = "general",
  updateAvailable = false,
  sidebarHeader,
  header,
}: SettingsViewProps): ReactElement {
  const { t } = useStudioCopy();
  const [selectedTab, setSelectedTab] = useState<SettingsTabId>(initialTab);
  const latestVersion = about.state.status === "ready" && about.state.update?.status === "ready"
    ? about.state.update.report.latest_version
    : undefined;
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const sidebarResizeOrigin = useRef<{ x: number; width: number } | undefined>(undefined);
  useEffect(() => {
    if (!resizingSidebar)
      return;
    const cursor = document.body.style.cursor, select = document.body.style.userSelect;
    document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none";
    return () => { document.body.style.cursor = cursor; document.body.style.userSelect = select; };
  }, [resizingSidebar]);
  const resizeSidebar = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = sidebarResizeOrigin.current;
    if (origin)
      setSidebarWidth(clampNavigationWidth(origin.width + event.clientX - origin.x));
  };
  const stopSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    sidebarResizeOrigin.current = undefined; setResizingSidebar(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  return (
    <Tabs
      orientation="vertical"
      className="settings-section-tabs settings-section-tabs-vertical"
      data-studio-section="studio-settings-view"
      value={selectedTab}
      onChange={(value) => setSelectedTab(isSettingsTab(value) ? value : "general")}
      keepMounted={false}
      style={{ "--workspace-sidebar-width": `${sidebarWidth}px` } as CSSProperties}
    >
      <div className="settings-sidebar">
        {sidebarHeader}
        <Tabs.List aria-label={t("settingsView")}>
          {SETTINGS_TABS.map((tab) => (
            <Tabs.Tab
              value={tab.id}
              key={tab.id}
              onKeyDown={(event) => selectRelativeSettingsTab(event, tab.id, setSelectedTab)}
            >
              <span className="settings-tab-label">
                <SettingsTabIcon id={tab.id} />
                <span className={tab.id === "about" && updateAvailable ? "settings-tab-with-update" : undefined}>
                  {t(tab.labelKey)}
                  {tab.id === "about" && updateAvailable ? (
                    <span className="settings-update-dot" role="img" aria-label="有可用更新" />
                  ) : null}
                </span>
              </span>
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </div>
      <div
        className={`workspace-file-resizer workspace-settings-resizer${resizingSidebar ? " is-resizing" : ""}`}
        role="separator"
        tabIndex={0}
        aria-label="拖动调整设置导航宽度，双击恢复默认宽度"
        aria-orientation="vertical"
        aria-valuemin={NAVIGATION_MIN_WIDTH}
        aria-valuemax={NAVIGATION_MAX_WIDTH}
        aria-valuenow={sidebarWidth}
        title={`拖动调整左侧栏宽度，双击恢复 ${NAVIGATION_DEFAULT_WIDTH}px`}
        onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); sidebarResizeOrigin.current = { x: event.clientX, width: sidebarWidth }; setResizingSidebar(true); }}
        onPointerMove={resizeSidebar}
        onPointerUp={stopSidebarResize}
        onPointerCancel={stopSidebarResize}
        onDoubleClick={() => setSidebarWidth(NAVIGATION_DEFAULT_WIDTH)}
        onKeyDown={event => { const next = event.key === "Home" ? NAVIGATION_MIN_WIDTH : event.key === "End" ? NAVIGATION_MAX_WIDTH : event.key === "ArrowLeft" ? sidebarWidth - 20 : event.key === "ArrowRight" ? sidebarWidth + 20 : undefined; if (next !== undefined) { event.preventDefault(); setSidebarWidth(clampNavigationWidth(next)); } }}
      />
      <div className="settings-main">
        {typeof header === "function" ? header(selectedTab) : header}
        <Tabs.Panel value="general" pt="md" data-studio-section="settings-general-workspace">
          <GeneralSettingsPanel {...general} />
        </Tabs.Panel>
        <Tabs.Panel value="agents" pt="md" data-studio-section="settings-agents-workspace">
          <CatalogView {...resources} section="agents" />
        </Tabs.Panel>
        <Tabs.Panel value="resources" pt="md" data-studio-section="settings-resource-workspace">
          <CatalogView {...resources} section="resources" />
        </Tabs.Panel>
        <Tabs.Panel value="advanced" pt="md" data-studio-section="settings-advanced-workspace">
          <AdvancedSettingsPanel {...advanced} />
        </Tabs.Panel>
        <Tabs.Panel value="about" pt="md" data-studio-section="settings-about-workspace">
          <div className="settings-about-page">
            <div className="settings-about-toolbar">
              <Text component="h2" className="settings-about-section-title">{t("versionUpdate")}</Text>
              <Group gap="sm" align="center" wrap="nowrap">
                <RecentUpdatesButton latestVersion={latestVersion} />
              </Group>
            </div>
            <SettingsAboutPanel {...about} />
          </div>
        </Tabs.Panel>
        <Tabs.Panel value="skills" pt="md" data-studio-section="settings-skills-workspace">
          <AgentIntegrationsPanel {...environment} />
        </Tabs.Panel>
        <Tabs.Panel value="manual" pt="md" data-studio-section="settings-manual-workspace">
          <ManualView embedded />
        </Tabs.Panel>
      </div>
    </Tabs>
  );
}

function SettingsTabIcon({ id }: { id: SettingsTabId }): ReactElement {
  const common = { width: 17, height: 17, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true } as const;
  if (id === "general")
    return <svg {...common}><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/><circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.6"/></svg>;
  if (id === "agents")
    return <svg {...common}><rect x="4" y="7.5" width="16" height="12" rx="3" stroke="currentColor" strokeWidth="1.6"/><path d="M12 3.5v4M8 12.2h.01M16 12.2h.01M8.5 15.8h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>;
  if (id === "resources")
    return <svg {...common}><path d="m12 2 10 5-10 5L2 7l10-5Z" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/><path d="m2 12 10 5 10-5M2 17l10 5 10-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>;
  if (id === "advanced")
    return <svg {...common}><path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/><path d="M14 2v4M8 10v4M16 18v4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>;
  if (id === "about")
    return <svg {...common}><circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="1.6"/><path d="M12 11v5M12 7.5v.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>;
  if (id === "skills")
    return <svg {...common}><path d="m12 3 1.9 5.8a2 2 0 0 0 1.3 1.3L21 12l-5.8 1.9a2 2 0 0 0-1.3 1.3L12 21l-1.9-5.8a2 2 0 0 0-1.3-1.3L3 12l5.8-1.9a2 2 0 0 0 1.3-1.3L12 3Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/></svg>;
  return <svg {...common}><path d="M4 5.5h6.5A1.5 1.5 0 0 1 12 7v11.5a1.7 1.7 0 0 0-1.7-1.2H4V5.5ZM20 5.5h-6.5A1.5 1.5 0 0 0 12 7v11.5a1.7 1.7 0 0 1 1.7-1.2H20V5.5Z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/></svg>;
}

function isSettingsTab(value: string | null): value is SettingsTabId {
  return SETTINGS_TABS.some((tab) => tab.id === value);
}

function selectRelativeSettingsTab(
  event: KeyboardEvent<HTMLButtonElement>,
  currentTab: SettingsTabId,
  onSelect: (tab: SettingsTabId) => void,
): void {
  const currentIndex = SETTINGS_TABS.findIndex((tab) => tab.id === currentTab);
  if (currentIndex < 0) {
    return;
  }
  const nextIndex = relativeSettingsTabIndex(event.key, currentIndex, SETTINGS_TABS.length);
  if (nextIndex === undefined) {
    return;
  }
  event.preventDefault();
  onSelect(SETTINGS_TABS[nextIndex].id);
}

function relativeSettingsTabIndex(
  key: string,
  currentIndex: number,
  length: number,
): number | undefined {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (currentIndex + 1) % length;
    case "ArrowLeft":
    case "ArrowUp":
      return (currentIndex - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
    default:
      return undefined;
  }
}
