import {
  Group,
  Indicator,
  Paper,
  Tabs,
  Text,
  Title,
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
import { ManualView } from "../manual/ManualView.js";
import { RecentUpdatesButton } from "./RecentUpdatesButton.js";

export type SettingsTabId = "resources" | "advanced" | "about" | "manual";

type AboutTabId = "version-update" | "agent-tools";

const ABOUT_TAB_META: Record<AboutTabId, StudioCopyKey> = {
  "version-update": "versionInfo",
  "agent-tools": "agentToolsMeta",
};

export interface SettingsViewProps {
  resources: CatalogViewProps;
  advanced: AdvancedSettingsPanelProps;
  environment: AgentIntegrationsPanelProps;
  about: SettingsAboutPanelProps;
  initialTab?: SettingsTabId;
  /** Marks the About tab and its version sub-tab when an update is available. */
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
  { id: "resources", labelKey: "resources" },
  { id: "advanced", labelKey: "advanced" },
  { id: "about", labelKey: "about" },
  { id: "manual", labelKey: "manual" },
];

export function SettingsView({
  resources,
  advanced,
  environment,
  about,
  initialTab = "resources",
  updateAvailable = false,
  sidebarHeader,
  header,
}: SettingsViewProps): ReactElement {
  const { t } = useStudioCopy();
  const [selectedTab, setSelectedTab] = useState<SettingsTabId>(initialTab);
  const [aboutTab, setAboutTab] = useState<AboutTabId>("version-update");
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
      onChange={(value) => setSelectedTab(isSettingsTab(value) ? value : "resources")}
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
                {tab.id === "about" && updateAvailable ? (
                  <Indicator color="red" size={7} offset={-4} position="top-end">
                    {t(tab.labelKey)}
                  </Indicator>
                ) : t(tab.labelKey)}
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
        <Tabs.Panel value="resources" pt="md" data-studio-section="settings-resource-workspace">
          <CatalogView {...resources} />
        </Tabs.Panel>
        <Tabs.Panel value="advanced" pt="md" data-studio-section="settings-advanced-workspace">
          <AdvancedSettingsPanel {...advanced} />
        </Tabs.Panel>
        <Tabs.Panel value="about" pt="md" data-studio-section="settings-about-workspace">
          <Paper component="section" className="studio-panel" withBorder radius="md" p="lg">
            <Group justify="space-between" align="center" gap="md">
              <Title order={2} size="h3">{t("about")}</Title>
              <Group gap="sm" align="center" wrap="nowrap">
                <RecentUpdatesButton latestVersion={latestVersion} />
                <Text size="sm" c="dimmed" fw={700}>{t(ABOUT_TAB_META[aboutTab])}</Text>
              </Group>
            </Group>
            <Tabs
              mt="md"
              value={aboutTab}
              onChange={(value) => setAboutTab((value === "version-update" || value === "agent-tools") ? value : "version-update")}
              keepMounted
              keepMountedMode="display-none"
              data-studio-section="settings-about-tabs"
            >
              <Tabs.List grow>
                <Tabs.Tab value="version-update">
                  {updateAvailable ? (
                    <Indicator color="red" size={7} offset={-4} position="top-end">
                      {t("versionUpdate")}
                    </Indicator>
                  ) : t("versionUpdate")}
                </Tabs.Tab>
                <Tabs.Tab value="agent-tools">{t("agentTools")}</Tabs.Tab>
              </Tabs.List>
              <Tabs.Panel value="version-update" pt="md">
                <SettingsAboutPanel {...about} />
              </Tabs.Panel>
              <Tabs.Panel value="agent-tools" pt="md">
                <AgentIntegrationsPanel {...environment} />
              </Tabs.Panel>
            </Tabs>
          </Paper>
        </Tabs.Panel>
        <Tabs.Panel value="manual" pt="md" data-studio-section="settings-manual-workspace">
          <ManualView embedded />
        </Tabs.Panel>
      </div>
    </Tabs>
  );
}

function SettingsTabIcon({ id }: { id: SettingsTabId }): ReactElement {
  const common = { width: 17, height: 17, viewBox: "0 0 20 20", fill: "none", "aria-hidden": true } as const;
  if (id === "resources")
    return <svg {...common}><rect x="3" y="3" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/><rect x="11.5" y="3" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/><rect x="3" y="11.5" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/><rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1.2" stroke="currentColor" strokeWidth="1.4"/></svg>;
  if (id === "advanced")
    return <svg {...common}><path d="M3 5.5h8M14 5.5h3M3 10h3M9 10h8M3 14.5h7M13 14.5h4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/><circle cx="12.5" cy="5.5" r="1.5" stroke="currentColor" strokeWidth="1.4"/><circle cx="7.5" cy="10" r="1.5" stroke="currentColor" strokeWidth="1.4"/><circle cx="11.5" cy="14.5" r="1.5" stroke="currentColor" strokeWidth="1.4"/></svg>;
  if (id === "about")
    return <svg {...common}><circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.4"/><path d="M10 9v4.5M10 6.4v.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/></svg>;
  return <svg {...common}><path d="M4 4.5h5.5A1.5 1.5 0 0 1 11 6v9.5a1.7 1.7 0 0 0-1.7-1.2H4V4.5ZM16 4.5h-5.5A1.5 1.5 0 0 0 9 6v9.5a1.7 1.7 0 0 1 1.7-1.2H16V4.5Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round"/></svg>;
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
