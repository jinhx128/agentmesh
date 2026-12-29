import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { detectSupportedProviderClis } from "../adapters/provider-cli-diagnostics.js";
import { discoverAdapterModels } from "../adapters/models.js";
import { resolveProviderTool } from "../adapters/provider-tools.js";
import { lookupRuntimeAdapter } from "../adapters/registry.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { supportsConversationControlTool } from "./provider.js";
import { antigravityConversationCatalog } from "./antigravity.js";

export interface ConversationTool {
  id: string; name: string; found: boolean; supported: boolean; version: string; diagnostic?: string; unsupportedReason?: string;
}
export interface ConversationToolModels { toolId: string; models: string[]; reasoningEfforts: string[]; modelReasoningEfforts?: Record<string, string[]>; modelLabels?: Record<string, string>; diagnostic?: string; diagnosticCode?: "PROFILE_UNAVAILABLE" | "PROVIDER_AUTH_REQUIRED" }
/** Called only in the bounded discovery worker, never in the HTTP event loop. */
export function conversationTools(): { tools: ConversationTool[] } {
  return { tools: detectSupportedProviderClis({ enabled: true, versionTimeoutMs: 2000, probeTimeoutMs: 1000 }).tools.map(tool => {
    const supported = supportsConversationControlTool(tool.adapter);
    return {
      id: tool.adapter, name: tool.label, found: tool.found, supported, version: tool.version,
      ...(tool.diagnostic ? { diagnostic: tool.diagnostic } : {}),
      ...(tool.found && !supported ? { unsupportedReason: "当前会话协议尚未验证此工具，暂不可选择。" } : {}),
    };
  }) };
}
export function conversationToolModels(toolId: string): ConversationToolModels {
  if (!["claude-code-cli", "codex-cli", "antigravity-cli", "opencode-cli"].includes(toolId)) throw new Error("UNSUPPORTED_PROFILE");
  const adapter = lookupRuntimeAdapter(toolId);
  const tool = resolveProviderTool({ id: "conversation-tool", label: adapter.label, adapter: adapter.id, command: adapter.command, args: [...adapter.args], env: [] }, { enabled: true, probeTimeoutMs: 500 });
  if (!tool.ok || !tool.path) return { toolId, models: [], reasoningEfforts: ["none"], diagnostic: "工具未安装或不可执行，请先安装并登录对应 CLI。" };
  if (toolId === "antigravity-cli") {
    try {
      const catalog = antigravityConversationCatalog(tool.path, Object.fromEntries(Object.entries(buildAgentProcessEnv(undefined, { adapterId: toolId })).filter((entry): entry is [string, string] => entry[1] !== undefined)));
      return { toolId, ...catalog, reasoningEfforts: [...new Set(Object.values(catalog.modelReasoningEfforts).flat())] };
    } catch (error) {
      const auth = error instanceof Error && error.message === "PROVIDER_AUTH_REQUIRED";
      return { toolId, models: [], reasoningEfforts: ["none"], diagnosticCode: auth ? "PROVIDER_AUTH_REQUIRED" : "PROFILE_UNAVAILABLE",
        diagnostic: auth ? "Antigravity CLI 需要重新登录，完成后请刷新工具目录。" : "Antigravity 模型目录读取失败，请检查 CLI 登录与网络后刷新。" };
    }
  }
  const result = discoverAdapterModels(toolId, { runCli: true, timeoutMs: 4000, providerToolDiscovery: { enabled: true } });
  const models = result.status === "discovered" ? result.models.slice(0, 500) : [];
  const { modelReasoningEfforts, diagnostic } = conversationReasoningEfforts(toolId, tool.path, models);
  const reasoningEfforts = [...new Set(["none", ...Object.values(modelReasoningEfforts).flat()])];
  const modelLabels = result.status === "discovered" ? result.modelLabels : undefined;
  return { toolId, models, reasoningEfforts, modelReasoningEfforts,
    ...(modelLabels && Object.keys(modelLabels).length ? { modelLabels } : {}),
    ...(result.status === "unsupported" ? { diagnostic: "模型目录读取失败，请检查 CLI 登录与网络后刷新。", diagnosticCode: "PROFILE_UNAVAILABLE" as const }
      : diagnostic ? { diagnostic, diagnosticCode: "PROFILE_UNAVAILABLE" as const } : {}) };
}

const OPENCODE_CATALOG_POLLS = 10;
const OPENCODE_CATALOG_POLL_MS = 300;

function probeOpenCodeCatalog(command: string): Array<Record<string, unknown>> | undefined {
  const helper = fileURLToPath(new URL("./opencode-probe.js", import.meta.url));
  if (!existsSync(helper)) return undefined;
  const result = spawnSync(process.execPath, [helper, command], {
    encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    env: buildAgentProcessEnv(undefined, { adapterId: "opencode-cli" }),
  });
  if (result.status !== 0) return undefined;
  try {
    const payload = JSON.parse(result.stdout ?? "") as { models?: unknown };
    return Array.isArray(payload.models) ? payload.models as Array<Record<string, unknown>> : undefined;
  } catch {
    return undefined;
  }
}

