import { CONTEXT_LEVELS, type ContextLevel } from "@agentmesh/core";
import { listAdapters } from "@agentmesh/runtime/src/adapters.js";
import {
  createAgentRegistration,
  deleteAgentRegistration,
  updateAgentRegistration,
  type AgentLifecycleRuntimeResult,
} from "@agentmesh/runtime/src/agents/lifecycle.js";
import { listAgents as listSdkAgents } from "@agentmesh/sdk";
import { hasOptionWithoutValue, optionalInteger, optionValue, positionalArgs } from "../flags.js";

const AGENTS_ADD_USAGE = "usage: agentmesh agents add --adapter <adapter> --model <model-or-alias> [--timeout-seconds <n>] [--context-level full|skills|lean] [--skip-verify]";
const AGENTS_UPDATE_USAGE = "usage: agentmesh agents update <agent-id> [--adapter <adapter>] [--model <model-or-alias>] [--timeout-seconds <n>|--clear-timeout-seconds] [--context-level full|skills|lean] [--skip-verify] [--reasoning-effort <value>] [--label <label>]";

export function agentsList(args: string[], configPath?: string): number {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  if (positional.length !== 0) {
    console.error("usage: agentmesh agents list [--json]");
    return 2;
  }
  const sortedAgents = listSdkAgents({ configPath, cwd: process.cwd() });
  if (json) {
    console.log(JSON.stringify(sortedAgents, null, 2));
    return 0;
  }
  for (const agent of sortedAgents) {
    const details: string[] = [];
    if (agent.model) {
      details.push(`model=${agent.model}`);
    }
    if (agent.reasoning_effort) {
      details.push(`reasoning=${agent.reasoning_effort}`);
    }
    details.push(`context=${agent.context_level ?? "full"}`);
    console.log(`${agent.id}\t${agent.label}\t${details.join("\t")}`);
  }
  return 0;
}

export function agentsShow(args: string[], configPath?: string): number {
  const json = args.includes("--json");
  const positional = positionalArgs(args.filter((arg) => arg !== "--json"));
  const agentId = positional[0];
  if (!agentId || positional.length !== 1) {
    console.error("usage: agentmesh agents show <agent-id> [--json]");
    return 2;
  }
  const agent = listSdkAgents({ configPath, cwd: process.cwd() }).find((candidate) => candidate.id === agentId);
  if (!agent) {
    console.error(`agent not found: ${agentId}`);
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(agent, null, 2));
    return 0;
  }
  console.log(`id=${agent.id}`);
  console.log(`label=${agent.label}`);
  console.log(`adapter=${agent.adapter}`);
  return 0;
}

export function agentsAdd(args: string[], configPath?: string): number {
  if (rejectScope(args)) {
    return 2;
  }
  const positional = positionalArgs(args);
  const adapter = optionValue(args, "--adapter");
  const model = optionValue(args, "--model");
  if (!adapter || !model) {
    console.error(AGENTS_ADD_USAGE);
    return 2;
  }
  if (positional.length !== 0) {
    console.error(AGENTS_ADD_USAGE);
    return 2;
  }
  const contextLevel = contextLevelOption(args);
  if (contextLevel === null) {
    console.error(AGENTS_ADD_USAGE);
    return 2;
  }
  const timeoutSeconds = optionalInteger(args, "--timeout-seconds");
  if (hasOptionWithoutValue(args, "--timeout-seconds") || Number.isNaN(timeoutSeconds)) {
    console.error(AGENTS_ADD_USAGE);
    return 2;
  }
  return printLifecycleResult(createAgentRegistration({
    adapter,
    model,
    label: optionValue(args, "--label"),
    reasoningEffort: optionValue(args, "--reasoning-effort"),
    timeoutSeconds,
    ...(contextLevel === undefined ? {} : { contextLevel }),
    skipVerify: args.includes("--skip-verify"),
  }, { configPath, cwd: process.cwd() }));
}

/** `--context-level full|skills|lean`; undefined when absent, null when invalid. */
function contextLevelOption(args: string[]): ContextLevel | undefined | null {
  const value = optionValue(args, "--context-level");
  if (value === undefined) return args.includes("--context-level") ? null : undefined;
  return (CONTEXT_LEVELS as readonly string[]).includes(value) ? value as ContextLevel : null;
}

export function agentsUpdate(args: string[], configPath?: string): number {
  if (rejectScope(args)) {
    return 2;
  }
  const positional = positionalArgs(args);
  const agentId = positional[0];
  const contextLevel = contextLevelOption(args);
  const clearTimeout = args.includes("--clear-timeout-seconds");
  const timeoutSeconds = optionalInteger(args, "--timeout-seconds");
  if (
    !agentId ||
    positional.length !== 1 ||
    contextLevel === null ||
    hasOptionWithoutValue(args, "--timeout-seconds") ||
    Number.isNaN(timeoutSeconds) ||
    (clearTimeout && args.includes("--timeout-seconds"))
  ) {
    console.error(AGENTS_UPDATE_USAGE);
    return 2;
  }
  return printLifecycleResult(updateAgentRegistration(agentId, {
    ...(optionValue(args, "--adapter") ? { adapter: optionValue(args, "--adapter") } : {}),
    ...(optionValue(args, "--model") ? { model: optionValue(args, "--model") } : {}),
    ...(optionValue(args, "--label") ? { label: optionValue(args, "--label") } : {}),
    ...(optionValue(args, "--reasoning-effort") ? { reasoningEffort: optionValue(args, "--reasoning-effort") } : {}),
    ...(clearTimeout ? { timeoutSeconds: null } : timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(contextLevel === undefined ? {} : { contextLevel }),
    skipVerify: args.includes("--skip-verify"),
  }, { configPath, cwd: process.cwd() }));
}

export function agentsRemove(args: string[]): number {
  if (rejectScope(args)) {
    return 2;
  }
  const positional = positionalArgs(args);
  const agentId = positional[0];
  if (!agentId || positional.length !== 1) {
    console.error("usage: agentmesh agents remove <agent-id>");
    return 2;
  }
  return printLifecycleResult(deleteAgentRegistration(agentId, { cwd: process.cwd() }));
}

export function adaptersList(args: string[]): number {
  if (args.length !== 0) {
    console.error("usage: agentmesh adapters list");
    return 2;
  }
  for (const adapter of listAdapters()) {
    console.log(`${adapter.name}\t${adapter.description}`);
  }
  return 0;
}

function rejectScope(args: string[]): boolean {
  if (!args.includes("--scope")) {
    return false;
  }
  console.error("agents are global user-level resources; --scope is not supported");
  return true;
}

function printLifecycleResult(result: AgentLifecycleRuntimeResult): number {
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  return result.exitCode;
}
