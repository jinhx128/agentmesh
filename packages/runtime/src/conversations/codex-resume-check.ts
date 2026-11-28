import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { CodexBindingProof } from "../rooms/member-session.js";

const providerName = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
const threadResult = z.object({ thread: z.object({ id: z.string(), cwd: z.string(), path: z.string().nullish(), modelProvider: providerName }) });
const configResult = z.object({ config: z.looseObject({ model_provider: providerName.nullish(),
  model_providers: z.record(z.string(), z.looseObject({ base_url: z.string().nullish(), env_key: z.string().nullish(), experimental_bearer_token: z.string().nullish(), requires_openai_auth: z.boolean().nullish() })).nullish() }) });

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
  ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest("hex");
export function codexResumeConfirmation(recordToken: string, approvalHash: string): string {
  return hash([recordToken, approvalHash]);
}

/** Ask the selected CLI for metadata only. Keep native IDs, credentials and the thread preview in memory. */
export function checkCodexResume(command: string, env: NodeJS.ProcessEnv, cwd: string, sessionId?: string, policy?: Pick<CodexBindingProof, "invocationHash" | "settingsHash">, args = ["app-server", "--listen", "stdio://"]) {
  type Check = { provider: string; rolloutPath?: string; host?: string; routeHash: string; approvalHash: string; missingConfiguredCredential: boolean; proof?: CodexBindingProof };
  return new Promise<Check | "identity_mismatch" | null>(resolve => {
    let mismatch = false;
    let result: Check | null = null;
    let rolloutPath: string | undefined;
    let previousProvider: string | undefined;
    const child = execFile(command, args, { cwd, env, timeout: 5000, maxBuffer: 512 * 1024, killSignal: "SIGKILL" },
      error => resolve(mismatch ? "identity_mismatch" : error ? null : result));
    const send = (value: object) => child.stdin?.write(JSON.stringify(value) + "\n");
    const readConfig = () => send({ id: 3, method: "config/read", params: { cwd, includeLayers: false } });
    const stop = () => { result = null; child.kill("SIGKILL"); };
    child.stdin!.on("error", stop);
    const rejectIdentity = () => { mismatch = true; stop(); };
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", line => {
      try {
        const rpc = JSON.parse(line);
        if (rpc.id === undefined) return;
        if (rpc.error) return stop();
        if (rpc.id === 1 && rpc.result) {
          send({ method: "initialized" });
          if (sessionId) send({ id: 2, method: "thread/read", params: { threadId: sessionId, includeTurns: false } });
          else readConfig();
        } else if (rpc.id === 2) {
          const { thread } = threadResult.parse(rpc.result);
          if (thread.id !== sessionId || thread.cwd !== cwd) return rejectIdentity();
          previousProvider = thread.modelProvider;
          rolloutPath = thread.path ?? undefined;
          readConfig();
        } else if (rpc.id === 3 && (!sessionId || previousProvider)) {
          const { config } = configResult.parse(rpc.result);
          const provider = config.model_provider ?? "openai";
          if (sessionId && provider !== previousProvider) return rejectIdentity();
          const definition = config.model_providers?.[provider];
          const route = definition?.base_url;
          const url = route ? new URL(route) : null;
          if (url && !["https:", "http:"].includes(url.protocol)) return stop();
          const routeHash = hash([provider, definition ?? null, config.openai_base_url, env.OPENAI_BASE_URL,
            definition?.env_key ? env[definition.env_key] : null]);
          // A provider label cannot establish the historical account. Automatic
          // compatibility is limited to a custom fixed endpoint with a bound
          // static credential; keep external/keychain auth on the legacy path.
          const credential = definition?.experimental_bearer_token || (definition?.env_key && env[definition.env_key]);
          const usableCredential = !!credential?.trim() && !/redacted|^\*+$/i.test(credential.trim());
          const missingConfiguredCredential = !!definition && (definition.env_key != null || definition.experimental_bearer_token != null) && !usableCredential;
          const knownProviderKeys = ["name", "base_url", "wire_api", "env_key", "experimental_bearer_token", "requires_openai_auth", "supports_websockets", "supports_standalone_web_search"];
          const canProve = policy && url && definition?.requires_openai_auth === false && usableCredential && Object.entries(definition).every(([key, value]) => value == null || knownProviderKeys.includes(key));
          const effectiveHash = hash(config);
          result = { provider, rolloutPath, missingConfiguredCredential, ...(url && { host: url.host }), routeHash, approvalHash: hash([routeHash, effectiveHash, policy ?? null]),
            ...(canProve && { proof: { ...policy, routeHash, effectiveHash } }) };
          child.stdin?.end();
        } else stop();
      } catch { stop(); }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "agentmesh-resume-check", version: "1" } } });
  });
}
