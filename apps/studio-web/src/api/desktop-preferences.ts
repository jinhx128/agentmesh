export interface DesktopPreferences {
  auto_check_updates: boolean;
  auto_check_cli: boolean;
  /** Newest local Call/Run timestamp already opened in this desktop installation. */
  activity_seen_ms: number | null;
}

export function isDesktopPreferencesAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function loadDesktopPreferences(): Promise<DesktopPreferences> {
  requireDesktopPreferences();
  const { invoke } = await import("@tauri-apps/api/core");
  return validateDesktopPreferences(await invoke<unknown>("get_desktop_preferences"));
}

export async function saveDesktopAutoUpdatePreference(
  enabled: boolean,
): Promise<DesktopPreferences> {
  return saveDesktopPreferences({ autoCheckUpdates: enabled });
}

export async function saveCliAutoCheckPreference(
  enabled: boolean,
): Promise<DesktopPreferences> {
  return saveDesktopPreferences({ autoCheckCli: enabled });
}

export async function saveActivitySeenMs(seenMs: number): Promise<DesktopPreferences> {
  if (!Number.isSafeInteger(seenMs) || seenMs < 0) throw new Error("运行记录阅读位置无效。");
  return saveDesktopPreferences({ activitySeenMs: seenMs });
}

/** Only the provided fields are written; the rest keep their stored values. */
async function saveDesktopPreferences(
  patch: { autoCheckUpdates?: boolean; autoCheckCli?: boolean; activitySeenMs?: number },
): Promise<DesktopPreferences> {
  requireDesktopPreferences();
  const { invoke } = await import("@tauri-apps/api/core");
  return validateDesktopPreferences(await invoke<unknown>("set_desktop_preferences", patch));
}

export function normalizeDesktopPreferenceError(error: unknown): string {
  const message = error instanceof Error
    ? error.message.trim()
    : typeof error === "string"
      ? error.trim()
      : "";
  return message || "桌面端更新偏好保存失败";
}

function requireDesktopPreferences(): void {
  if (!isDesktopPreferencesAvailable()) {
    throw new Error("Desktop preferences are only available from AgentMesh.app.");
  }
}

function validateDesktopPreferences(value: unknown): DesktopPreferences {
  const seen = (value as { activity_seen_ms?: unknown } | null)?.activity_seen_ms;
  if (
    typeof value !== "object"
    || value === null
    || typeof (value as { auto_check_updates?: unknown }).auto_check_updates !== "boolean"
    || typeof (value as { auto_check_cli?: unknown }).auto_check_cli !== "boolean"
    || !(seen === undefined || seen === null
      || typeof seen === "number" && Number.isSafeInteger(seen) && seen >= 0)
  ) {
    throw new Error("Desktop preferences response is invalid.");
  }
  return { ...(value as DesktopPreferences), activity_seen_ms: seen ?? null };
}
