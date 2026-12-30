import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { agentMeshHome } from "../home.js";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { publishStorageFile, readStorageFile, replaceStorageFile, storageDirectory, processOwner, processOwnerIsLive, syncStorageDirectory, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";
import { invocationProcessGroupGone } from "./process.js";

const Owner = z.strictObject({ pid: z.number().int().positive(), host: z.string().min(1), start: z.string().nullable() });
const Resource = z.strictObject({ path: z.string().min(1), dev: z.number().int(), ino: z.number().int() });
export type PermitMode = "read" | "write";
/** Default permit wait budget, independent of the adapter execution timeout. */
export const DEFAULT_PERMIT_WAIT_MS = 300_000;
const Claim = z.strictObject({
  schemaVersion: z.literal(1), id: z.uuid(), owner: Owner, resources: z.array(Resource).min(1).max(32),
  createdAt: z.iso.datetime(), phase: z.enum(["reserved", "starting", "running", "releasing"]), process: Owner.nullable(),
  mode: z.enum(["read", "write"]).optional(),
}).refine(c => (["running", "releasing"].includes(c.phase)) === (c.process !== null));
type Claim = z.infer<typeof Claim>;
const claimMode = (claim: Pick<Claim, "mode">): PermitMode => claim.mode ?? "write";

/** A permit wait failed before the provider started. The runtime keeps this
 * separate from adapter execution timeouts so callers can report the truth. */
export class InvocationPermitError extends Error {
  readonly code: "permit_timeout" | "resource_busy";
  readonly waitMs: number;
  constructor(code: "permit_timeout" | "resource_busy", message: string, waitMs: number) {
    super(message);
    this.name = "InvocationPermitError";
    this.code = code;
    this.waitMs = waitMs;
  }
}
type Resource = z.infer<typeof Resource>;
const Generations = z.strictObject({ schemaVersion: z.literal(1), epoch: z.uuid(), writes: z.array(z.strictObject({ id: z.uuid(), resources: z.array(Resource).min(1).max(32) })).max(4096) });
export const PermitRecoveryInput = z.strictObject({ id: z.uuid(), expectedHash: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.uuid(), evidence: z.string().trim().min(1).max(2000) });
export const PermitStopInput = z.strictObject({ id: z.uuid(), expectedHash: z.string().regex(/^[a-f0-9]{64}$/) });
export interface PermitStopResult { stopped: true; id: string; groupGone: boolean; signals: Array<"SIGTERM" | "SIGKILL"> }
export class PermitRecoveryConflict extends Error {}
export interface PermitRecoveryView {
  id: string; hash: string | null; phase: string; status: "active" | "releasable" | "unknown" | "invalid";
  owner: z.infer<typeof Owner> | null; process: z.infer<typeof Owner> | null;
  resources: Array<Resource & { identityMatches: boolean }>;
  canRelease: boolean; canStop: boolean; reason: string;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
  readonly mode: PermitMode;
  /** Time spent waiting for overlapping claims before this permit was granted. */
  readonly waitedMs: number;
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
    this.directory = options.directory ? realpathSync(options.directory) : storageDirectory(agentMeshHome(), [".local", "share", "agentmesh", "invocation-permits"], true);
    this.root = identity(this.directory);
    this.claims = identity(storageDirectory(this.directory, ["claims"], true));
  }

  /** Observation never retires a record. A user confirmation cannot substitute
   * for trusted process evidence or turn an unknown spawn into an empty slot. */
  async inspectRecovery(): Promise<{ claims: PermitRecoveryView[] }> {
    return this.mutate(() => {
      const names = readdirSync(this.claims.path).filter(name => name.endsWith(".json"));
      if (names.length > 1024) throw new Error("许可登记过多，请先核对登记目录");
      return { claims: names.map(name => {
        const id = name.slice(0, -5);
        try { if (!z.uuid().safeParse(id).success) throw new Error(); return this.recoveryView(this.read(id)); }
        catch { return { id, hash: null, phase: "unknown", status: "invalid" as const, owner: null, process: null, resources: [], canRelease: false, canStop: false, reason: "记录无效，保留原文件并核对；不能自动释放" }; }
      }) };
    });
  }

  private recoveryView(claim: Claim): PermitRecoveryView {
    let ownerLive = true, local = claim.owner.host === os.hostname();
    if (local) ownerLive = processOwnerIsLive(claim.owner);
    const groupGone = claim.process?.host === os.hostname() && process.platform !== "win32" && invocationProcessGroupGone(claim.process.pid);
    const unspawned = local && !ownerLive && claim.phase === "reserved";
    const exited = local && (!ownerLive || claim.phase === "releasing") && groupGone;
    const canRelease = process.platform !== "win32" && Boolean(unspawned || exited);
    const canStop = process.platform !== "win32" && local && claim.process !== null && claim.process.host === os.hostname() && claim.process.start !== null && !groupGone && claim.process.pid !== process.pid;
    const unknown = !local || claim.phase === "starting" && !claim.process || claim.process?.host !== os.hostname() && claim.process !== null;
    return {
      id: claim.id, hash: digest(claim), phase: claim.phase, owner: claim.owner, process: claim.process,
      resources: claim.resources.map(resource => { let identityMatches = false; try { identityMatches = same(resource, identity(resource.path)) && realpathSync(resource.path) === resource.path; } catch {} return { ...resource, identityMatches }; }),
      status: canRelease ? "releasable" : unknown ? "unknown" : "active", canRelease, canStop,
      reason: unspawned ? "原持有者已退出，记录证明尚未进入启动阶段" : exited ? "原进程组已确认退出且持有者已退出或完成释放准备" : unknown ? "启动或进程身份未知，须核对原调用证据；不能强制释放" : canStop ? "持有者或进程组仍可能活动，可停止执行进程组后核对释放" : "持有者仍可能活动，但执行进程组已退出或无法安全定位；请等待其完成收尾",
    };
  }

  async recoverClaim(raw: z.input<typeof PermitRecoveryInput>): Promise<{ released: true; id: string; requestId: string }> {
    const input = PermitRecoveryInput.parse(raw), requestHash = digest(input);
    return this.mutate(() => {
      const directory = storageDirectory(this.directory, ["recovery"], true), file = path.join(directory, `${input.requestId}.json`);
      const Audit = z.strictObject({ schemaVersion: z.literal(1), requestHash: z.string(), claim: Claim, evidence: z.string(), reason: z.string(), at: z.string(), result: z.strictObject({ released: z.literal(true), id: z.uuid(), requestId: z.uuid() }) });
      let prior: z.infer<typeof Audit> | undefined;
      try { prior = Audit.parse(JSON.parse(readStorageFile(file).toString("utf8"))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (prior && prior.requestHash !== requestHash) throw new PermitRecoveryConflict("恢复请求身份已用于其他内容");
      let claim: Claim;
      try { claim = this.read(input.id); }
      catch (error) {
        // read() deliberately hides parse errors, so distinguish true absence
        // with a no-follow read; an invalid replacement must never replay success.
        try { readStorageFile(this.file(input.id)); }
        catch (missing) {
          if ((missing as NodeJS.ErrnoException).code === "ENOENT") {
            if (prior) return prior.result;
            throw new PermitRecoveryConflict("许可记录已不存在，请刷新证据；本请求未执行恢复");
          }
        }
        throw error;
      }
      if (digest(claim) !== input.expectedHash) throw new PermitRecoveryConflict("许可记录已变化，请刷新后核对");
      const view = this.recoveryView(claim);
      if (!view.canRelease) throw new PermitRecoveryConflict(view.reason);
      const result = { released: true as const, id: input.id, requestId: input.requestId };
      // Journal before unlink; after a crash the same request rechecks the
      // record and completes the removal, or returns the durable receipt.
      if (!prior && !publishStorageFile(file, JSON.stringify({ schemaVersion: 1, requestHash, claim, evidence: input.evidence, reason: view.reason, at: new Date().toISOString(), result }))) throw new Error("恢复请求记录冲突");
      this.remove(claim.id);
      return prior?.result ?? result;
    });
  }

  /** User-initiated stop for a live claim. Only the recorded, still-identical
   * provider process group is signalled; a permit record is never removed here. */
  async stopClaim(raw: z.input<typeof PermitStopInput>): Promise<PermitStopResult> {
    const input = PermitStopInput.parse(raw);
    const claim = await this.mutate(() => {
      let claim: Claim;
      try { claim = this.read(input.id); }
      catch (error) {
        try { readStorageFile(this.file(input.id)); }
        catch (missing) { if ((missing as NodeJS.ErrnoException).code === "ENOENT") throw new PermitRecoveryConflict("许可记录已不存在，请刷新证据"); }
        throw error;
      }
      if (digest(claim) !== input.expectedHash) throw new PermitRecoveryConflict("许可记录已变化，请刷新后核对");
      return claim;
    });
    if (process.platform === "win32") throw new PermitRecoveryConflict("当前平台不支持进程组停止");
    if (claim.process === null || (claim.phase !== "running" && claim.phase !== "releasing")) throw new PermitRecoveryConflict("许可尚未绑定执行进程，无法停止；请等待启动完成或核对持有者");
    const target = claim.process;
    if (target.host !== os.hostname()) throw new PermitRecoveryConflict("执行进程不在本机，无法从这里停止");
    if (target.start === null) throw new PermitRecoveryConflict("执行进程启动身份未知，不能安全停止");
    if (target.pid === process.pid) throw new PermitRecoveryConflict("拒绝停止当前进程自身的进程组");
    if (invocationProcessGroupGone(target.pid)) throw new PermitRecoveryConflict("执行进程组已不存在，请刷新后核对并释放");
    const checkIdentity = () => {
      const current = processOwner(target.pid);
      if (current.host !== target.host || current.start === null || current.start !== target.start) throw new PermitRecoveryConflict("执行进程身份已变化，请刷新后核对");
    };
    checkIdentity();
    const signals: PermitStopResult["signals"] = [];
    const signal = (name: "SIGTERM" | "SIGKILL") => {
      try { process.kill(-target.pid, name); signals.push(name); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw new PermitRecoveryConflict(`无法停止执行进程组：${(error as NodeJS.ErrnoException).code ?? String(error)}`);
      }
    };
    if (signal("SIGTERM") && !(await this.waitGroupGone(target.pid, 1500))) {
      // Re-verify identity before escalating so a rapidly reused PID is never killed.
      checkIdentity();
      signal("SIGKILL");
      await this.waitGroupGone(target.pid, 2000);
    }
    return { stopped: true, id: claim.id, groupGone: invocationProcessGroupGone(target.pid), signals };
  }

  private async waitGroupGone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    while (!invocationProcessGroupGone(pid)) {
      if (performance.now() >= deadline) return false;
      await delay(50);
    }
    return true;
  }

  async acquire(resources: string[], options: { timeoutMs?: number; signal?: AbortSignal; mode?: PermitMode } = {}): Promise<InvocationResourcePermit> {
    if (process.platform === "win32") throw new Error("invocation resource process groups are not verified on Windows");
    const timeoutMs = options.timeoutMs ?? 30000;
    const mode = options.mode ?? "write";
    const waitStartedAt = performance.now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || resources.length < 1 || resources.length > 32) throw new Error("invalid invocation resource permit request");
    const original = [...new Set(resources.map(p => path.resolve(p)))];
    const aliases = original.map(requested => ({ requested, resource: identity(realpathSync(requested)) }));
    const canonical = [...new Map(aliases.map(({ resource }) => [resource.path, resource] as const)).values()];
    // Keep every declared identity, even when a parent already covers its path.
    // A child can be moved outside that parent while a provider still uses it.
    const scope = canonical;
    // Which directories an existing claim could still refer to: the requested scope, any ancestor of it
    // (a recorded directory may have been moved there), or a stored path that lexically contains or is
    // contained by the scope. A record that touches none of these cannot affect this acquisition.
    const ancestorIdentities = new Set<string>();
    for (const resource of scope) {
      let current = resource.path;
      for (;;) {
        try { const stat = statSync(current); ancestorIdentities.add(`${stat.dev}:${stat.ino}`); } catch { /* a missing ancestor proves nothing */ }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
    const touchesScope = (resource: Resource) => ancestorIdentities.has(`${resource.dev}:${resource.ino}`)
      || scope.some(entry => contains(resource.path, entry.path) || contains(entry.path, resource.path));
    const claim: Claim = { schemaVersion: 1, id: randomUUID(), owner: processOwner(), resources: scope, phase: "reserved", process: null, createdAt: new Date().toISOString(), ...(mode === "read" ? { mode: "read" as const } : {}) };
    const deadline = performance.now() + timeoutMs;
    let waitMs = 25;
    const waitElapsed = () => Math.max(0, Math.round(performance.now() - waitStartedAt));
    const checkDeadline = () => { if (timeoutMs > 0 && performance.now() >= deadline) throw new InvocationPermitError("permit_timeout", "invocation resource is busy; acquisition deadline exceeded", waitElapsed()); };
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
          const live = processOwnerIsLive(existing.owner);
          if ((!live && existing.phase === "reserved") || ((!live || existing.phase === "releasing") && existing.process?.host === os.hostname() && invocationProcessGroupGone(existing.process.pid))) {
            this.remove(existing.id); continue;
          }
          // A record that cannot overlap this request must not freeze the registry: only a claim touching
          // these resources needs its identity checked and reconciled.
          if (!existing.resources.some(touchesScope)) continue;
          try { assertResources(existing.resources); }
          catch (error) { throw new InvocationPermitError("resource_busy", `${String(error)}; claim=${existing.id}; phase=${existing.phase}; owner=${existing.owner.pid}; resources=${JSON.stringify(existing.resources.map(resource => resource.path))}; see docs/diagnostics/invocation-permit-recovery.md`, waitElapsed()); }
          // A provider may call the CLI, but that cannot delegate its live
          // permit. Reject instead of waiting for the parent that waits for
          // us. This hint only denies; it never grants or releases access.
          if ((process.env.AGENTMESH_PARENT_RESOURCE_PERMIT ?? "").split(",").includes(existing.id)) throw new InvocationPermitError("resource_busy", "nested invocation overlaps an ancestor resource; finish the parent before dispatching a child", waitElapsed());
          // Read claims may coexist only with other read claims. A write request
          // conflicts with every overlapping claim; an old claim without mode is
          // a write claim.
          if (mode === "read" && claimMode(existing) === "read") continue;
          blocked = true;
        }
        if (blocked) return false;
        checkDeadline();
        if (claims.length >= 1024) throw new Error("invocation permit registry requires reconciliation");
        this.generations(true);
        if (!publishStorageFile(this.file(claim.id), JSON.stringify(claim))) throw new Error("invocation permit identity collision");
        return true;
      }, timeoutMs === 0 ? 5000 : Math.max(50, Math.min(5000, deadline - performance.now())));
      if (acquired) return this.handle(claim, checkResources, waitElapsed());
      if (performance.now() >= deadline) throw new InvocationPermitError("permit_timeout", "invocation resource is busy; existing execution must finish or be reconciled", waitElapsed());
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
    return withStorageTransaction(this.directory, () => { this.assertRegistry(); const result = operation(); this.assertRegistry(); return result; }, timeoutMs);
  }
  private file(id: string) { return path.join(this.claims.path, `${id}.json`); }
  private read(id: string): Claim {
    try {
      const claim = Claim.parse(JSON.parse(readStorageFile(this.file(id)).toString("utf8")));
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
    writeStorageFile(temporary, JSON.stringify(Claim.parse(claim)));
    try { replaceStorageFile(temporary, this.file(claim.id)); }
    catch (error) { try { unlinkSync(temporary); } catch {} throw error; }
  }
  private remove(id: string) { unlinkSync(this.file(id)); syncStorageDirectory(this.claims.path); }
  private generations(create = false): z.infer<typeof Generations> {
    const file = path.join(this.directory, "write-generations.json");
    try { return Generations.parse(JSON.parse(readStorageFile(file).toString("utf8"))); }
    catch (error) {
      if (create && (error as NodeJS.ErrnoException).code === "ENOENT") {
        const initial = { schemaVersion: 1 as const, epoch: randomUUID(), writes: [] };
        publishStorageFile(file, JSON.stringify(initial)); return this.generations();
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
    writeStorageFile(temporary, JSON.stringify(next));
    try { replaceStorageFile(temporary, path.join(this.directory, "write-generations.json")); }
    catch (error) { try { unlinkSync(temporary); } catch {} throw error; }
  }
  private handle(initial: Claim, checkResources: () => void, waitedMs: number): InvocationResourcePermit {
    let released = false;
    const owned = () => {
      const current = this.read(initial.id);
      if (JSON.stringify(current.owner) !== JSON.stringify(initial.owner)
        || JSON.stringify(current.resources) !== JSON.stringify(initial.resources)
        || claimMode(current) !== claimMode(initial)) throw new Error("invocation permit ownership changed");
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
      id: initial.id, mode: claimMode(initial), waitedMs, resources: Object.freeze(initial.resources.map(r => r.path)),
      assertCurrent: () => { this.assertRegistry(); if (released) throw new Error("invocation permit was released"); checkResources(); owned(); },
      checkpointToken: () => {
        const current = quiescent(), history = this.generations();
        const writes = history.writes.filter(write => write.resources.some(a => current.resources.some(b => overlap(a, b)))).map(write => write.id);
        return createHash("sha256").update(JSON.stringify({ epoch: history.epoch, resources: current.resources, writes })).digest("hex");
      },
      markWriteAttempt: () => this.mutate(() => {
        const current = quiescent();
        if (claimMode(current) === "read") throw new Error("read-only invocation permit cannot record a write attempt");
        this.recordWrite(current.resources);
      }),
      prepareSpawn: () => this.mutate(() => {
        if (released) throw new Error("invocation permit was released");
        checkResources(); const current = owned();
        if (current.phase !== "reserved") throw new Error("invocation permit already prepared for spawn");
        if (claimMode(current) === "write") this.recordWrite(current.resources);
        this.update({ ...current, phase: "starting" });
      }),
      bindProcess: pid => this.mutate(() => {
        if (released || !Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid invocation process binding");
        const current = owned();
        if (current.phase !== "starting") throw new Error("invocation permit is not awaiting process binding");
        this.update({ ...current, phase: "running", process: processOwner(pid) });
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
        try { readStorageFile(this.file(initial.id)); }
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
