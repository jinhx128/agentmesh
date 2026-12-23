/** Converts a local file URL into a workspace-relative preview path. Paths outside the selected root are refused. */
function normalizedWindowsDrive(value: string): string {
  return value.replace(/^\/?([A-Za-z]):\//, (_, drive: string) => `${drive.toUpperCase()}:/`);
}

export function workspaceRelativeFilePath(href: string, workspacePath: string): string | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost")) return null;
  let absolute: string;
  try { absolute = decodeURIComponent(url.pathname).replace(/\\/g, "/"); } catch { return null; }
  if (!absolute.startsWith("/")) absolute = `/${absolute}`;
  absolute = normalizedWindowsDrive(absolute);
  const trimmedRoot = workspacePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = normalizedWindowsDrive(/^[A-Za-z]:$/.test(trimmedRoot) ? `${trimmedRoot}/` : trimmedRoot);
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const windowsRoot = /^[A-Z]:\//.test(root);
  const matchesRoot = windowsRoot
    ? absolute.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
    : absolute.startsWith(prefix);
  const relative = root ? matchesRoot ? absolute.slice(prefix.length) : null : absolute.replace(/^\/+/, "");
  if (!relative || relative.split("/").some(part => !part || part === "." || part === "..")) return null;
  return relative;
}
