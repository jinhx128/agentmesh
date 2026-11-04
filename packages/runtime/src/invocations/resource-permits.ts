import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { publishRoomFile, readRoomFile, replaceRoomFile, roomDirectory, roomProcessOwner, roomProcessOwnerIsLive, syncRoomDirectory, withRoomTransaction, writeRoomFile } from "../rooms/transactions.js";
import { invocationProcessGroupGone } from "./process.js";

const Owner = z.strictObject({ pid: z.number().int().positive(), host: z.string().min(1), start: z.string().nullable() });
const Resource = z.strictObject({ path: z.string().min(1), dev: z.number().int(), ino: z.number().int() });
const Claim = z.strictObject({
  schemaVersion: z.literal(1), id: z.uuid(), owner: Owner, resources: z.array(Resource).min(1).max(32),
  createdAt: z.iso.datetime(), phase: z.enum(["reserved", "starting", "running", "releasing"]), process: Owner.nullable(),
}).refine(c => (["running", "releasing"].includes(c.phase)) === (c.process !== null));
type Claim = z.infer<typeof Claim>;
type Resource = z.infer<typeof Resource>;
const Generations = z.strictObject({ schemaVersion: z.literal(1), epoch: z.uuid(), writes: z.array(z.strictObject({ id: z.uuid(), resources: z.array(Resource).min(1).max(32) })).max(4096) });
function identity(directory: string): Resource {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("invocation resource directory changed");
  return { path: directory, dev: stat.dev, ino: stat.ino };
}
function same(a: Resource, b: Resource) { return a.path === b.path && a.dev === b.dev && a.ino === b.ino; }
function contains(parent: string, child: string) { const relative = path.relative(parent, child); return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)); }
function overlap(a: Resource, b: Resource) { return (a.dev === b.dev && a.ino === b.ino) || contains(a.path, b.path) || contains(b.path, a.path); }
function assertResources(resources: Resource[]) {
  for (const resource of resources) {
    try { if (!path.isAbsolute(resource.path) || !same(resource, identity(resource.path)) || realpathSync(resource.path) !== resource.path) throw new Error(); }
    catch { throw new Error("invocation resource directory changed; reconcile its existing permit before continuing"); }
  }
}
export interface InvocationResourcePermit {
  readonly id: string;
  readonly resources: readonly string[];
  assertCurrent(): void;
  /** Only while no provider can still write: bind review evidence to this value. */
  checkpointToken(): string;
  /** Runtime output writes must advance this before their first side effect. */
  markWriteAttempt(): Promise<void>;
  prepareSpawn(): Promise<void>;
  /** Only a detached process-group leader from the trusted runtime may bind. */
  bindProcess(pid: number): Promise<void>;
  /** Caller must know spawn never occurred; unavailable after bindProcess. */
  releaseUnspawned(): Promise<void>;
  /** Trusted launcher knows this PID even if its durable bind failed. */
  releaseStoppedUnbound(pid: number): Promise<boolean>;
  /** Call after protected output/checkpoint finalization, not just leader exit. */
  releaseExited(): Promise<boolean>;
}

/** Same-host cooperative directory permits, not an OS sandbox. All declared
 * write roots are acquired in one short transaction, never held transactionally
 * while waiting for providers. No TTL can evict a live or unknown writer. */
export class InvocationResourcePermits {
  readonly directory: string;
  private readonly root: Resource;
  private readonly claims: Resource;
  constructor(options: { directory?: string } = {}) {
    this.directory = options.directory ? realpathSync(options.directory) : roomDirectory(realpathSync(os.homedir()), [".local", "share", "agentmesh", "invocation-permits"], true);
    this.root = identity(this.directory);
    this.claims = identity(roomDirectory(this.directory, ["claims"], true));
  }

