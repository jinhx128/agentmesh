import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { publishStorageFile, readStorageFile, storageDirectory } from "../fs/transactions.js";
import { InvocationResourcePermits, type InvocationResourcePermit } from "./resource-permits.js";
import { captureWorkspaceSnapshot, WorkspaceSnapshotSchema } from "./workspace-snapshot.js";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Evidence = z.strictObject({ schemaVersion: z.literal(1), generation: Hash, snapshot: WorkspaceSnapshotSchema });
export const WorkspaceCheckpointSchema = Evidence.extend({ id: Hash });
export type WorkspaceCheckpoint = z.infer<typeof WorkspaceCheckpointSchema>;
type CaptureOptions = { timeoutMs?: number; signal?: AbortSignal; maxFiles?: number; maxBytes?: number };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Internal P7 primitive. Software delivery stays gated until execution and
 * acceptance are wired to this check. No file bodies or provider claims are
 * evidence: capture is performed by the runtime under a shared write permit. */
export class WorkspaceCheckpointService {
  readonly workspace: string;
  private readonly permits: InvocationResourcePermits;
  private readonly storageWorkspace: string;
  constructor(workspace: string, options: { permits?: InvocationResourcePermits; storageWorkspace?: string } = {}) {
    this.workspace = realpathSync(workspace);
    this.storageWorkspace = realpathSync(options.storageWorkspace ?? workspace);
    this.permits = options.permits ?? new InvocationResourcePermits();
  }
  private directory(create = false) { return storageDirectory(this.storageWorkspace, [".agentmesh", "workspace-checkpoints"], create); }
  read(id: string): WorkspaceCheckpoint {
    Hash.parse(id);
    const checkpoint = WorkspaceCheckpointSchema.parse(JSON.parse(readStorageFile(path.join(this.directory(), id + ".json")).toString("utf8")));
    const { id: actual, ...evidence } = checkpoint;
    if (actual !== id || hash(evidence) !== id || checkpoint.snapshot.root.path !== this.workspace) throw new Error("invalid checkpoint hash or workspace identity");
    return checkpoint;
  }
  async capture(options: CaptureOptions = {}): Promise<WorkspaceCheckpoint> {
    const permit = await this.permits.acquire([this.workspace], options);
    try { return this.captureHeld(permit, options); }
    finally { await permit.releaseUnspawned(); }
  }
  /** Trusted runtime may capture before/after a writer using its existing
   * permit; it is never acquired twice or released by this method. */
  captureHeld(permit: InvocationResourcePermit, options: CaptureOptions = {}): WorkspaceCheckpoint {
      if (!permit.resources.some(root => { const relative = path.relative(root, this.workspace); return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)); })) throw new Error("checkpoint workspace is not covered by the held permit");
      const directory = this.directory(true);
      const evidence = this.observe(permit, options);
      const checkpoint = { ...evidence, id: hash(evidence) };
      const file = path.join(directory, checkpoint.id + ".json");
      if (!publishStorageFile(file, JSON.stringify(checkpoint))) {
        if (JSON.stringify(this.read(checkpoint.id)) !== JSON.stringify(checkpoint)) throw new Error("checkpoint identity collision");
      }
      return checkpoint;
  }
  /** Verify and consume under the same permit. Releasing before
   * consumption would admit a new writer between validation and acceptance. */
  async withCurrent<T>(id: string, consume: (checkpoint: WorkspaceCheckpoint) => T | Promise<T>, options: CaptureOptions = {}): Promise<T> {
    const permit = await this.permits.acquire([this.workspace], options);
    try {
      const checkpoint = this.read(id), current = this.observe(permit, options);
      if (current.generation !== checkpoint.generation) throw new Error("workspace write generation changed; old review is invalid");
      if (current.snapshot.fingerprint !== checkpoint.snapshot.fingerprint) throw new Error("workspace drift detected; old review is invalid");
      const result = await consume(checkpoint);
      permit.assertCurrent();
      return result;
    } finally { await permit.releaseUnspawned(); }
  }
  assertCurrentHeld(id: string, permit: InvocationResourcePermit): WorkspaceCheckpoint {
    const expected = this.read(id), current = this.captureHeld(permit);
    if (expected.id !== current.id) throw new Error("workspace checkpoint changed; old verification is invalid");
    return expected;
  }
  private observe(permit: InvocationResourcePermit, options: CaptureOptions) {
    options.signal?.throwIfAborted();
    const generation = permit.checkpointToken();
    const snapshot = captureWorkspaceSnapshot(this.workspace, options);
    options.signal?.throwIfAborted();
    if (permit.checkpointToken() !== generation) throw new Error("workspace write generation changed during capture");
    return Evidence.parse({ schemaVersion: 1, generation, snapshot });
  }
}
