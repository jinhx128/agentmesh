import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { publishStorageFile, readStorageFile, storageDirectory } from "../fs/transactions.js";
import { captureExecutionBoundary } from "./execution-boundary.js";
import { invocationDiagnostic } from "./process.js";
import { startResourceInvocation } from "./resource-invocation.js";
import { InvocationResourcePermits } from "./resource-permits.js";
import { WorkspaceCheckpointService, type WorkspaceCheckpoint } from "./workspace-checkpoint.js";
import { captureWorkspaceSnapshot } from "./workspace-snapshot.js";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Argument = z.string().refine(value => !value.includes("\0"), "argument contains NUL");
const Diagnostic = z.strictObject({ bytes: z.number().int().nonnegative(), hash: Hash });
export const WorkspaceCheckRegistrationSchema = z.strictObject({
  id: z.string().min(1).max(200),
  command: z.string().refine(value => path.isAbsolute(value) && !value.includes("\0"), "check executable must be an absolute path"),
  args: z.array(Argument).max(4096), timeoutMs: z.number().int().positive().max(2_147_483_647),
});
export type WorkspaceCheckRegistration = z.infer<typeof WorkspaceCheckRegistrationSchema>;
export const WorkspaceCheckResultSchema = z.strictObject({
  schemaVersion: z.literal(1), id: z.uuid(), registeredCheckId: z.string().min(1).max(200), registrationHash: Hash,
  requestedCheckpointId: Hash, afterCheckpointId: Hash.nullable(), status: z.enum(["passed", "failed", "interrupted"]),
  exitCode: z.number().int().nullable(), processGroupGone: z.boolean(),
  diagnostics: z.strictObject({ stdout: Diagnostic, stderr: Diagnostic, error: Diagnostic.nullable() }),
  lifecycle: z.strictObject({ spawned: z.boolean(), closeConfirmed: z.boolean(), timedOut: z.boolean(), cancelled: z.boolean(), overflow: z.boolean(), observerFailed: z.boolean(), stopReason: z.string().nullable() }),
  failureHash: Hash.nullable(), createdAt: z.iso.datetime(),
}).refine(result => result.status === "interrupted" || (
  result.afterCheckpointId !== null && result.processGroupGone && result.lifecycle.spawned && result.lifecycle.closeConfirmed &&
  !result.lifecycle.timedOut && !result.lifecycle.cancelled && !result.lifecycle.overflow && !result.lifecycle.observerFailed &&
  result.lifecycle.stopReason === null && result.diagnostics.error === null && result.failureHash === null &&
  (result.status === "passed" ? result.exitCode === 0 : result.exitCode !== null && result.exitCode !== 0)
), "completed check evidence contradicts its lifecycle or exit status");
export type WorkspaceCheckResult = z.infer<typeof WorkspaceCheckResultSchema>;
export interface WorkspaceCheckOptions {
  workspace: string; target: string; checkpointId: string; registration: WorkspaceCheckRegistration;
  authorize: () => Promise<void>; signal?: AbortSignal; permits?: InvocationResourcePermits;
  /** Additional host-owned configuration or registration files to keep outside
   * the target. The host supplies these; they are never model claims. */
  authorityPaths?: string[];
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error("registered executable must be a regular file");
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
}

/** Execute an explicitly host-registered check against one requested checkpoint.
 * The caller must obtain registration from a trusted host registry, never model
 * output. Arguments can intentionally run target code; no shell is inserted,
 * and this observational authority boundary is not an OS sandbox. A passed
 * result does not accept either checkpoint or advance delivery state. */
