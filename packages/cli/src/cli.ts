#!/usr/bin/env node
import {
  adaptersList,
  agentsAdd,
  agentsList,
  agentsRemove,
  agentsShow,
  agentsUpdate,
} from "./commands/agents.js";
import { call } from "./commands/call.js";
import { attachmentsCommand } from "./commands/attachments.js";
import { runCommand } from "./commands/run.js";
import { callsMark, callsSelect } from "./commands/calls.js";
import { cliDetect } from "./commands/cli-detect.js";
import { correctionAdd, correctionList, correctionSupersede } from "./commands/correction.js";
import { doctor } from "./commands/doctor.js";
import { init } from "./commands/init.js";
import { mcpAdd, mcpInventory, mcpList, mcpRemove } from "./commands/mcp.js";
import { releaseCheckSummary } from "./commands/release-check.js";
import { reviewersList } from "./commands/reviewers.js";
import { sessionsCommand } from "./commands/sessions.js";
import { skillExport, skillInstall, skillShow, skillVerify } from "./commands/skill.js";
import { specCheck } from "./commands/spec.js";
import { studio } from "./commands/studio.js";
import { conversationsCommand, openWorkspaceCommand } from "./commands/conversations.js";
import { routeCliExecution, serviceCommand } from "./commands/service.js";
import { updateCommand } from "./commands/update.js";
import { versionCommand } from "./commands/version.js";
import { workspacesCommand } from "./commands/workspaces.js";
import { workspaceClientCommand } from "./commands/workspace-client.js";
import { workflowsAdd, workflowsList, workflowsRemove, workflowsShow, workflowsUpdate } from "./commands/workflows.js";
import { parseGlobalArgs } from "./flags.js";
import { withInvocationScope } from "@agentmesh/runtime/src/invocations/call-scope.js";

const HELP_FLAGS = new Set(["--help", "-h"]);

