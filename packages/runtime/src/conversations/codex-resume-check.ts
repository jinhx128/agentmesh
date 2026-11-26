import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { z } from "zod";

const providerName = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
const threadResult = z.object({ thread: z.object({ id: z.string(), cwd: z.string(), modelProvider: providerName }) });
const configResult = z.object({ config: z.object({ model_provider: providerName.nullish(),
  model_providers: z.record(z.string(), z.object({ base_url: z.string().nullish() })).nullish() }) });

export function codexResumeConfirmation(recordToken: string, routeHash: string): string {
  return createHash("sha256").update(JSON.stringify([recordToken, routeHash])).digest("hex");
}

/** Ask the selected CLI for metadata only. Keep native IDs, credentials and the thread preview in memory. */
export function checkCodexResume(command: string, env: NodeJS.ProcessEnv, cwd: string, sessionId: string) {
  type Check = { provider: string; host?: string; routeHash: string };
  return new Promise<Check | null>(resolve => {
    let result: Check | null = null;
    let previousProvider: string | undefined;
    const child = execFile(command, ["app-server", "--listen", "stdio://"], { cwd, env, timeout: 5000, maxBuffer: 512 * 1024, killSignal: "SIGKILL" },
      error => resolve(error ? null : result));
    const send = (value: object) => child.stdin?.write(JSON.stringify(value) + "\n");
    const stop = () => { result = null; child.kill("SIGKILL"); };
    child.stdin!.on("error", stop);
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", line => {
      try {
        const rpc = JSON.parse(line);
        if (rpc.id === undefined) return;
        if (rpc.error) return stop();
        if (rpc.id === 1 && rpc.result) {
          send({ method: "initialized" });
          send({ id: 2, method: "thread/read", params: { threadId: sessionId, includeTurns: false } });
        } else if (rpc.id === 2) {
          const { thread } = threadResult.parse(rpc.result);
          if (thread.id !== sessionId || thread.cwd !== cwd) return stop();
          previousProvider = thread.modelProvider;
          send({ id: 3, method: "config/read", params: { cwd, includeLayers: false } });
        } else if (rpc.id === 3 && previousProvider) {
          const { config } = configResult.parse(rpc.result);
          if ((config.model_provider ?? "openai") !== previousProvider) return stop();
          const route = config.model_providers?.[previousProvider]?.base_url;
          const url = route ? new URL(route) : null;
          if (url && !["https:", "http:"].includes(url.protocol)) return stop();
          result = { provider: previousProvider, ...(url && { host: url.host }), routeHash: createHash("sha256").update(JSON.stringify([previousProvider, route ?? null])).digest("hex") };
          child.stdin?.end();
        } else stop();
      } catch { stop(); }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "agentmesh-resume-check", version: "1" } } });
  });
}
