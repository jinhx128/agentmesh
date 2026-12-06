import { existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";

const SANDBOX = "/usr/bin/sandbox-exec";

export function writeBoundaryAvailable(): boolean {
  return process.platform === "darwin" && existsSync(SANDBOX);
}

function sandboxPath(value: string) {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f"\\]/.test(value)) throw new Error("NATIVE_BOUNDARY_PATH_INVALID");
  return JSON.stringify(value);
}

/** The real path of an existing directory, or of its nearest existing parent joined with the rest. */
function resolved(directory: string): string {
  try { return realpathSync(directory); } catch {
    const parent = path.dirname(directory);
    return parent === directory ? directory : path.join(resolved(parent), path.basename(directory));
  }
}

/**
 * A macOS sandbox that lets the CLI and every process it starts read and run anything and use the
 * network, but write only inside the given directories. The CLI's own tools and the shell commands
 * it runs are held to the same limit, which a CLI's own permission checks do not guarantee.
 */
const fixtureRoots = new Set<string>();
/**
 * In-process test fixtures run fake CLIs that record their calls under the fixture directory; this
 * lets those writes through. Only code running in the runtime process can call it.
 */
export function allowFixtureWrites(directory: string): () => void {
  const root = resolved(directory); fixtureRoots.add(root);
  return () => { fixtureRoots.delete(root); };
}

export function writeBoundaryProfile(writable: readonly string[]): string {
  const roots = [...new Set([...writable.map(resolved), ...fixtureRoots])];
  const allowed = [...roots.map(root => `(subpath ${sandboxPath(root)})`),
    '(literal "/dev/null")', '(literal "/dev/zero")', '(literal "/dev/dtracehelper")', '(regex #"^/dev/tty")', '(regex #"^/dev/fd/")', '(regex #"^/dev/ptmx")', '(regex #"^/dev/pty")'];
  return `(version 1)\n(allow default)\n(deny file-write* (require-not (require-any ${allowed.join(" ")})))`;
}

export function withWriteBoundary(launch: { command: string; args: string[] }, writable: readonly string[]) {
  if (!writeBoundaryAvailable()) throw new Error("NATIVE_BOUNDARY_UNAVAILABLE");
  for (const directory of writable) mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { command: SANDBOX, args: ["-p", writeBoundaryProfile(writable), launch.command, ...launch.args] };
}
