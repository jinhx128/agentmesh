import { ensureAppRuntime } from "@agentmesh/app-server/src/runtime-host.js";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dispatchRuntimeCliCommand, RuntimeOutcomeUnknownError, statusRuntimeService, stopRuntimeService, type RuntimeCliWorkerCommand } from "@agentmesh/runtime/src/service/index.js";

/** What to tell the person when the answer never came back. The task keeps running; while it runs the workspace refuses a second call
 * (409), and once it has finished the same request id returns the recorded result without running it again. */
function unknownOutcome(requestId: string, reason: string): string {
  return [`结果未知：${reason}，任务可能仍在运行。运行期间重发会被拒绝（409），也不要换新的请求 ID 重发。`, `请求 ID：${requestId}`,
    `任务结束后，用同一个 --request-id ${requestId} 重新执行同一条命令，会取回已记录的结果，不会重复执行；带了 --output-file 的话，结果写入后文件会出现。`].join("\n");
}

export async function routeCliExecution(args: string[], configPath?: string): Promise<number | undefined> {
  if (process.env.AGENTMESH_RUNTIME_WORKER === "1") return undefined;
  const [family, operation, ...rest] = args;
  const command: RuntimeCliWorkerCommand | undefined = family === "call" || family === "run" ? family
    : family === "flow" && ["run", "dispatch", "retry", "resume", "attach", "prompt", "status", "events"].includes(operation)
      ? `flow.${operation}` as RuntimeCliWorkerCommand
      : family === "calls" && ["mark", "select"].includes(operation) ? `calls.${operation}` as RuntimeCliWorkerCommand
      : family === "packet" && ["validate", "status", "events", "artifacts"].includes(operation) ? `packet.${operation}` as RuntimeCliWorkerCommand
      : family === "release-check" && operation === "summary" ? "release-check.summary" : undefined;
  if (!command) return undefined;
  const workerArgs = family === "call" || family === "run" ? args.slice(1) : rest;
  const identity: { requestId: string; conversationId?: string; workItemId?: string } = { requestId: randomUUID() };
  const cleaned: string[] = [];
  const identityFlags = new Map<string, "requestId" | "conversationId" | "workItemId">([
    ["--request-id", "requestId"], ["--conversation-id", "conversationId"], ["--work-item-id", "workItemId"],
  ]);
  const booleans = new Set(["--json", "--no-record", "--user-gate", "--include-spec", "--write"]);
  const seenIdentity = new Set<string>();
  for (let i = 0; i < workerArgs.length; i++) {
    const argument = workerArgs[i], key = identityFlags.get(argument);
    if (key) {
      if (seenIdentity.has(key)) { console.error(`duplicate option: ${argument}`); return 2; }
      seenIdentity.add(key);
      const value = workerArgs[++i]; if (!value || value.startsWith("--")) { console.error(`missing value for ${workerArgs[i - 1]}`); return 2; }
      identity[key] = value;
    } else {
      cleaned.push(argument);
      if (argument.startsWith("--") && !booleans.has(argument) && workerArgs[i + 1] !== undefined) cleaned.push(workerArgs[++i]);
    }
  }
  const endpoint = await ensureAppRuntime({ directory: process.env.AGENTMESH_RUNTIME_DIRECTORY });
  // Ctrl-C ends the wait, not the task: the runtime keeps running it, and the request id finds it again.
  const interrupted = () => { console.error(unknownOutcome(identity.requestId, "已停止等待")); process.exit(130); };
  process.once("SIGINT", interrupted);
  let result;
  try {
    result = await dispatchRuntimeCliCommand(endpoint, command,
      cleaned, realpathSync(process.cwd()),
      configPath === undefined ? undefined : realpathSync(configPath), identity);
  } catch (error) {
    if (!(error instanceof RuntimeOutcomeUnknownError)) throw error;
    console.error(unknownOutcome(identity.requestId, "连接在收到结果前中断"));
    return 1;
  } finally { process.off("SIGINT", interrupted); }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.truncated) console.error("Runtime output exceeded the capture limit; inspect the recorded execution evidence.");
  return result.truncated || result.status === "unknown" ? 1 : result.exitCode ?? 1;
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