/** Read metadata only. Never invoke a model or infer support from another model. */
export function conversationReasoningEfforts(toolId: string, command: string, models: string[], injectedRun?: (args: string[]) => {
  status: number | null; stdout: string;
}, sleep = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }): { modelReasoningEfforts: Record<string, string[]>; diagnostic?: string } {
  const run = injectedRun ?? ((args: string[]) => {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: buildAgentProcessEnv(undefined, { adapterId: toolId }) });
    return { status: result.status, stdout: result.stdout ?? "" };
  });
  const efforts = Object.fromEntries(models.map(model => [model, ["none"]]));
  const unavailable = () => ({ modelReasoningEfforts: efforts, diagnostic: "思考强度目录读取失败，请刷新工具目录后重试。" });
  const add = (model: string, values: unknown[]) => {
    if (!Object.hasOwn(efforts, model)) return;
    efforts[model] = [...new Set(["none", ...values.filter((value): value is string => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(value)).slice(0, 32)])];
  };
  try {
    if (toolId === "claude-code-cli") {
      const help = run(["--help"]);
      const match = help.status === 0 ? help.stdout.match(/--effort\b[\s\S]{0,200}?\(([^)]+)\)/) : null;
      if (!match) return unavailable();
      if (match) for (const model of models) add(model, match[1].split(/[,\s]+/).filter(value => ["low", "medium", "high", "xhigh", "max"].includes(value)));
    } else if (toolId === "codex-cli") {
      const result = run(["debug", "models"]);
      if (result.status !== 0) return unavailable();
      const catalog = result.status === 0 ? JSON.parse(result.stdout) : {};
      if (!Array.isArray(catalog.models)) return unavailable();
      for (const model of Array.isArray(catalog.models) ? catalog.models : []) {
        if (!model || ["hide", "hidden"].includes(model.visibility)) continue;
        if (Array.isArray(model.supported_reasoning_levels)) add(model.slug ?? model.id, model.supported_reasoning_levels.map((level: { effort?: unknown } | null) => level?.effort));
      }
    } else if (toolId === "opencode-cli") {
      const version = run(["--version"]);
      if (version.status !== 0) return unavailable();
      if (!/^(?:opencode\s+v?)?2\./i.test(version.stdout.trim())) return { modelReasoningEfforts: efforts };
      const readCatalog = (result: { status: number | null; stdout: string }) => {
        if (result.status !== 0) return undefined;
        try {
          const catalog = JSON.parse(result.stdout) as { data?: unknown };
          return Array.isArray(catalog.data) ? catalog.data as Array<Record<string, unknown>> : undefined;
        } catch {
          return undefined;
        }
      };
      const hasVariants = (catalog: Array<Record<string, unknown>> | undefined) =>
        Array.isArray(catalog) && catalog.some(model => model && Array.isArray(model.variants) && model.variants.length > 0);
      let catalog: Array<Record<string, unknown>> | undefined;
      if (!injectedRun) {
        // Use a bounded private server instead of the CLI's background service.
        catalog = probeOpenCodeCatalog(command);
      } else {
        catalog = readCatalog(run(["api", "GET", "/api/model"]));
        if (catalog && (catalog.length === 0 || !hasVariants(catalog))) {
          // OpenCode only activates provider catalogs after a location has a session,
          // so a fresh service reports no models or models without variants. Create
          // a transient probe session, read the same catalog the CLI uses, then
          // remove the probe.
          const created = run(["api", "POST", "/api/session", "--data", JSON.stringify({ title: "agentmesh-model-catalog-probe" })]);
          let probeId: string | undefined;
          try {
            const payload = created.status === 0 ? JSON.parse(created.stdout) as { data?: { id?: unknown } } : undefined;
            probeId = typeof payload?.data?.id === "string" ? payload.data.id : undefined;
          } catch { probeId = undefined; }
          if (probeId) {
            try {
              // The session only starts the activation; the provider catalog lands a few
              // hundred milliseconds later. Re-read until variants appear, or a bounded
              // number of attempts passes, instead of trusting the first read.
              for (let attempt = 0; attempt < OPENCODE_CATALOG_POLLS; attempt++) {
                if (attempt) sleep(OPENCODE_CATALOG_POLL_MS);
                const next = readCatalog(run(["api", "GET", "/api/model"]));
                if (next) catalog = next;
                if (hasVariants(next)) break;
              }
            }
            finally { run(["api", "DELETE", `/api/session/${encodeURIComponent(probeId)}`]); }
          }
        }
      }
      if (!catalog) return unavailable();
      for (const model of catalog) {
        if (!model || model.enabled !== true || !Array.isArray(model.variants)) continue;
        add(`${model.providerID}/${model.id}`, model.variants.map((variant: { id?: unknown } | null) => variant?.id));
      }
    }
  } catch { return unavailable(); }
  return { modelReasoningEfforts: efforts };
}
