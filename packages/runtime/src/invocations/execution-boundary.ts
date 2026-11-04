import { lstatSync, opendirSync, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";

export interface ExecutionBoundary {
  readonly target: string;
  readonly authorityPaths: readonly string[];
  assertCurrent(): void;
}

type Component = { requested: string; canonical: string; identity: string };
type BoundPath = { requested: string; canonical: string; identity: string; directory: boolean; components: Component[] };
const MAX_ENTRIES = 10000;
const MAX_DEPTH = 256;
const fail = (reason: string): never => { throw new Error(`execution boundary rejected: ${reason}`); };
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.mode & 0o170000n}`;
const observation = (stat: BigIntStats) => `${identity(stat)}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function checked<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith("execution boundary rejected:")) throw error;
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function components(requested: string): Component[] {
  const paths: string[] = [];
  let current = requested;
  for (;;) {
    if (paths.length > MAX_DEPTH) fail("path component depth limit exceeded");
    paths.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return paths.reverse().map(component => ({
    requested: component,
    canonical: realpathSync(component),
    identity: identity(lstatSync(component, { bigint: true })),
  }));
}

function bind(input: string, target: boolean): BoundPath {
  if (typeof input !== "string" || input.length === 0 || input.includes("\uFFFD") || input.includes("\0")) fail("invalid or ambiguous path");
  const requested = path.resolve(input);
  if (target && lstatSync(requested).isSymbolicLink()) fail("symbolic target root is unsupported");
  const canonical = realpathSync(requested);
  const stat = lstatSync(canonical, { bigint: true });
  if (target ? !stat.isDirectory() : (!stat.isDirectory() && !stat.isFile())) fail("target must be a directory and authorities must be regular files or directories");
  // Retain both spellings: a stable final inode does not imply that an ancestor
  // alias or directory remained unchanged.
  return { requested, canonical, identity: identity(stat), directory: stat.isDirectory(), components: [...components(requested), ...components(canonical)] };
}

function assertPath(bound: BoundPath): void {
  for (const component of bound.components) {
    if (identity(lstatSync(component.requested, { bigint: true })) !== component.identity || realpathSync(component.requested) !== component.canonical) fail(`path component identity changed: ${component.requested}`);
  }
  if (realpathSync(bound.requested) !== bound.canonical || identity(lstatSync(bound.canonical, { bigint: true })) !== bound.identity) fail(`path identity changed: ${bound.requested}`);
}

/** Capture an observational write boundary against explicit authority paths.
 * No authority tree or file content is read. Each assertion rescans the entire
 * target, including .agentmesh. Ordinary target edits are allowed; aliases and
 * changes to bound path identities are not. This is not an OS sandbox or lock:
 * callers must assert immediately before writes and supply all authority paths.
 * Git management entries are unsupported, including linked-worktree .git files.
 */
export function captureExecutionBoundary(options: { target: string; authorityPaths: readonly string[] }): ExecutionBoundary {
  return checked(() => {
    if (!Array.isArray(options.authorityPaths) || options.authorityPaths.length === 0) fail("at least one existing authority path is required");
    const target = bind(options.target, true);
    const authorities = options.authorityPaths.map(authority => bind(authority, false));
    const authorityIdentities = new Set(authorities.map(authority => authority.identity));
    for (const authority of authorities) {
      // realpath does not normalize case on every case-insensitive filesystem.
      // Ancestor identities also catch an authority spelled with another case.
      const authorityAncestor = authority.directory && target.components.some(component => component.identity === authority.identity);
      if (contains(target.canonical, authority.canonical) || (authority.directory && contains(authority.canonical, target.canonical)) || target.identity === authority.identity || authorityAncestor) fail(`target overlaps authority: ${authority.requested}`);
    }
    const assertPaths = () => {
      assertPath(target);
      for (const authority of authorities) assertPath(authority);
    };
    const assertCurrent = () => checked(() => {
      const deadline = performance.now() + 30000;
      let count = 0;
      const directories = new Set<string>();
      const checkTime = () => { if (performance.now() > deadline) fail("scan time limit exceeded"); };
      assertPaths();
      const walk = (directory: string, expected: BigIntStats, depth: number): void => {
        checkTime();
        if (depth > MAX_DEPTH) fail("directory depth limit exceeded");
        const before = lstatSync(directory, { bigint: true });
        if (!before.isDirectory() || before.isSymbolicLink() || observation(before) !== observation(expected) || realpathSync(directory) !== directory) fail(`directory changed or became symbolic: ${directory}`);
        const key = identity(before);
        if (authorityIdentities.has(key)) fail(`directory aliases authority: ${directory}`);
        if (directories.has(key)) fail(`repeated directory identity: ${directory}`);
        directories.add(key);
        const handle = opendirSync(directory);
        try {
          for (let item = handle.readSync(); item; item = handle.readSync()) {
            checkTime();
            if (++count > MAX_ENTRIES) fail("entry count limit exceeded");
            // A replacement character cannot certify lossless decoding. Reject
            // both undecodable bytes and the literal character conservatively.
            if (item.name.includes("\uFFFD")) fail("directory name is not certifiable UTF-8");
            if (item.name.toLowerCase() === ".git") fail("Git management entries are unsupported");
            const entry = path.join(directory, item.name);
            const stat = lstatSync(entry, { bigint: true });
            if (stat.isSymbolicLink()) fail(`symbolic link is unsupported: ${entry}`);
            if (authorityIdentities.has(identity(stat))) fail(`entry aliases authority: ${entry}`);
            if (stat.isDirectory()) walk(entry, stat, depth + 1);
            else if (stat.isFile()) {
              if (stat.nlink !== 1n) fail(`multiple hard links are unsupported: ${entry}`);
            } else fail(`special file is unsupported: ${entry}`);
            if (observation(lstatSync(entry, { bigint: true })) !== observation(stat)) fail(`entry changed during scan: ${entry}`);
          }
        } finally { handle.closeSync(); }
        if (observation(lstatSync(directory, { bigint: true })) !== observation(before)) fail(`directory changed during scan: ${directory}`);
      };
      walk(target.canonical, lstatSync(target.canonical, { bigint: true }), 0);
      assertPaths();
    });
    assertCurrent();
    return Object.freeze({ target: target.canonical, authorityPaths: Object.freeze(authorities.map(authority => authority.canonical)), assertCurrent });
  });
}