const COMMAND_USAGE_LINES = [
  "--version",
  "version [--json]",
  "service start|status|stop [--json]",
  "help [command]",
  "init",
  "agents list [--json]",
  "agents show <agent-id> [--json]",
  "agents add --adapter <adapter> --model <model-or-alias> [--timeout-seconds <n>] [--context-level full|skills|lean] [--skip-verify] [--reasoning-effort <value>] [--label <label>]",
  "agents update <agent-id> [--adapter <adapter>] [--model <model-or-alias>] [--timeout-seconds <n>|--clear-timeout-seconds] [--context-level full|skills|lean] [--skip-verify] [--reasoning-effort <value>] [--label <label>]",
  "agents remove <agent-id>",
  "adapters list",
  "attachments import --stdin [--name <file>] [--json]",
  "call --agent <agent-id> [--prompt <text>] [--prompt-file <path>] [--file <path> ...] [--attachment <id> ...] [--output-file <path>] [--timeout-secs <n>] [--title <title>] [--comparison-group <id>] [--context full|skills|lean] [--json] [--stderr summary|full]",
  "cli detect [--json]",
  "calls mark <call-id> --status accepted|rejected [--reason <text>] [--summary-file <path>] [--json]",
  "calls select <call-id> [--reason <text>] [--summary-file <path>] [--json]",
  "workspaces open <path> [--json]",
  "workspaces list [--json]",
  "conversations create --file <input.json> [--request-id <id>] [--json]",
  "conversations list [--workspace-id <id>] [--json]",
  "conversations show <id> --workspace-id <id> [--json]",
  "conversations status <id> --workspace-id <id> [--json]",
  "conversations invite <id> --workspace-id <id> --file <invite.json> --expected-revision <n> [--request-id <id>] [--json]",
  "conversations send <id> --workspace-id <id> --text <text> [--participant-id <id> ... --expected-primary-revision <n>] [--request-id <id>] [--json]",
  "conversations command <id> --workspace-id <id> --file <command.json> --expected-revision <n> [--request-id <id>] [--json]",
  "conversations execution <id> --workspace-id <id> --execution-id <id> --action <pause|resume|cancel> --execution-revision <n> --expected-revision <n> [--text <reply>] [--add-calls <n> --add-calls-target coordinator|<participant-id> --add-duration-ms <n>] [--request-id <id>] [--json]",
  "conversations close <id> --workspace-id <id> <--execution-id <id>|--work-item-id <id>> --request-revision <n> --expected-revision <n> [--request-id <id>] [--json]",
  "conversations events <id> --workspace-id <id> [--after <sequence>] [--limit <n>] [--follow] [--json]",
  ...["pause", "delete"].map(command => `conversations ${command} <id> --workspace-id <id> --expected-revision <n> [--request-id <id>] [--json]`),
  "conversations resume <id> --workspace-id <id> --expected-revision <n> [--root-message-id <id> ... | --queue-only] [--request-id <id>] [--json]",
  "workspaces add <path> [--label <label>] [--json]",
  "workspaces enable <workspace-id> [--json]",
  "workspaces disable <workspace-id> [--json]",
  "correction add --scope <scope> --statement <text> [--id <id>] [--source <source>] [--owner <owner>] [--json]",
  "correction list [--status <active|superseded>] [--scope <scope>] [--json]",
  "correction supersede <correction-id> --statement <text> [--scope <scope>] [--id <replacement-id>] [--source <source>] [--owner <owner>] [--json]",
  "run create --workflow <id>|--workflow-file <path> [--require reproduce|verify|handoff ...] [--assign <node>=<agent> ...] --task <text>|--task-file <path> [--file <path> ...] [--attachment <id> ...] [--title <title>] [--run-id <id>] [--timeout-seconds <n>] [--review-session-mode <auto|interactive_continuous|independent>] [--host-kind <host-kind>] [--conversation-scope <amscope_v1:uuid>] [--user-gate] [--context-file <path> ...] [--diff-file <path>] [--verification-file <path>] [--scope <pathspec> ...] [--mcp-resource <server-id>:<resource-uri> ...] [--include-spec] [--exclude-correction <id> ...]",
  "run dispatch <run> --node <node|all> [--timeout-secs <n>]",
  "run retry <run> [--node <node>] [--timeout-secs <n>]",
  "run resume <run> [--node <node>] [--timeout-secs <n>]",
  "run status <run> [--json]",
  "run events <run> [--json]",
  "run prompt <run> --node <node>",
  "run attach <run> --node <node> [--text <text>|--file <path>] [--agent <id-or-current>]",
  "run validate <run> [--json]",
  "run validate --workspace [--json]",
  "run artifacts <run> [--json]",
  "run read <run> --workspace-id <id> --path <relative-artifact> [--json]",
  "workflows list [--json]",
  "workflows show <workflow-id> [--json]",
  "workflows add <workflow-file>",
  "workflows update <workflow-id> <workflow-file>",
  "workflows remove <workflow-id>",
  "mcp list [--json]",
  "mcp add <server-id> --command <command> [--arg <arg> ...] [--resource-hint <uri> ...]",
  "mcp remove <server-id>",
  "mcp inventory [--json]",
  "release-check summary <run> [--write] [--json]",
  "reviewers list [--json]",
  "sessions scope create --host <host> [--json]",
  "sessions list [--json]",
  "sessions inspect <session-ref> [--json]",
  "sessions close <session-ref> [--json]",
  "sessions close --scope <scope-ref> [--json]",
  "sessions purge --expired [--json]",
  "doctor [--agent <agent-id> ...] [--skip-auth-probe] [--probe-timeout-secs <n>] [--json]",
  "skill show",
  "skill export [--format markdown]",
  "skill install --target <host> [--force]",
  "skill verify --target <host> [--json]",
  "spec check [--path <path>] [--json]",
  "studio [--host <host>] [--port <port>] [--workspace <path>] [--no-open]",
  "update check [--json]",
  "update install --target <cli|desktop> [--dry-run] [--json]",
];

const COMMAND_HELP_TOPICS = Array.from(new Set(COMMAND_USAGE_LINES.flatMap((line) => {
  const words = commandWordsFromUsage(line);
  return words.map((_, index) => words.slice(0, index + 1).join(" "));
}))).sort((left, right) => right.split(" ").length - left.split(" ").length);

