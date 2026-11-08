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
    filesClosed: boolean;
    filesWidth: number;
}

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
            if (typeof value.key !== "string" || typeof value.requestId !== "string" || typeof value.name !== "string" || !Number.isSafeInteger(value.size) || !Number.isSafeInteger(value.offset) || typeof value.mimeType !== "string")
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
    return {
        navigationClosed: read("agentmesh.nav.closed", "false") === "true",
        filesClosed: read("agentmesh.files.closed", "false") === "true",
        filesWidth: Math.max(280, Math.min(600, Number(read("agentmesh.files.width", "330")))),
    };
}

export function writeWorkspaceLayoutPreferences(preferences: WorkspaceLayoutPreferences): void {
    try {
        const storage = browserStorage();
        storage?.setItem("agentmesh.nav.closed", String(preferences.navigationClosed));
        storage?.setItem("agentmesh.files.closed", String(preferences.filesClosed));
        storage?.setItem("agentmesh.files.width", String(preferences.filesWidth));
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

export function writeWorkspaceFilePath(scopeKey: string, relativePath: string): void {
    try {
        if (typeof window !== "undefined")
            window.sessionStorage.setItem(`agentmesh.file:${scopeKey}`, relativePath);
    }
    catch {
        // Session-only selection is optional and must not block file browsing.
    }
}
