import { lstatSync, opendirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Launch Services includes the bundle and executable inode in this value. A
 * bundle replacement changes it even when the provider and its settings match. */
export function detachDesktopLaunchLabel(env: Record<string, string>) {
  const bundle = env.__CFBundleIdentifier;
  if (process.platform !== "darwin" || !["dev.agentmesh.studio", "dev.agentmesh.studio.workspaceclient.verified"].includes(bundle)) return;
  const prefix = `application.${bundle}.`, label = env.XPC_SERVICE_NAME;
  if (!label?.startsWith(prefix) || !/^\d+\.\d+$/.test(label.slice(prefix.length))) return;
  delete env.XPC_SERVICE_NAME;
  return { prefix, label };
}

/** Older bindings have only a digest. Reconstruct the old digest with current
 * settings and a launch label from a retained local installation. No executable
 * or configuration from the backup is loaded. */
export function matchesPreviousDesktopLaunch(launch: ReturnType<typeof detachDesktopLaunchLabel>, matches: (label: string) => boolean) {
  if (!launch) return false;
  if (matches(launch.label)) return true;
  const root = path.join(os.homedir(), '.local/share/agentmesh/app-backups');
  try {
    const dir = opendirSync(root);
    try {
      for (let i = 0; i < 512; i++) {
        const entry = dir.readSync();
        if (!entry) break;
        if (!entry.isDirectory()) continue;
        const bundle = path.join(root, entry.name, 'previous.bundle');
        try {
          const app = lstatSync(bundle, { bigint: true });
          if (!app.isDirectory()) continue;
          const binary = lstatSync(path.join(bundle, 'Contents/MacOS/agentmesh-studio-desktop'), { bigint: true });
          if (binary.isFile() && matches(`${launch.prefix}${app.ino}.${binary.ino}`)) return true;
        } catch { /* This backup may contain only frontend assets. */ }
      }
    } finally { dir.closeSync(); }
  } catch { /* Absence of a matching installation cannot authorize a resume. */ }
  return false;
}

/** A Finder launch has a small environment. An App reopened from a terminal can
 * inherit that terminal's provider credentials and a different PATH. Recreate
 * the Finder candidate only for a desktop App; the caller must verify its full
 * historical digest and use this same environment for the resumed provider. */
export function desktopGuiEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  if (process.platform !== "darwin" || !["dev.agentmesh.studio", "dev.agentmesh.studio.workspaceclient.verified"].includes(env.__CFBundleIdentifier ?? "")) return;
  const keys = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "SSH_AUTH_SOCK", "__CFBundleIdentifier", "__CF_USER_TEXT_ENCODING",
    "AGENTMESH_RUNTIME_DIRECTORY", "AGENTMESH_DOCK_CURSOR_FILE", "XPC_FLAGS", "OSLogRateLimit", "COMMAND_MODE", "XPC_SERVICE_NAME"];
  return { ...Object.fromEntries(keys.filter(key => env[key] !== undefined).map(key => [key, env[key]])), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
}
