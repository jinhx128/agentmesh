import { ensureAppRuntime } from "@agentmesh/app-server/src/runtime-host.js";
import { realpathSync } from "node:fs";
import { dispatchRuntimeCliCommand, statusRuntimeService, stopRuntimeService, type RuntimeCliWorkerCommand } from "@agentmesh/runtime/src/service/index.js";

export async function routeCliExecution(args: string[], configPath?: string): Promise<number | undefined> {
  if (process.env.AGENTMESH_RUNTIME_WORKER === "1") return undefined;
  const [family, operation, ...rest] = args;
  const command: RuntimeCliWorkerCommand | undefined = family === "call" || family === "run" ? family
    : family === "flow" && ["run", "dispatch", "retry", "resume", "attach", "prompt"].includes(operation)
      ? `flow.${operation}` as RuntimeCliWorkerCommand
      : family === "calls" && ["mark", "select"].includes(operation) ? `calls.${operation}` as RuntimeCliWorkerCommand : undefined;
  if (!command) return undefined;
  const endpoint = await ensureAppRuntime({ directory: process.env.AGENTMESH_RUNTIME_DIRECTORY });
  const result = await dispatchRuntimeCliCommand(endpoint, command,
    family === "flow" || family === "calls" ? rest : args.slice(1), realpathSync(process.cwd()),
    configPath === undefined ? undefined : realpathSync(configPath));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.truncated) console.error("Runtime output exceeded the capture limit; inspect the recorded execution evidence.");
  return result.truncated ? 1 : result.exitCode ?? 1;
}

/** Credentials stay in private runtime discovery, never CLI stdout or argv. */
export async function serviceCommand(args: string[]): Promise<number> {
  const [operation, ...flags] = args;
  if (!["start", "status", "stop"].includes(operation) || flags.some(flag => flag !== "--json") || flags.length > 1) {
    console.error("usage: agentmesh service start|status|stop [--json]");
    return 2;
  }
  const directory = process.env.AGENTMESH_RUNTIME_DIRECTORY;
  if (operation === "start") {
    await ensureAppRuntime({ directory });
  }
  if (operation === "stop") {
    const stopped = await stopRuntimeService({ directory });
    console.log(JSON.stringify({ stopped }));
    return 0;
  }
  const status = await statusRuntimeService({ directory });
  console.log(JSON.stringify(status, null, flags.includes("--json") ? undefined : 2));
  return status.state === "unavailable" ? 1 : 0;
}
