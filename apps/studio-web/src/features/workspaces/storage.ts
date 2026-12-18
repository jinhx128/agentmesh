export interface PendingUpload {
    key: string;
    requestId: string;
    name: string;
    size: number;
    mimeType: string;
    contentHash?: string;
    uploadId?: string;
    offset: number;
    state: "uploading" | "waiting_file" | "ready" | "failed" | "cancelled";
    error?: string;
}

export interface WorkspaceLayoutPreferences {
    navigationClosed: boolean;
    navigationWidth: number;
    filesWidth: number;
    previewWidth: number;
}

export const NAVIGATION_DEFAULT_WIDTH = 260;
export const NAVIGATION_MIN_WIDTH = 240;
export const NAVIGATION_MAX_WIDTH = 420;
export const FILES_PANEL_DEFAULT_WIDTH = 260;
export const FILES_PANEL_MIN_WIDTH = 240;
export const FILES_PANEL_MAX_WIDTH = 600;
export const FILE_PREVIEW_DEFAULT_WIDTH = 480;
export const FILE_PREVIEW_MIN_WIDTH = 280;
export const FILE_PREVIEW_MAX_WIDTH = 900;
export const WORKSPACE_CONVERSATION_MIN_WIDTH = 280;
export const WORKSPACE_RESIZER_WIDTH = 8;
export const ACTIVITY_LIST_DEFAULT_WIDTH = 260;
export const ACTIVITY_LIST_MIN_WIDTH = 240;
export const ACTIVITY_LIST_MAX_WIDTH = 420;
export const ACTIVITY_DETAIL_DEFAULT_WIDTH = 520;
export const ACTIVITY_DETAIL_MIN_WIDTH = 320;
export const ACTIVITY_DETAIL_MAX_WIDTH = 900;

const maxPendingUploads = 64;
const maxPendingUploadBytes = 64_000;

function browserStorage(): Storage | undefined {
    return typeof window === "undefined" ? undefined : window.localStorage;
}

export function uploadStorageKey(workspaceId: string, conversationId: string): string {
    return `agentmesh.uploads:${JSON.stringify([workspaceId, conversationId])}`;
}

export function readPendingUploads(key: string): PendingUpload[] {
    try {
        const raw = browserStorage()?.getItem(key);
        if (!raw || raw.length > maxPendingUploadBytes)
            return [];
        const rows: unknown = JSON.parse(raw);
        if (!Array.isArray(rows))
            return [];
        return rows.slice(0, maxPendingUploads).flatMap(row => {
            if (typeof row !== "object" || row === null)
                return [];
            const value = row as Partial<PendingUpload>;
            if (typeof value.key !== "string" || typeof value.requestId !== "string" || typeof value.name !== "string" || typeof value.mimeType !== "string"
                || !Number.isSafeInteger(value.size) || (value.size as number) < 0
                || !Number.isSafeInteger(value.offset) || (value.offset as number) < 0 || (value.offset as number) > (value.size as number)
                || value.contentHash !== undefined && typeof value.contentHash !== "string"
                || value.uploadId !== undefined && typeof value.uploadId !== "string"
                || value.error !== undefined && typeof value.error !== "string")
                return [];
            const state = ["uploading", "waiting_file", "ready", "failed", "cancelled"].includes(String(value.state))
                ? value.state === "uploading" ? "waiting_file" : value.state as PendingUpload["state"]
                : "waiting_file";
            return [{ ...value, state } as PendingUpload];
        });
    }
    catch {
        return [];
    }
}

export function writePendingUploads(key: string, uploads: PendingUpload[]): void {
    try {
        browserStorage()?.setItem(key, JSON.stringify(uploads));
    }
    catch {
        // Browser storage can be unavailable or full. Upload state remains in memory.
    }
}

export function readWorkspaceLayoutPreferences(): WorkspaceLayoutPreferences {
    const read = (key: string, fallback: string) => {
        try {
            return browserStorage()?.getItem(key) ?? fallback;
        }
        catch {
            return fallback;
        }
    };
    const navigationRaw = read("agentmesh.nav.width", "");
    return {
        navigationClosed: read("agentmesh.nav.closed", "false") === "true",
        // 238 was the old default before aligning with the records list column; treat it as unset.
        navigationWidth: boundedNavigationWidth(navigationRaw === "238" ? "" : navigationRaw),
        filesWidth: boundedWidth(read("agentmesh.files.width", String(FILES_PANEL_DEFAULT_WIDTH))),
        previewWidth: boundedPreviewWidth(read("agentmesh.preview.width", String(FILE_PREVIEW_DEFAULT_WIDTH))),
    };
}

export function writeWorkspaceLayoutPreferences(preferences: WorkspaceLayoutPreferences): void {
    try {
        const storage = browserStorage();
        storage?.setItem("agentmesh.nav.closed", String(preferences.navigationClosed));
        if (preferences.navigationWidth === NAVIGATION_DEFAULT_WIDTH)
            storage?.removeItem("agentmesh.nav.width");
        else
            storage?.setItem("agentmesh.nav.width", String(preferences.navigationWidth));
        if (preferences.filesWidth === FILES_PANEL_DEFAULT_WIDTH)
            storage?.removeItem("agentmesh.files.width");
        else
            storage?.setItem("agentmesh.files.width", String(preferences.filesWidth));
        storage?.setItem("agentmesh.preview.width", String(preferences.previewWidth));
    }
    catch {
        // Layout preferences are optional and must not block the workspace.
    }
}


export function readWorkspaceFilePath(scopeKey: string): string | undefined {
    try {
        return typeof window === "undefined" ? undefined : window.sessionStorage.getItem(`agentmesh.file:${scopeKey}`) ?? undefined;
    }
    catch {
        return undefined;
    }
}

