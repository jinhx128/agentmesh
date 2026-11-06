import { createRuntimeCliWorkerHandler, runRuntimeService } from "@agentmesh/runtime/src/service/index.js";

// Installed CLI and Desktop resolve this bundled entrypoint. It opens no GUI.
const workerEntrypoint = process.env.AGENTMESH_RUNTIME_WORKER_ENTRYPOINT;
const worker = workerEntrypoint ? createRuntimeCliWorkerHandler({ entrypoint: workerEntrypoint }) : undefined;
const service = await runRuntimeService({
  directory: process.env.AGENTMESH_RUNTIME_DIRECTORY,
  handler: worker?.handle,
  onStop: worker?.stop,
  canIdle: () => (worker?.activeCount() ?? 0) === 0,
  inspectImpact: worker?.inspectImpact,
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => { void service.close().catch(() => { process.exitCode = 1; }); });
}
await service.closed;
