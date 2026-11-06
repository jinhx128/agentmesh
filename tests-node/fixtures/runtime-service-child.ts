const modulePath = "../../packages/runtime/src/service/index.js";
const { ensureRuntimeService, runRuntimeService } = await import(modulePath);
import { fileURLToPath } from "node:url";

if (process.argv[2] === "ensure") {
  const endpoint = await ensureRuntimeService({ directory: process.argv[3], entrypoint: fileURLToPath(import.meta.url), timeoutMs: 15000 });
  process.stdout.write(JSON.stringify({ instanceId: endpoint.instanceId, epoch: endpoint.epoch }));
} else {
  try {
    const blocking = process.argv[2] === "blocking-drain";
    const handle = await runRuntimeService({
      directory: blocking ? process.argv[3] : process.env.AGENTMESH_RUNTIME_DIRECTORY,
      drainTimeoutMs: blocking ? 80 : undefined,
      onStop: blocking ? () => new Promise<void>(() => {}) : undefined,
    });
    await handle.closed;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : "runtime startup failed"}\n`);
    process.exitCode = 1;
  }
}
