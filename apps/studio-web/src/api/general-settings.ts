import type { StudioApiClient } from "./client.js";

export type GeneralPermissionMode = "read-only" | "workspace-write" | "approve-write" | "full-access";

export interface StudioGeneralSettings {
  defaultReplyFolded: boolean;
  defaultPermissionMode: GeneralPermissionMode;
  rebindOnRouteChange: boolean;
  requestDurationMs: number;
}

export type StudioGeneralSettingsUpdate = Partial<StudioGeneralSettings>;

export const DEFAULT_STUDIO_GENERAL_SETTINGS: StudioGeneralSettings = {
  defaultReplyFolded: true,
  defaultPermissionMode: "workspace-write",
  rebindOnRouteChange: false,
  requestDurationMs: 1800000,
};

const REQUEST_DURATIONS = [300000, 600000, 900000, 1800000];
const PERMISSION_MODES: GeneralPermissionMode[] = ["read-only", "workspace-write", "approve-write", "full-access"];

let cached: StudioGeneralSettings = { ...DEFAULT_STUDIO_GENERAL_SETTINGS };
const listeners = new Set<() => void>();
let loadSequence = 0;
let mutationEpoch = 0;
let pendingWrites = 0;

export function cachedGeneralSettings(): StudioGeneralSettings {
  return cached;
}

export function subscribeGeneralSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(settings: StudioGeneralSettings): StudioGeneralSettings {
  cached = settings;
  for (const listener of listeners) listener();
  return settings;
}

export async function loadStudioGeneralSettings(client: StudioApiClient): Promise<StudioGeneralSettings> {
  const sequence = ++loadSequence;
  const epoch = mutationEpoch;
  const payload = await client.getJson<unknown>("/api/v1/settings/general");
  const parsed = parseGeneralSettings(payload);
  if (sequence !== loadSequence || epoch !== mutationEpoch || pendingWrites > 0) return cached;
  return publish(parsed);
}

export async function updateStudioGeneralSettings(
  client: StudioApiClient,
  patch: StudioGeneralSettingsUpdate,
): Promise<StudioGeneralSettings> {
  const epoch = ++mutationEpoch;
  pendingWrites++;
  try {
    const payload = await client.putJson<unknown>("/api/v1/settings/general", patch);
    const parsed = parseGeneralSettings(payload);
    if (epoch !== mutationEpoch) return cached;
    return publish(parsed);
  } finally {
    pendingWrites--;
  }
}

export function parseGeneralSettings(value: unknown): StudioGeneralSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("通用设置响应无效。");
  }
  const record = value as Record<string, unknown>;
  const defaultReplyFolded = record.defaultReplyFolded;
  const defaultPermissionMode = record.defaultPermissionMode;
  const rebindOnRouteChange = record.rebindOnRouteChange;
  const requestDurationMs = record.requestDurationMs;
  if (typeof defaultReplyFolded !== "boolean"
    || typeof rebindOnRouteChange !== "boolean"
    || typeof defaultPermissionMode !== "string"
    || !PERMISSION_MODES.includes(defaultPermissionMode as GeneralPermissionMode)
    || typeof requestDurationMs !== "number"
    || !REQUEST_DURATIONS.includes(requestDurationMs)) {
    throw new Error("通用设置响应无效。");
  }
  return {
    defaultReplyFolded,
    defaultPermissionMode: defaultPermissionMode as GeneralPermissionMode,
    rebindOnRouteChange,
    requestDurationMs,
  };
}