export async function runWorkspaceCheck(options: WorkspaceCheckOptions): Promise<WorkspaceCheckResult & {
  beforeCheckpoint: WorkspaceCheckpoint; afterCheckpoint: WorkspaceCheckpoint | null;
}> {
  if (typeof options.authorize !== "function") throw new Error("explicit host authorization is required");
  options.signal?.throwIfAborted();
  // Parse copies the caller's mutable argument array before awaiting authorization.
  const registration = WorkspaceCheckRegistrationSchema.parse(options.registration), checkpointId = Hash.parse(options.checkpointId);
  const workspace = realpathSync(options.workspace), target = realpathSync(options.target);
  const authorityRelative = path.relative(target, workspace);
  // Reject before creating runtime storage: its creation must never itself
  // mutate an unauthorized target that contains the authority workspace.
  if (authorityRelative === "" || (authorityRelative !== ".." && !authorityRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(authorityRelative))) throw new Error("execution boundary rejected: target overlaps authority workspace");
  const permits = options.permits ?? new InvocationResourcePermits();
  const authority = storageDirectory(workspace, [".agentmesh"], true);
  const executable = realpathSync(registration.command), initialStamp = stamp(executable);
  accessSync(executable, constants.X_OK);
  const executableHash = hash(readStorageFile(executable));
  if (stamp(executable) !== initialStamp) throw new Error("registered executable changed during capture");
  const boundary = captureExecutionBoundary({ target: options.target, authorityPaths: [authority, permits.directory, registration.command, process.execPath, fileURLToPath(new URL("../../../../", import.meta.url)), ...(options.authorityPaths ?? [])] });
  const assertAuthority = () => {
    boundary.assertCurrent();
    if (readdirSync(target).some(name => name.toLowerCase() === ".agentmesh")) throw new Error("check target contains reserved runtime metadata excluded by checkpoints");
    if (realpathSync(registration.command) !== executable || stamp(executable) !== initialStamp) throw new Error("registered executable changed before check");
  };
  assertAuthority();
  const service = new WorkspaceCheckpointService(target, { storageWorkspace: workspace, permits });
  const beforeCheckpoint = service.read(checkpointId);
  const registrationHash = hash(JSON.stringify({ ...registration, resolvedCommand: executable, executableHash }));
  const call = await startResourceInvocation({ command: executable, args: registration.args, cwd: target, env: { ...process.env }, timeoutMs: registration.timeoutMs, signal: options.signal, permits,
    beforePrepare: async permit => {
      const assertRequestedCheckpoint = () => {
        assertAuthority();
        if (JSON.stringify(service.read(checkpointId)) !== JSON.stringify(beforeCheckpoint)) throw new Error("requested checkpoint changed");
        const current = service.captureHeld(permit);
        if (current.generation !== beforeCheckpoint.generation || current.snapshot.fingerprint !== beforeCheckpoint.snapshot.fingerprint) throw new Error("workspace drift or write generation changed since requested checkpoint");
      };
      assertRequestedCheckpoint();
      await options.authorize();
      options.signal?.throwIfAborted();
      assertRequestedCheckpoint();
    },
    beforeSpawn: () => {
      assertAuthority();
      if (JSON.stringify(service.read(checkpointId)) !== JSON.stringify(beforeCheckpoint)) throw new Error("requested checkpoint changed");
      // prepareSpawn advanced the generation and entered starting state. Only
      // the content fingerprint can be recaptured here, before any child exists.
      if (captureWorkspaceSnapshot(target).fingerprint !== beforeCheckpoint.snapshot.fingerprint) throw new Error("workspace drift detected before check spawn");
      assertAuthority();
    },
  });
  try {
    const processResult = await call.result;
    let afterCheckpoint: WorkspaceCheckpoint | null = null, failureHash: string | null = null;
    let status: WorkspaceCheckResult["status"] = "interrupted";
    try {
      if (!processResult.spawned || !processResult.closeConfirmed || !processResult.processGroupGone) throw new Error("registered check lifecycle is unconfirmed");
      assertAuthority(); call.assertResources();
      // A stopped failed/cancelled check can still have produced a useful new
      // checkpoint. Never capture while its process group could still write.
      afterCheckpoint = service.captureHeld(call.permit);
      if (processResult.timedOut || processResult.cancelled || processResult.overflow || processResult.observerFailed || processResult.diagnostics.error || processResult.stopReason !== null || processResult.signal !== null || processResult.exitCode === null) throw new Error("registered check was interrupted");
      status = processResult.exitCode === 0 ? "passed" : "failed";
    } catch (error) { failureHash = invocationDiagnostic(String(error)).hash; }
    const result = WorkspaceCheckResultSchema.parse({
      schemaVersion: 1, id: randomUUID(), registeredCheckId: registration.id, registrationHash, requestedCheckpointId: checkpointId,
      afterCheckpointId: afterCheckpoint?.id ?? null, status, exitCode: processResult.exitCode, processGroupGone: processResult.processGroupGone,
      diagnostics: processResult.diagnostics, failureHash, createdAt: new Date().toISOString(),
      lifecycle: { spawned: processResult.spawned, closeConfirmed: processResult.closeConfirmed, timedOut: processResult.timedOut, cancelled: processResult.cancelled, overflow: processResult.overflow, observerFailed: processResult.observerFailed, stopReason: processResult.stopReason },
    });
    const directory = storageDirectory(workspace, [".agentmesh", "workspace-checks"], true);
    if (!publishStorageFile(path.join(directory, result.id + ".json"), JSON.stringify(result))) throw new Error("workspace check result identity collision");
    return { ...result, beforeCheckpoint, afterCheckpoint };
  } finally {
    // release() retains claims whenever the real process group is still unknown.
    // The permit remains held throughout checkpoint and immutable result writes.
    await call.release();
  }
}
