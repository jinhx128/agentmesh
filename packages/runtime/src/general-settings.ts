import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_REQUEST_DURATION_MS } from "@agentmesh/core";
import { agentMeshDataPath } from "./home.js";

export const GENERAL_SETTINGS_SCHEMA_VERSION = 1 as const;
export const REQUEST_DURATION_OPTIONS = [300000, 600000, 900000, 1800000] as const;

export const GeneralPermissionModeSchema = z.enum([
  "read-only",
  "workspace-write",
  "approve-write",
  "full-access",
]);
export type GeneralPermissionMode = z.infer<typeof GeneralPermissionModeSchema>;

export type GeneralRequestDurationMs = typeof REQUEST_DURATION_OPTIONS[number];

export interface GeneralSettings {
  defaultReplyFolded: boolean;
  defaultPermissionMode: GeneralPermissionMode;
  rebindOnRouteChange: boolean;
  requestDurationMs: GeneralRequestDurationMs;
}

export const DEFAULT_GENERAL_SETTINGS: GeneralSettings = Object.freeze({
  defaultReplyFolded: true,
  defaultPermissionMode: "workspace-write",
  rebindOnRouteChange: false,
  requestDurationMs: DEFAULT_REQUEST_DURATION_MS as GeneralRequestDurationMs,
});

const RequestDurationSchema = z.union([
  z.literal(300000),
  z.literal(600000),
  z.literal(900000),
  z.literal(1800000),
]);

const StoredGeneralSettingsSchema = z.strictObject({
  schemaVersion: z.literal(GENERAL_SETTINGS_SCHEMA_VERSION),
  defaultReplyFolded: z.boolean(),
  defaultPermissionMode: GeneralPermissionModeSchema,
  rebindOnRouteChange: z.boolean(),
  requestDurationMs: RequestDurationSchema,
});

export const GeneralSettingsUpdateSchema = z.strictObject({
  defaultReplyFolded: z.boolean().optional(),
  defaultPermissionMode: GeneralPermissionModeSchema.optional(),
  rebindOnRouteChange: z.boolean().optional(),
  requestDurationMs: RequestDurationSchema.optional(),
});
export type GeneralSettingsUpdate = z.infer<typeof GeneralSettingsUpdateSchema>;

export function defaultGeneralSettingsPath(): string {
  return agentMeshDataPath("general-settings.json");
}

/** Authority roots keep their settings beside client-v1 so isolated runtimes stay self-contained. */
export function generalSettingsPathForRoot(authorityRoot: string): string {
  return path.join(path.dirname(path.resolve(authorityRoot)), "general-settings.json");
}

export class GeneralSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeneralSettingsError";
  }
}

export function readGeneralSettings(file = defaultGeneralSettingsPath()): GeneralSettings {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULT_GENERAL_SETTINGS };
    throw new GeneralSettingsError(`通用设置文件无法读取：${error instanceof Error ? error.message : String(error)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new GeneralSettingsError("通用设置文件不是有效的 JSON；原文件已保留，未应用默认值。");
  }
  const parsed = StoredGeneralSettingsSchema.safeParse(value);
  if (!parsed.success) {
    throw new GeneralSettingsError("通用设置文件内容无效或版本不受支持；原文件已保留，未应用默认值。");
  }
  const { defaultReplyFolded, defaultPermissionMode, rebindOnRouteChange, requestDurationMs } = parsed.data;
  return { defaultReplyFolded, defaultPermissionMode, rebindOnRouteChange, requestDurationMs };
}

export function updateGeneralSettings(
  patch: GeneralSettingsUpdate,
  file = defaultGeneralSettingsPath(),
): GeneralSettings {
  const validated = GeneralSettingsUpdateSchema.parse(patch);
  const next: GeneralSettings = { ...readGeneralSettings(file), ...validated };
  const stored = { schemaVersion: GENERAL_SETTINGS_SCHEMA_VERSION, ...next };
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(stored, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    if (existsSync(temp)) rmSync(temp, { force: true });
    throw error;
  }
  return next;
}

/** The permission pair a new conversation starts with when the caller does not choose one. */
export function defaultConversationPermission(settings = readGeneralSettings()): {
  permissionMode: "read-only" | "workspace-write" | "full-access";
  confirmChanges: boolean;
} {
  return {
    permissionMode: settings.defaultPermissionMode === "approve-write"
      ? "full-access"
      : settings.defaultPermissionMode,
    confirmChanges: settings.defaultPermissionMode === "approve-write",
  };
}
