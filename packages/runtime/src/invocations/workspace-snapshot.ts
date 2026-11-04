import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { z } from "zod";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Entry = z.discriminatedUnion("kind", [
  z.strictObject({ path: z.string().min(1), kind: z.literal("directory"), mode: z.number().int().nonnegative() }),
  z.strictObject({ path: z.string().min(1), kind: z.literal("file"), mode: z.number().int().nonnegative(), hash: Hash, bytes: z.number().int().nonnegative() }),
]);
export const WorkspaceSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  root: z.strictObject({ path: z.string().min(1), dev: z.number().int(), ino: z.number().int() }),
  scope: z.strictObject({ excludes: z.tuple([z.literal(".agentmesh"), z.literal(".git")]), includesIgnored: z.literal(true), includesUntracked: z.literal(true) }),
  entries: z.array(Entry),
  git: z.strictObject({ head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(), statusHash: Hash, stagedDiffHash: Hash, unstagedDiffHash: Hash }).nullable(),
  fingerprint: Hash,
});
export type WorkspaceSnapshot = z.infer<typeof WorkspaceSnapshotSchema>;
const scope = { excludes: [".agentmesh", ".git"] as [".agentmesh", ".git"], includesIgnored: true as const, includesUntracked: true as const };
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fail = (reason: string): never => { throw new Error(`workspace snapshot incomplete: ${reason}`); };
function metadata(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.nlink, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
}
function optionalStat(file: string) {
  try { return lstatSync(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** A conservative observation, not a filesystem lock. Callers must still hold
 * their write permit through capture and invalidate acceptance after side effects.
 * Root runtime metadata is excluded; ignored and untracked workspace files are
 * included. Any unsupported or unstable entry makes the entire capture fail. */
export function captureWorkspaceSnapshot(root: string, options: { maxFiles?: number; maxBytes?: number } = {}): WorkspaceSnapshot {
  const maxFiles = options.maxFiles ?? 10000;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  if (![maxFiles, maxBytes].every(n => Number.isSafeInteger(n) && n >= 0)) fail("invalid limit options");
  const requested = path.resolve(root);
  const deadline = performance.now() + 30000;
  const checkTime = () => { if (performance.now() > deadline) fail("collection time limit exceeded"); };
  try {
    if (lstatSync(requested).isSymbolicLink()) fail("symbolic root is unsupported");
    const canonical = realpathSync(requested);
    const initialRoot = lstatSync(canonical, { bigint: true });
    if (!initialRoot.isDirectory() || initialRoot.isSymbolicLink()) fail("root is not a regular directory");
    const identity = { path: canonical, dev: Number(initialRoot.dev), ino: Number(initialRoot.ino) };
    const assertRoot = () => {
      checkTime();
      const current = lstatSync(requested, { bigint: true });
      if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== initialRoot.dev || current.ino !== initialRoot.ino || realpathSync(requested) !== canonical) fail("root identity changed");
    };
    // Discover an enclosing repository explicitly, rather than silently treating
    // a child directory as the repository's whole evidence scope.
    const repositoryMarker = () => {
      let directory = canonical;
      for (let depth = 0; depth <= 256; depth++) {
        checkTime();
        const marker = optionalStat(path.join(directory, ".git"));
        if (marker) {
          if (marker.isSymbolicLink() || (!marker.isFile() && !marker.isDirectory())) fail("unsupported Git management entry");
          return true;
        }
        const parent = path.dirname(directory);
        if (parent === directory) return false;
        directory = parent;
      }
      return fail("ancestor depth limit exceeded");
    };
    const gitCommand = (args: string[], allowedStatuses: number[] = [0]) => {
      assertRoot();
      const result = spawnSync("git", ["--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.hooksPath=/dev/null", "-C", canonical, ...args], {
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "0" },
        timeout: Math.max(1, Math.min(5000, deadline - performance.now())), maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
      assertRoot();
      if (result.error || result.signal || result.status === null || !allowedStatuses.includes(result.status)) fail(`Git command failed or exceeded limits (${args[0]}): ${result.error?.message ?? `exit ${result.status}`}`);
      return { status: result.status, stdout: result.stdout };
    };
    const captureGit = (): WorkspaceSnapshot["git"] => {
      if (!repositoryMarker()) {
        // Bare repositories have no worktree to bind to this collector's scope.
        if (optionalStat(path.join(canonical, "HEAD")) && optionalStat(path.join(canonical, "objects")) && optionalStat(path.join(canonical, "config"))) fail("bare Git repository scope is unsupported");
        return null;
      }
      const top = gitCommand(["rev-parse", "--show-toplevel"]).stdout.toString("utf8").trimEnd();
      if (realpathSync(top) !== canonical) fail("root scope is a subtree of an outer Git repository");
      // Even status/diff may run a clean/process filter. Reject such repository
      // configuration before examining worktree contents with Git.
      if (gitCommand(["config", "--null", "--get-regexp", "^filter\\."], [0, 1]).stdout.length) fail("Git filters are unsupported for read-only snapshots");
      const revision = gitCommand(["rev-parse", "--verify", "--quiet", "HEAD"], [0, 1]);
      let head: string | null = revision.stdout.toString("utf8").trim();
      if (revision.status === 1) {
        const symbolic = gitCommand(["symbolic-ref", "--quiet", "HEAD"]).stdout.toString("utf8").trim();
        if (!symbolic.startsWith("refs/heads/") || gitCommand(["show-ref", "--verify", "--quiet", symbolic], [0, 1]).status !== 1) fail("Git HEAD is invalid rather than unborn");
        head = null;
      } else if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) fail("invalid Git HEAD");
      const paths = ["--", ".", ":(top,exclude,literal).agentmesh"];
      const statusHash = digest(gitCommand(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", ...paths]).stdout);
      const diff = ["--binary", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
      const stagedDiffHash = digest(gitCommand(["diff", "--cached", ...diff, ...paths]).stdout);
      const unstagedDiffHash = digest(gitCommand(["diff", ...diff, ...paths]).stdout);
      return { head, statusHash, stagedDiffHash, unstagedDiffHash };
    };
    const scan = () => {
      assertRoot();
      const entries: WorkspaceSnapshot["entries"] = [];
      const observations: string[] = [];
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let bytes = 0;
      const walk = (directory: string, relative: string, depth: number) => {
        checkTime(); assertRoot();
        if (depth > 256) fail("directory depth limit exceeded");
        const before = lstatSync(directory, { bigint: true });
        if (!before.isDirectory() || before.isSymbolicLink()) fail("directory identity changed or became symbolic");
        const handle = opendirSync(directory);
        try {
          for (let item = handle.readSync(); item; item = handle.readSync()) {
            checkTime();
            // Node decodes directory names as UTF-8. A replacement character
            // could alias a different raw-byte name, so never certify it.
            if (item.name.includes("\uFFFD")) fail("directory name cannot be certified as lossless UTF-8");
            if (relative === "" && scope.excludes.some(name => name === item.name)) continue;
            if (item.name === ".git") fail("nested Git management entry is unsupported");
            if (entries.length >= maxFiles) fail("file count limit exceeded");
            const name = relative ? `${relative}/${item.name}` : item.name;
            const file = path.join(directory, item.name);
            const stat = lstatSync(file, { bigint: true });
            if (stat.isSymbolicLink()) fail(`symbolic link is unsupported: ${name}`);
            const mode = Number(stat.mode & 0o7777n);
            if (stat.isDirectory()) {
              entries.push({ path: name, kind: "directory", mode });
              walk(file, name, depth + 1);
              if (metadata(stat) !== metadata(lstatSync(file, { bigint: true }))) fail(`directory changed: ${name}`);
            } else if (stat.isFile()) {
              if (stat.nlink !== 1n) fail(`multiple hard links are unsupported: ${name}`);
              if (stat.size > BigInt(maxBytes - bytes)) fail("byte limit exceeded");
              // NONBLOCK prevents a raced FIFO from blocking; NOFOLLOW rejects a
              // last-component symlink introduced between lstat and open.
              if (constants.O_NOFOLLOW === undefined || constants.O_NONBLOCK === undefined) fail("platform cannot safely open workspace entries");
              const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
              const hash = createHash("sha256"); let count = 0;
              try {
                const opened = fstatSync(fd, { bigint: true });
                if (!opened.isFile() || metadata(opened) !== metadata(stat)) fail(`file changed before read: ${name}`);
                while (true) {
                  checkTime();
                  const read = readSync(fd, buffer, 0, Math.min(buffer.length, maxBytes - bytes + 1), null);
                  if (read === 0) break;
                  bytes += read; count += read;
                  if (bytes > maxBytes) fail("byte limit exceeded during read");
                  hash.update(buffer.subarray(0, read));
                }
                if (BigInt(count) !== stat.size || metadata(fstatSync(fd, { bigint: true })) !== metadata(stat) || metadata(lstatSync(file, { bigint: true })) !== metadata(stat)) fail(`file changed during read: ${name}`);
              } finally { closeSync(fd); }
              entries.push({ path: name, kind: "file", mode, hash: hash.digest("hex"), bytes: count });
              observations.push(`${name}\0${metadata(stat)}`);
            } else fail(`special file is unsupported: ${name}`);
          }
        } finally { handle.closeSync(); }
        const after = lstatSync(directory, { bigint: true });
        if (metadata(before) !== metadata(after)) fail(`directory changed: ${relative || "."}`);
        observations.push(`${relative}\0${metadata(after)}`);
        assertRoot();
      };
      const gitBefore = captureGit();
      walk(canonical, "", 0);
      const git = captureGit();
      if (JSON.stringify(gitBefore) !== JSON.stringify(git)) fail("Git evidence changed during collection");
      entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      observations.sort();
      const evidence = { schemaVersion: 1 as const, root: identity, scope, entries, git };
      return { snapshot: { ...evidence, fingerprint: digest(JSON.stringify(evidence)) }, observations: JSON.stringify(observations) };
    };
    const first = scan(); const second = scan();
    if (first.snapshot.fingerprint !== second.snapshot.fingerprint || first.observations !== second.observations) fail("workspace changed between complete collections");
    assertRoot();
    return WorkspaceSnapshotSchema.parse(second.snapshot);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("workspace snapshot incomplete:")) throw error;
    return fail(error instanceof Error ? error.message : String(error));
  }
}
