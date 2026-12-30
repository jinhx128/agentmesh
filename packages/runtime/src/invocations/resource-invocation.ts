import { invocationDiagnostic, startInvocationProcess, type InvocationProcessOptions } from "./process.js";
import { InvocationResourcePermits, type InvocationResourcePermit } from "./resource-permits.js";
import { lstatSync, realpathSync } from "node:fs";
export class InvocationNotStartedError extends Error {}
/** The caller must release after all protected output/checkpoint work. The
 * process result alone never releases the directory for another writer. */
export async function startResourceInvocation(options: InvocationProcessOptions & { resources?: string[];
  /** The exclusive resource this call holds; defaults to its working directory. */
  permitResource?: string; permitMode?: "read" | "write"; permits?: InvocationResourcePermits; waitTimeoutMs?: number; beforePrepare?: (permit: InvocationResourcePermit) => Promise<void>; beforeSpawn?: () => void; onUnspawned?: () => void }) {
  let permit: InvocationResourcePermit, cwd: string, before: { dev: number; ino: number };
  try {
    const permits = options.permits ?? new InvocationResourcePermits();
    cwd = realpathSync(options.cwd); before = lstatSync(cwd);
    permit = await permits.acquire([options.permitResource ?? options.cwd, ...(options.resources ?? [])], { timeoutMs: options.waitTimeoutMs, signal: options.signal, mode: options.permitMode });
  }
  catch (error) { throw new InvocationNotStartedError(String(error), { cause: error }); }
  let process: ReturnType<typeof startInvocationProcess>;
  try {
    options.signal?.throwIfAborted();
    await options.beforePrepare?.(permit);
    options.signal?.throwIfAborted();
    await permit.prepareSpawn();
    options.signal?.throwIfAborted();
    permit.assertCurrent();
    const current = lstatSync(cwd);
    if (realpathSync(options.cwd) !== cwd || current.isSymbolicLink() || !current.isDirectory() || current.dev !== before.dev || current.ino !== before.ino) throw new Error("invocation resource directory changed before spawn");
    options.beforeSpawn?.();
    const ancestors = (options.env.AGENTMESH_PARENT_RESOURCE_PERMIT ?? "").split(",").filter(Boolean);
    if (ancestors.length >= 32) throw new Error("nested invocation resource ancestry limit exceeded");
    process = startInvocationProcess({ ...options, cwd, env: { ...options.env, AGENTMESH_PARENT_RESOURCE_PERMIT: [...ancestors, permit.id].join(",") } });
  } catch (error) {
    let failure = error;
    try { options.onUnspawned?.(); } catch (cleanup) { failure = cleanup; }
    try { await permit.releaseUnspawned(); }
    catch (cleanup) { throw new InvocationNotStartedError(`${String(failure)}; permit cleanup failed: ${String(cleanup)}`, { cause: cleanup }); }
    throw new InvocationNotStartedError(String(failure), { cause: failure });
  }
  let bound = false, bindingError: ReturnType<typeof invocationDiagnostic> | null = null;
  if (process.pid !== null) {
    try { await permit.bindProcess(process.pid); bound = true; }
    catch (error) {
      // Return the actual lifecycle to the caller even when the durable bind
      // fails. Only this launcher knows the PID in the starting window.
      bindingError = invocationDiagnostic(String(error));
      process.stop();
    }
  }
  const result = process.result.then(output => bindingError ? { ...output, diagnostics: { ...output.diagnostics, error: bindingError } } : output);
  return {
    ...process, result, permit, permitId: permit.id, permitWaitMs: permit.waitedMs, assertResources: () => permit.assertCurrent(),
    release: async () => {
      const result = await process.result;
      if (!bound) {
        if (result.pid !== null) {
          return permit.releaseStoppedUnbound(result.pid);
        }
        if (result.spawned) return false;
        await permit.releaseUnspawned(); return true;
      }
      // The first bounded stop result may be unknown. A later explicit release
      // rechecks the real group instead of freezing that stale observation.
      return permit.releaseExited();
    },
  };
}
