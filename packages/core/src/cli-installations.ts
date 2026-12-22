export interface CliInstallation {
  id: string;
  kind: "app" | "npm" | "unknown";
  path: string;
  version: string;
  active: boolean;
  managed: boolean;
  latest_version?: string;
  update_available?: boolean;
}

export interface CliInventory {
  installations: CliInstallation[];
  launcher_path: string;
  /** The path the new terminal resolves, independent of a possible forwarding target. */
  path?: string;
  path_issue?: string;
  launcher_blocked: boolean;
  path_shadowed: boolean;
  shell_verified: boolean;
  installed_version: string;
  latest_version: string;
  status: "missing" | "current" | "update_available" | "unknown";
  diagnostics: string[];
}

export type CliAction =
  | { action?: "install" }
  | { action: "switch" | "uninstall"; id: string }
  | { action: "update"; id: string; version: string };
