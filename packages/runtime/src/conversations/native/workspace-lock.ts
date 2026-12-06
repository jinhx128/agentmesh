/**
 * Members that can write take a workspace in turn, so two of them never change the same files at
 * once. The lock is per working directory, at every level: a full-access member can also write
 * elsewhere, but waiting for writers in unrelated workspaces would only stall it. Read-only members
 * never wait.
 */
/** Who holds a workspace, as a waiting member is told; `waitingForPerson` while it waits on a confirmation. */
export interface WorkspaceWriter { label: string; waitingForPerson?: boolean }
interface Holder { root: string; writer: WorkspaceWriter }
const active = new Set<Holder>();
const waiters = new Set<() => void>();

/** Who holds this workspace right now, for telling a waiting member what it waits on. */
export function workspaceHolders(root: string): WorkspaceWriter[] {
  return [...active].filter(holder => holder.root === root).map(holder => holder.writer);
}

/** Waits until no other writer holds the workspace, then returns a release function.
 * `onWait` runs once when the workspace is busy, with who holds it. */
export async function acquireWorkspaceWrite(root: string, signal?: AbortSignal, writer: WorkspaceWriter = { label: "其他成员" },
  onWait?: (holders: WorkspaceWriter[]) => void): Promise<() => void> {
  let told = false;
  while ([...active].some(other => other.root === root)) {
    signal?.throwIfAborted();
    if (!told) { told = true; onWait?.(workspaceHolders(root)); }
    await new Promise<void>(resolve => {
      const wake = () => { waiters.delete(wake); signal?.removeEventListener("abort", wake); resolve(); };
      waiters.add(wake); signal?.addEventListener("abort", wake, { once: true });
    });
  }
  signal?.throwIfAborted();
  const holder: Holder = { root, writer };
  active.add(holder);
  let released = false;
  return () => {
    if (released) return; released = true;
    active.delete(holder);
    for (const wake of [...waiters]) wake();
  };
}

/** Writers currently holding a workspace; for tests and diagnostics. */
export function activeWorkspaceWriters(): number { return active.size; }