if (process.env.AGENTMESH_RUNTIME_WORKER === "1" && process.env.AGENTMESH_ACTIVITY_AUTHORITY) process.umask(0o077);

async function main(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseGlobalArgs(argv);
  const [command, subcommand, ...rest] = parsed.args;
  try {
    const helpTopic = helpTopicFromArgs(parsed.args);
    if (helpTopic) {
      return printHelp(helpTopic);
    }
    if (command === "--version" || command === "-v") {
      return versionCommand([]);
    }
    if (command === "version") {
      return versionCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "rooms") { console.error("REMOVED_COMMAND: 请使用 agentmesh conversations，旧数据不自动导入"); return 2; }
    if (command === "conversations") return await conversationsCommand([subcommand, ...rest].filter((a): a is string => Boolean(a)));
    if (command === "workspaces" && subcommand === "open") return await openWorkspaceCommand(rest);
    if (command === "workspaces" && process.env.AGENTMESH_RUNTIME_WORKER !== "1") return await workspaceClientCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    if (["flow", "packet", "preset"].includes(command)) {
      console.error(`REMOVED_COMMAND: ${command} 已移除；请使用 agentmesh run 或 agentmesh call`);
      return 2;
    }
    if (["call", "run", "calls", "release-check"].includes(command)) {
      const known = new Set(COMMAND_USAGE_LINES.filter(line => line.startsWith(command + " ")).flatMap(line => line.match(/--[a-z-]+/g) ?? []));
      for (let i = 1; i < parsed.args.length; i++) {
        const arg = parsed.args[i];
        if (!arg.startsWith("--")) continue;
        if (!known.has(arg) && !["--request-id", "--conversation-id", "--work-item-id"].includes(arg)) { console.error(`unsupported option: ${arg}`); return 2; }
        if (!["--json", "--user-gate", "--include-spec", "--write"].includes(arg)) i++;
      }
    }
    const runtimeResult = await routeCliExecution(parsed.args, parsed.configPath);
    if (runtimeResult !== undefined) return runtimeResult;
    if (command === "init") {
      return init([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "agents" && subcommand === "list") {
      return agentsList(rest, parsed.configPath);
    }
    if (command === "agents" && subcommand === "show") {
      return agentsShow(rest, parsed.configPath);
    }
    if (command === "agents" && subcommand === "add") {
      return agentsAdd(rest, parsed.configPath);
    }
    if (command === "agents" && subcommand === "update") {
      return agentsUpdate(rest, parsed.configPath);
    }
    if (command === "agents" && subcommand === "remove") {
      return agentsRemove(rest);
    }
    if (command === "adapters" && subcommand === "list") {
      return adaptersList(rest);
    }
    if (command === "attachments" && subcommand === "import") {
      return await attachmentsCommand([subcommand, ...rest]);
    }
    if (command === "call") {
      return call([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)), parsed.configPath);
    }
    if (command === "cli" && subcommand === "detect") {
      return cliDetect(rest);
    }
    if (command === "calls" && subcommand === "mark") {
      return callsMark(rest);
    }
    if (command === "calls" && subcommand === "select") {
      return callsSelect(rest);
    }
    if (command === "workspaces") {
      return workspacesCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "correction" && subcommand === "add") {
      return correctionAdd(rest);
    }
    if (command === "correction" && subcommand === "list") {
      return correctionList(rest);
    }
    if (command === "correction" && subcommand === "supersede") {
      return correctionSupersede(rest);
    }
    if (command === "run") {
      return runCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)), parsed.configPath);
    }
    if (command === "workflows" && subcommand === "list") {
      return workflowsList(rest, parsed.configPath);
    }
    if (command === "workflows" && subcommand === "show") {
      return workflowsShow(rest, parsed.configPath);
    }
    if (command === "workflows" && subcommand === "add") {
      return workflowsAdd(rest, parsed.configPath);
    }
    if (command === "workflows" && subcommand === "update") {
      return workflowsUpdate(rest, parsed.configPath);
    }
    if (command === "workflows" && subcommand === "remove") {
      return workflowsRemove(rest, parsed.configPath);
    }
    if (command === "mcp" && subcommand === "inventory") {
      return await mcpInventory(rest, parsed.configPath);
    }
    if (command === "mcp" && subcommand === "list") {
      return mcpList(rest, parsed.configPath);
    }
    if (command === "mcp" && subcommand === "add") {
      return mcpAdd(rest, parsed.configPath);
    }
    if (command === "mcp" && subcommand === "remove") {
      return mcpRemove(rest);
    }
    if (command === "release-check" && subcommand === "summary") {
      return releaseCheckSummary(rest);
    }
    if (command === "reviewers" && subcommand === "list") {
      return reviewersList(rest, parsed.configPath);
    }
    if (command === "sessions") {
      return sessionsCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "doctor") {
      return doctor([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)), parsed.configPath);
    }
    if (command === "skill" && subcommand === "show") {
      return skillShow(rest);
    }
    if (command === "skill" && subcommand === "export") {
      return skillExport(rest);
    }
    if (command === "skill" && subcommand === "install") {
      return skillInstall(rest);
    }
    if (command === "skill" && subcommand === "verify") {
      return skillVerify(rest);
    }
    if (command === "spec" && subcommand === "check") {
      return specCheck(rest);
    }
    if (command === "studio") {
      return await studio([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)), parsed.configPath);
    }
    if (command === "service") {
      return await serviceCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "update") {
      return await updateCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  usage();
  return 2;
}