export function clearWorkspaceFilePath(scopeKey: string): void {
    try {
        if (typeof window !== "undefined")
            window.sessionStorage.removeItem(`agentmesh.file:${scopeKey}`);
    }
    catch {
        // Session-only selection is optional and must not block file browsing.
    }
}

export function writeWorkspaceFilePath(scopeKey: string, relativePath: string): void {
    try {
        if (typeof window !== "undefined")
            window.sessionStorage.setItem(`agentmesh.file:${scopeKey}`, relativePath);
    }
    catch {
        // Session-only selection is optional and must not block file browsing.
    }
}


export function clampFilesPanelWidth(value: number): number {
    return Number.isFinite(value) ? Math.max(FILES_PANEL_MIN_WIDTH, Math.min(FILES_PANEL_MAX_WIDTH, value)) : FILES_PANEL_DEFAULT_WIDTH;
}

export function clampNavigationWidth(value: number): number {
    return Number.isFinite(value) ? Math.max(NAVIGATION_MIN_WIDTH, Math.min(NAVIGATION_MAX_WIDTH, value)) : NAVIGATION_DEFAULT_WIDTH;
}

function boundedNavigationWidth(raw: string): number {
    const width = Number(raw);
    return raw.trim() ? clampNavigationWidth(width) : NAVIGATION_DEFAULT_WIDTH;
}

function boundedWidth(raw: string): number {
    const width = Number(raw);
    return raw.trim() ? clampFilesPanelWidth(width) : FILES_PANEL_DEFAULT_WIDTH;
}

export function clampFilePreviewWidth(value: number): number {
    return Number.isFinite(value) ? Math.max(FILE_PREVIEW_MIN_WIDTH, Math.min(FILE_PREVIEW_MAX_WIDTH, value)) : FILE_PREVIEW_DEFAULT_WIDTH;
}

export function clampActivityDetailWidth(value: number): number {
    return Number.isFinite(value) ? Math.max(ACTIVITY_DETAIL_MIN_WIDTH, Math.min(ACTIVITY_DETAIL_MAX_WIDTH, value)) : ACTIVITY_DETAIL_DEFAULT_WIDTH;
}

export function readActivityDetailWidth(): number {
    try {
        const raw = browserStorage()?.getItem("agentmesh.activity.detail.width");
        return raw?.trim() ? clampActivityDetailWidth(Number(raw)) : ACTIVITY_DETAIL_DEFAULT_WIDTH;
    }
    catch {
        return ACTIVITY_DETAIL_DEFAULT_WIDTH;
    }
}

export function writeActivityDetailWidth(value: number): void {
    try {
        browserStorage()?.setItem("agentmesh.activity.detail.width", String(clampActivityDetailWidth(value)));
    }
    catch {
        // Detail width is optional and must not block browsing records.
    }
}

export function clampActivityListWidth(value: number): number {
    return Number.isFinite(value) ? Math.max(ACTIVITY_LIST_MIN_WIDTH, Math.min(ACTIVITY_LIST_MAX_WIDTH, value)) : ACTIVITY_LIST_DEFAULT_WIDTH;
}
export function readActivityListWidth(): number {
    try {
        const raw = browserStorage()?.getItem("agentmesh.activity.list.width");
        return raw?.trim() ? clampActivityListWidth(Number(raw)) : ACTIVITY_LIST_DEFAULT_WIDTH;
    }
    catch {
        return ACTIVITY_LIST_DEFAULT_WIDTH;
    }
}
export function writeActivityListWidth(value: number): void {
    try {
        browserStorage()?.setItem("agentmesh.activity.list.width", String(clampActivityListWidth(value)));
    }
    catch {
    }
}

function boundedPreviewWidth(raw: string): number {
    const width = Number(raw);
    return raw.trim() ? clampFilePreviewWidth(width) : FILE_PREVIEW_DEFAULT_WIDTH;
}

export interface WorkspacePaneWidthState {
    navigationWidth: number;
    previewWidth: number;
    filesWidth: number;
}

export interface WorkspacePaneVisibility {
    navigation: boolean;
    preview: boolean;
    files: boolean;
}

/** Fit secondary panes around the conversation's minimum width without overlap. */
export function fitWorkspacePaneWidths(
    widths: WorkspacePaneWidthState,
    visible: WorkspacePaneVisibility,
    viewportWidth: number,
): WorkspacePaneWidthState {
    const values = {
        navigationWidth: visible.navigation ? clampNavigationWidth(widths.navigationWidth) : 0,
        previewWidth: visible.preview ? clampFilePreviewWidth(widths.previewWidth) : 0,
        filesWidth: visible.files ? clampFilesPanelWidth(widths.filesWidth) : 0,
    };
    const paneCount = Number(visible.navigation) + Number(visible.preview) + Number(visible.files);
    const required = values.navigationWidth + values.previewWidth + values.filesWidth + paneCount * WORKSPACE_RESIZER_WIDTH + WORKSPACE_CONVERSATION_MIN_WIDTH;
    let overflow = Math.max(0, required - Math.max(0, viewportWidth));
    if (!overflow)
        return values;
    const panes: Array<{ key: keyof WorkspacePaneWidthState; min: number; active: boolean }> = [
        { key: "previewWidth", min: FILE_PREVIEW_MIN_WIDTH, active: visible.preview },
        { key: "filesWidth", min: FILES_PANEL_MIN_WIDTH, active: visible.files },
        { key: "navigationWidth", min: NAVIGATION_MIN_WIDTH, active: visible.navigation },
    ];
    for (const pane of panes) {
        if (overflow <= 0 || !pane.active)
            continue;
        const reduction = Math.min(overflow, Math.max(0, values[pane.key] - pane.min));
        values[pane.key] -= reduction;
        overflow -= reduction;
    }
    return values;
}
