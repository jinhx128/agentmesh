import { spawnSync } from "node:child_process";
import { detectSupportedProviderClis } from "../adapters/provider-cli-diagnostics.js";
import { discoverAdapterModels } from "../adapters/models.js";
import { resolveProviderTool } from "../adapters/provider-tools.js";
import { lookupRuntimeAdapter } from "../adapters/registry.js";
import { buildAgentProcessEnv } from "../process-env.js";
import { supportsConversationControlTool } from "./provider.js";

export interface ConversationTool {
  id: string; name: string; found: boolean; supported: boolean; version: string; diagnostic?: string; unsupportedReason?: string;
}
export interface ConversationToolModels { toolId: string; models: string[]; reasoningEfforts: string[]; diagnostic?: string }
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
  if (!["claude-code-cli", "codex-cli", "cursor-agent", "antigravity-cli", "opencode-cli"].includes(toolId)) throw new Error("UNSUPPORTED_PROFILE");
  const adapter = lookupRuntimeAdapter(toolId);
  const tool = resolveProviderTool({ id: "conversation-tool", label: adapter.label, adapter: adapter.id, command: adapter.command, args: [...adapter.args], env: [], capabilities: [] }, { enabled: true, probeTimeoutMs: 500 });
  if (!tool.ok || !tool.path) return { toolId, models: [], reasoningEfforts: ["none"], diagnostic: "工具未安装或不可执行，请先安装并登录对应 CLI。" };
  const result = discoverAdapterModels(toolId, { runCli: true, timeoutMs: 4000, providerToolDiscovery: { enabled: true } });
  const reasoningEfforts = ["none"];
  if (toolId === "claude-code-cli") {
    const help = spawnSync(tool.path, ["--help"], { encoding: "utf8", timeout: 3000, maxBuffer: 128 * 1024, windowsHide: true, env: buildAgentProcessEnv(undefined, { adapterId: toolId }) });
    const match = help.status === 0 ? help.stdout.match(/--effort\b[\s\S]{0,200}?\(([^)]+)\)/) : null;
    if (match) for (const effort of match[1].split(/[,\s]+/)) if (["low", "medium", "high", "xhigh", "max"].includes(effort)) reasoningEfforts.push(effort);
  }
  return { toolId, models: result.status === "discovered" ? result.models.slice(0, 500) : [], reasoningEfforts,
    ...(result.status === "unsupported" ? { diagnostic: result.reason } : {}) };
}