function usage(): void {
  console.error(
    [
      "usage: agentmesh [--config <path>] <command>",
      "commands:",
      ...COMMAND_USAGE_LINES.map((line) => `  ${line}`),
    ].join("\n"),
  );
}

function helpTopicFromArgs(args: string[]): string[] | undefined {
  if (args.length === 0) {
    return undefined;
  }
  if (args[0] === "help") {
    return helpTopicFromTokens(args.slice(1).filter((arg) => !HELP_FLAGS.has(arg)));
  }
  const helpIndex = args.findIndex((arg) => HELP_FLAGS.has(arg));
  if (helpIndex === -1) {
    return undefined;
  }
  return helpTopicFromTokens(args.slice(0, helpIndex));
}

function commandWordsFromUsage(line: string): string[] {
  const tokens = line.split(/\s+/).filter(Boolean);
  if (tokens[0]?.startsWith("--")) {
    return [tokens[0]];
  }
  const words: string[] = [];
  for (const token of tokens) {
    if (token.startsWith("[") || token.startsWith("<") || token.startsWith("--")) {
      break;
    }
    words.push(token);
  }
  return words;
}

function helpTopicFromTokens(tokens: string[]): string[] {
  if (tokens.length === 0) {
    return [];
  }
  const candidates = new Set(tokens.map((_, index) => tokens.slice(0, index + 1).join(" ")));
  const match = COMMAND_HELP_TOPICS.find((topic) => candidates.has(topic));
  if (match) {
    return match.split(" ");
  }
  const firstOptionIndex = tokens.findIndex((arg) => arg.startsWith("-"));
  return firstOptionIndex > 0 ? tokens.slice(0, firstOptionIndex) : tokens;
}

function printHelp(topicParts: string[]): number {
  if (topicParts.length === 0) {
    usage();
    return 0;
  }
  const topic = topicParts.join(" ");
  const matches = COMMAND_USAGE_LINES.filter((line) => line === topic
    || line.startsWith(`${topic} `)
    || line.startsWith(`${topic} [`));
  if (matches.length === 0) {
    console.error(`unknown help topic: ${topic}`);
    usage();
    return 2;
  }
  if (matches.length === 1) {
    console.error(`usage: agentmesh ${matches[0]}`);
    return 0;
  }
  console.error([
    `usage: agentmesh ${topic} <command>`,
    "commands:",
    ...matches.map((line) => `  ${line}`),
  ].join("\n"));
  return 0;
}

if (process.env.AGENTMESH_RUNTIME_WORKER === "1") {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  try { process.exitCode = await withInvocationScope({ signal: controller.signal }, () => main()); }
  finally { process.off("SIGTERM", abort); process.off("SIGINT", abort); }
} else {
  process.exitCode = await main();
}