  async acquire(resources: string[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<InvocationResourcePermit> {
    if (process.platform === "win32") throw new Error("invocation resource process groups are not verified on Windows");
    const timeoutMs = options.timeoutMs ?? 30000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || resources.length < 1 || resources.length > 32) throw new Error("invalid invocation resource permit request");
    const original = [...new Set(resources.map(p => path.resolve(p)))];
    const aliases = original.map(requested => ({ requested, resource: identity(realpathSync(requested)) }));
    const canonical = [...new Map(aliases.map(({ resource }) => [resource.path, resource] as const)).values()];
    // Keep every declared identity, even when a parent already covers its path.
    // A child can be moved outside that parent while a provider still uses it.
    const scope = canonical;
    const claim: Claim = { schemaVersion: 1, id: randomUUID(), owner: roomProcessOwner(), resources: scope, phase: "reserved", process: null, createdAt: new Date().toISOString() };
    const deadline = performance.now() + timeoutMs;
    let waitMs = 25;
    const checkDeadline = () => { if (timeoutMs > 0 && performance.now() >= deadline) throw new Error("invocation resource is busy; acquisition deadline exceeded"); };
    const checkResources = () => {
      assertResources(canonical);
      for (const { requested, resource } of aliases) {
        // Preserve aliases too: a changed symlink cannot retarget an acquired scope.
        if (realpathSync(requested) !== resource.path) throw new Error("invocation resource directory changed");
      }
    };
    while (true) {
      options.signal?.throwIfAborted();
      checkDeadline();
      const acquired = await this.mutate(() => {
        options.signal?.throwIfAborted(); checkDeadline(); checkResources();
        const claims = this.readClaims();
        let blocked = false;
        for (const existing of claims) {
          const live = roomProcessOwnerIsLive(existing.owner);
          if ((!live && existing.phase === "reserved") || ((!live || existing.phase === "releasing") && existing.process?.host === os.hostname() && invocationProcessGroupGone(existing.process.pid))) {
            this.remove(existing.id); continue;
          }
          try { assertResources(existing.resources); }
          catch (error) { throw new Error(`${String(error)}; claim=${existing.id}; phase=${existing.phase}; owner=${existing.owner.pid}; resources=${JSON.stringify(existing.resources.map(resource => resource.path))}; see docs/diagnostics/invocation-permit-recovery.md`); }
          if (existing.resources.some(a => scope.some(b => overlap(a, b)))) {
            // A provider may call the CLI, but that cannot delegate its live
            // write permit. Reject instead of waiting for the parent that waits
            // for us. This hint only denies; it never grants or releases access.
            if ((process.env.AGENTMESH_PARENT_RESOURCE_PERMIT ?? "").split(",").includes(existing.id)) throw new Error("nested invocation overlaps an ancestor resource; finish the parent before dispatching a child");
            blocked = true;
          }
        }
        if (blocked) return false;
        checkDeadline();
        if (claims.length >= 1024) throw new Error("invocation permit registry requires reconciliation");
        this.generations(true);
        if (!publishRoomFile(this.file(claim.id), JSON.stringify(claim))) throw new Error("invocation permit identity collision");
        return true;
      }, timeoutMs === 0 ? 5000 : Math.max(50, Math.min(5000, deadline - performance.now())));
      if (acquired) return this.handle(claim, checkResources);
      if (performance.now() >= deadline) throw new Error("invocation resource is busy; existing execution must finish or be reconciled");
      await delay(Math.min(waitMs, Math.max(1, deadline - performance.now())), undefined, { signal: options.signal });
      waitMs = Math.min(waitMs * 2, 1000);
    }
  }

  private assertRegistry() {
    try { if (!same(this.root, identity(this.directory)) || !same(this.claims, identity(this.claims.path)) || realpathSync(this.directory) !== this.directory) throw new Error(); }
    catch { throw new Error("invocation permit registry directory changed"); }
  }
  private async mutate<T>(operation: () => T, timeoutMs = 5000): Promise<T> {
    this.assertRegistry();
    return withRoomTransaction(this.directory, () => { this.assertRegistry(); const result = operation(); this.assertRegistry(); return result; }, timeoutMs);
  }
  private file(id: string) { return path.join(this.claims.path, `${id}.json`); }
  private read(id: string): Claim {
    try {
      const claim = Claim.parse(JSON.parse(readRoomFile(this.file(id)).toString("utf8")));
      if (claim.id !== id) throw new Error();
      return claim;
    } catch { throw new Error("invalid invocation permit record; explicit reconciliation required"); }
  }
  private readClaims() {
    return readdirSync(this.claims.path).filter(name => name.endsWith(".json")).map(name => {
      const id = name.slice(0, -5);
      if (!z.uuid().safeParse(id).success) throw new Error("invalid invocation permit filename");
      return this.read(id);
    });
  }
  private update(claim: Claim) {
    const temporary = path.join(this.claims.path, `.update-${randomUUID()}`);
    writeRoomFile(temporary, JSON.stringify(Claim.parse(claim)));
    try { replaceRoomFile(temporary, this.file(claim.id)); }
    catch (error) { try { unlinkSync(temporary); } catch {} throw error; }
  }
  private remove(id: string) { unlinkSync(this.file(id)); syncRoomDirectory(this.claims.path); }
  private generations(create = false): z.infer<typeof Generations> {
    const file = path.join(this.directory, "write-generations.json");
    try { return Generations.parse(JSON.parse(readRoomFile(file).toString("utf8"))); }
    catch (error) {
      if (create && (error as NodeJS.ErrnoException).code === "ENOENT") {
        const initial = { schemaVersion: 1 as const, epoch: randomUUID(), writes: [] };
        publishRoomFile(file, JSON.stringify(initial)); return this.generations();
      }
      throw new Error("invalid invocation write generations; checkpoint validity is unknown", { cause: error });
    }
  }
  private recordWrite(resources: Resource[]) {
    const prior = this.generations();
    // A bounded journal rollover invalidates all older checkpoints. It must
    // never silently forget a write and make old acceptance valid again.
    const next = prior.writes.length >= 4096 ? { schemaVersion: 1 as const, epoch: randomUUID(), writes: [] as z.infer<typeof Generations>["writes"] } : prior;
    next.writes.push({ id: randomUUID(), resources });
    const temporary = path.join(this.directory, `.generations-${randomUUID()}`);
    writeRoomFile(temporary, JSON.stringify(next));
    try { replaceRoomFile(temporary, path.join(this.directory, "write-generations.json")); }
    catch (error) { try { unlinkSync(temporary); } catch {} throw error; }
  }
  private handle(initial: Claim, checkResources: () => void): InvocationResourcePermit {
    let released = false;
    const owned = () => {
      const current = this.read(initial.id);
      if (JSON.stringify(current.owner) !== JSON.stringify(initial.owner) || JSON.stringify(current.resources) !== JSON.stringify(initial.resources)) throw new Error("invocation permit ownership changed");
      return current;
    };
    const quiescent = () => {
      this.assertRegistry();
      if (released) throw new Error("invocation permit was released");
      checkResources(); const current = owned();
      if (current.phase !== "reserved" && !(current.process?.host === os.hostname() && invocationProcessGroupGone(current.process.pid))) throw new Error("invocation checkpoint requires a quiescent resource; process state is unknown or running");
      return current;
    };
    return {
      id: initial.id, resources: Object.freeze(initial.resources.map(r => r.path)),
      assertCurrent: () => { this.assertRegistry(); if (released) throw new Error("invocation permit was released"); checkResources(); owned(); },
      checkpointToken: () => {
        const current = quiescent(), history = this.generations();
        const writes = history.writes.filter(write => write.resources.some(a => current.resources.some(b => overlap(a, b)))).map(write => write.id);
        return createHash("sha256").update(JSON.stringify({ epoch: history.epoch, resources: current.resources, writes })).digest("hex");
      },
      markWriteAttempt: () => this.mutate(() => { const current = quiescent(); this.recordWrite(current.resources); }),
      prepareSpawn: () => this.mutate(() => {
        if (released) throw new Error("invocation permit was released");
        checkResources(); const current = owned();
        if (current.phase !== "reserved") throw new Error("invocation permit already prepared for spawn");
        this.recordWrite(current.resources);
        this.update({ ...current, phase: "starting" });
      }),
      bindProcess: pid => this.mutate(() => {
        if (released || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid invocation process binding");
        const current = owned();
        if (current.phase !== "starting") throw new Error("invocation permit is not awaiting process binding");
        this.update({ ...current, phase: "running", process: roomProcessOwner(pid) });
      }),
      releaseUnspawned: () => this.mutate(() => {
        if (released) return;
        const current = owned();
        if (current.phase === "running" || current.phase === "releasing") throw new Error("invocation permit already bound to spawned process");
        this.remove(current.id); released = true;
      }),
      releaseStoppedUnbound: pid => this.mutate(() => {
        if (released) return true;
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid invocation process binding");
        const current = owned();
        if (current.phase !== "starting" && !(current.process?.pid === pid && current.process.host === os.hostname())) throw new Error("invocation permit is not awaiting process binding");
        if (!invocationProcessGroupGone(pid)) return false;
        this.remove(current.id); released = true; return true;
      }),
      releaseExited: () => this.mutate(() => {
        if (released) return true;
        // Another acquire may already have retired an explicitly releasing
        // claim after a late group exit.
        try { readRoomFile(this.file(initial.id)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { released = true; return true; } throw error; }
        const current = owned();
        if (current.phase !== "running" && current.phase !== "releasing") throw new Error("invocation process exit is unknown");
        if (current.phase !== "releasing") this.update({ ...current, phase: "releasing" });
        if (current.process!.host !== os.hostname() || !invocationProcessGroupGone(current.process!.pid)) return false;
        this.remove(current.id); released = true; return true;
      }),
    };
  }
}
