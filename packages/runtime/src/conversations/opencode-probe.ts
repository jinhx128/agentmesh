import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { buildAgentProcessEnv } from "../process-env.js";

const STARTUP_TIMEOUT_MS = 6_000;
const REQUEST_TIMEOUT_MS = 5_000;
const POLLS = 10;
const POLL_MS = 300;
const PROBE_DEADLINE_MS = 11_000;

type OpenCodeModel = Record<string, unknown>;

function processGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function killServerGroup(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  const pid = child?.pid;
  if (!pid) return;
  try { process.kill(-pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

async function stopServer(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  killServerGroup(child, "SIGTERM");
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((child.exitCode !== null || child.signalCode !== null) && !processGroupAlive(pid)) return;
    await delay(10);
  }
  killServerGroup(child, "SIGKILL");
  try { child.kill("SIGKILL"); } catch {}
  await delay(20);
}

function hasVariants(catalog: OpenCodeModel[] | undefined): boolean {
  return Array.isArray(catalog) && catalog.some(model => model && Array.isArray(model.variants) && model.variants.length > 0);
}

/**
 * Read the OpenCode 2.x provider/model variant catalog from a private bounded
 * server. Never talk to OpenCode's background `serve --service`, which would
 * outlive this discovery worker and keep the desktop app's process coalition
 * alive after the app and runtime exit.
 */
export async function probeOpenCodeModelCatalog(command: string): Promise<OpenCodeModel[]> {
  const env = buildAgentProcessEnv(undefined, { adapterId: "opencode-cli" });
  const child = spawn(command, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let interrupted = false;
  const stop = new AbortController();
  const onSignal = (): void => {
    interrupted = true;
    stop.abort();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const deadlineAt = Date.now() + PROBE_DEADLINE_MS;
  const remainingMs = (cap: number): number => Math.max(1, Math.min(cap, deadlineAt - Date.now()));
  const requestSignal = (cap: number): AbortSignal =>
    AbortSignal.any([AbortSignal.timeout(remainingMs(cap)), stop.signal]);
  try {
    const ready = await new Promise<{ url: string; password: string }>((resolve, reject) => {
      let output = "", settled = false;
      const finish = (error?: Error, value?: { url: string; password: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stop.signal.removeEventListener("abort", onAbort);
        if (error) reject(error); else resolve(value!);
      };
      const onAbort = () => finish(new Error("OpenCode private server probe interrupted."));
      const timer = setTimeout(
        () => finish(new Error("OpenCode private server startup timed out.")),
        remainingMs(STARTUP_TIMEOUT_MS),
      );
      if (stop.signal.aborted) onAbort();
      else stop.signal.addEventListener("abort", onAbort, { once: true });
      const inspect = () => {
        const url = output.match(/^server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/m)?.[1];
        const password = output.match(/^server password (\S+)\s*$/m)?.[1];
        if (url && password) finish(undefined, { url, password });
      };
      const onData = (chunk: Buffer) => {
        if (settled) return;
        output += chunk.toString("utf8");
        if (output.length > 64 * 1024) output = output.slice(-64 * 1024);
        inspect();
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.once("error", error => finish(error));
      child.once("exit", code => finish(new Error(`OpenCode private server exited (${code ?? "signal"}).`)));
    });
    const headers = {
      authorization: `Basic ${Buffer.from(`opencode:${ready.password}`).toString("base64")}`,
      "content-type": "application/json",
    };
    const request = async (
      method: string,
      route: string,
      body?: unknown,
      signal: AbortSignal = requestSignal(REQUEST_TIMEOUT_MS),
    ): Promise<any> => {
      const response = await fetch(`${ready.url}${route}`, {
        method, headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        redirect: "error",
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`OpenCode API ${method} ${route} failed (${response.status}).`);
      return text ? JSON.parse(text) : {};
    };
    const readCatalog = async (): Promise<OpenCodeModel[] | undefined> => {
      const payload = await request("GET", "/api/model");
      return Array.isArray(payload?.data) ? payload.data as OpenCodeModel[] : undefined;
    };
    let catalog = await readCatalog();
    if (!catalog) throw new Error("OpenCode model catalog response is invalid.");
    if (catalog.length === 0 || !hasVariants(catalog)) {
      // A fresh server activates provider catalogs only after a location has a
      // session. Create one transient probe session, poll briefly, then remove it.
      let probeId: string | undefined;
      try {
        const created = await request("POST", "/api/session", { title: "agentmesh-model-catalog-probe" });
        probeId = typeof created?.data?.id === "string" ? created.data.id : undefined;
      } catch {}
      if (probeId) {
        try {
          for (let attempt = 0; attempt < POLLS; attempt++) {
            if (Date.now() >= deadlineAt) break;
            if (attempt) await delay(POLL_MS, undefined, { signal: stop.signal });
            try {
              const next = await readCatalog();
              if (next) catalog = next;
              if (hasVariants(next)) break;
            } catch (error) {
              if (stop.signal.aborted) throw error;
            }
          }
        } finally {
          try {
            await request(
              "DELETE",
              `/api/session/${encodeURIComponent(probeId)}`,
              undefined,
              AbortSignal.timeout(1_000),
            );
          } catch {}
        }
      }
    }
    return catalog;
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await stopServer(child);
    if (interrupted) process.exit(143);
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!command) throw new Error("Missing OpenCode command.");
  const models = await probeOpenCodeModelCatalog(command);
  process.stdout.write(JSON.stringify({ models }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  void main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
