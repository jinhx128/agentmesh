import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Desktop bundles keep the runtime, app server and CLI in one tree. These helpers
 * resolve build artefacts from whichever tree the caller runs in: the packaged
 * dist-node build, or the repository's dist-node when the caller is TypeScript. */

function bundleRoot(metaUrl: string | URL): string {
  let directory = path.dirname(fileURLToPath(metaUrl));
  for (let depth = 0; depth < 10; depth += 1) {
    if (existsSync(path.join(directory, "dist-node"))) {
      return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  throw new Error(`AgentMesh bundle root not found from ${fileURLToPath(metaUrl)}`);
}

function bundledFile(metaUrl: string | URL, beside: string[], ...compiled: string[]): string {
  const sibling = fileURLToPath(new URL(beside.join("/"), metaUrl));
  return realpathSync(existsSync(sibling) ? sibling : path.join(bundleRoot(metaUrl), "dist-node", ...compiled));
}

/** The resident runtime service entrypoint that ships beside the app server. */
export function desktopRuntimeEntrypoint(metaUrl: string | URL): string {
  return bundledFile(metaUrl, [".", "runtime-entry.js"], "packages", "app-server", "src", "runtime-entry.js");
}

/** The CLI entrypoint that ships beside the app server. */
export function desktopBundledCliEntrypoint(metaUrl: string | URL): string {
  return bundledFile(metaUrl, ["..", "..", "cli", "src", "cli.js"], "packages", "cli", "src", "cli.js");
}

/** The Node runtime the desktop app was launched with (its bundled sidecar node). */
export function desktopNodeExecutable(): string {
  return process.execPath;
}
