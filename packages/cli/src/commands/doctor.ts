import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { AGENTMESH_CLI_SHIM_MARKER } from "@agentmesh/runtime/src/cli-management.js";
import { buildDoctorReport } from "@agentmesh/runtime/src/doctor/readiness.js";
import { currentRuntimeVersion } from "@agentmesh/runtime/src/packet/compatibility.js";
import { loadConfigWithSources } from "@agentmesh/runtime/src/config.js";
import { listMcpResourceHints, mcpIngestionError } from "@agentmesh/runtime/src/mcp/client.js";
import { optionValues } from "../flags.js";

export interface DoctorCliReport {
  /** Entrypoint of the CLI process that produced this report. */
  path: string;
  source: "app" | "local" | "unknown";
  version: string;
  /** The `agentmesh` that PATH resolves from this shell, when one exists. */
  path_command?: string;
  path_command_app_managed?: boolean;
}

const USAGE = "usage: agentmesh doctor [--agent <agent-id>] [--skip-auth-probe] [--probe-timeout-secs <n>] [--json]";

export async function doctor(args: string[], configPath?: string): Promise<number> {
  const json = args.includes("--json");
  const skipAuthProbe = args.includes("--skip-auth-probe");
  const agents = optionValues(args, "--agent");
  const timeoutIndex = args.indexOf("--probe-timeout-secs");
  let probeTimeoutSecs: number | undefined;
  if (timeoutIndex !== -1) {
    const rawTimeout = args[timeoutIndex + 1];
    if (!rawTimeout) {
      console.error(USAGE);
      return 2;
    }
    probeTimeoutSecs = Number.parseInt(rawTimeout, 10);
    if (!/^[1-9]\d*$/.test(rawTimeout) || !Number.isSafeInteger(probeTimeoutSecs)) {
      console.error(USAGE);
      return 2;
    }
  }
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--agent" && (!args[index + 1] || args[index + 1].startsWith("--"))) {
      console.error(USAGE);
      return 2;
    }
  }
  const allowed = new Set([
    "--json",
    "--skip-auth-probe",
    "--probe-timeout-secs",
    "--agent",
  ]);
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--probe-timeout-secs" || arg === "--agent") {
      index += 1;
      continue;
    }
    if (!allowed.has(arg)) {
      positional.push(arg);
    }
  }
  if (positional.length !== 0) {
    console.error(USAGE);
    return 2;
  }
  const cli = cliSelfReport();
  let report: ReturnType<typeof buildDoctorReport> & { cli: DoctorCliReport };
  try {
    report = {
      ...buildDoctorReport(configPath, {
        probeAuth: !skipAuthProbe,
        probeTimeoutSecs,
        agents,
        providerToolDiscovery: {
          enabled: true,
          workspace: process.cwd(),
        },
      }),
      cli,
    };
    const mcpDiagnostics = await doctorMcpDiagnostics(configPath);
    report = {
      ...report,
      diagnostics: [...report.diagnostics, ...mcpDiagnostics],
      ok: report.ok && mcpDiagnostics.length === 0,
    };
  } catch (error) {
    const diagnostic = doctorConfigDiagnostic(error);
    if (json) {
      console.log(JSON.stringify({
        schema_version: 1,
        config: configPath ?? "",
        config_layers: [],
        probe_auth: !skipAuthProbe,
        ok: false,
        diagnostics: [diagnostic],
        agents: [],
        cli,
      }, null, 2));
    } else {
      console.error(diagnostic.message);
      console.error(`hint: ${diagnostic.hint}`);
    }
    return 1;
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Config: ${report.config}`);
    console.log(`CLI: ${report.cli.path || "unknown"} (${cliSourceLabel(report.cli.source)}, version ${report.cli.version})`);
    if (report.cli.path_command) {
      console.log(`PATH agentmesh: ${report.cli.path_command}${report.cli.path_command_app_managed ? " (AgentMesh.app)" : ""}`);
    }
    for (const layer of report.config_layers) {
      console.log(`Config layer: ${layer.source}\t${layer.path}`);
    }
    for (const diagnostic of report.diagnostics) {
      console.log(`Diagnostic: ${diagnostic.classification}: ${diagnostic.message}`);
      console.log(`  hint: ${diagnostic.hint}`);
    }
    for (const agent of report.agents) {
      console.log(
        `${agent.id}: ${agent.status} (source=${agent.source_layer ?? "unknown"}, readiness=${agent.readiness}, classification=${agent.classification}, help=${agent.help_probe}, version=${agent.version_probe})`,
      );
      for (const hint of agent.hints) {
        console.log(`  hint: ${hint}`);
      }
    }
  }
  return report.ok ? 0 : 1;
}

async function doctorMcpDiagnostics(configPath?: string): Promise<Array<{
  classification: string;
  message: string;
  hint: string;
}>> {
  const loaded = loadConfigWithSources(configPath);
  const diagnostics: Array<{
    classification: string;
    message: string;
    hint: string;
  }> = [];
  for (const [serverId, server] of Object.entries(loaded.config.mcp_servers).sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    try {
      await listMcpResourceHints({
        command: server.command as string,
        args: stringList(server.args),
      }, {
        resourceHintLimit: 1,
        initializeTimeoutMs: 2_000,
        listTimeoutMs: 2_000,
      });
    } catch (error) {
      diagnostics.push(
        doctorMcpDiagnostic(serverId, server.command as string, mcpIngestionError(error)),
      );
    }
  }
  return diagnostics;
}

function doctorMcpDiagnostic(serverId: string, command: string, listError: string): {
  classification: string;
  message: string;
  hint: string;
} {
  if (listError.startsWith("server_start_failed") && /\b(?:ENOENT|EACCES)\b/i.test(listError)) {
    return {
      classification: "mcp_command_missing",
      message: `MCP server ${serverId} command is not runnable: ${listError}`,
      hint: `Install the MCP server command or update mcp_servers.${serverId}.command: ${command}`,
    };
  }
  if (listError.startsWith("server_start_failed") || listError.startsWith("initialize_failed")) {
    return {
      classification: "mcp_server_start_failed",
      message: `MCP server ${serverId} could not start or initialize: ${listError}`,
      hint: `Run \`${command}\` directly and check that it starts an MCP stdio server.`,
    };
  }
  return {
    classification: "mcp_resource_list_failed",
    message: `MCP server ${serverId} resources/list failed: ${listError}`,
    hint: `Check the MCP server logs and verify \`${command}\` supports resources/list.`,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function doctorConfigDiagnostic(error: unknown): {
  classification: string;
  message: string;
  hint: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  let classification = "config_layer_error";
  let hint = "Check the referenced AgentMesh config layer and run `agentmesh agents list --json`.";
  if (message.includes("invalid agentmesh TOML")) {
    classification = "malformed_config_layer";
    hint = "Fix the TOML syntax in the reported config layer.";
  } else if (message.includes("unknown agent")) {
    classification = "unknown_agent";
    hint = "Run `agentmesh agents list --json` and use an existing agent id.";
  } else if (message.includes("duplicate agents id")) {
    classification = "duplicate_agent_id";
    hint = "Rename one agent id or keep the agent in only one config layer.";
  } else if (message.includes("duplicate mcp_servers id")) {
    classification = "duplicate_mcp_server_id";
    hint = "Rename one MCP server id or keep the server in only one config layer.";
  } else if (message.includes("references unknown agent")) {
    classification = "missing_referenced_agent";
    hint = "Add the referenced agent to user config or update the workflow default assignment.";
  }
  return { classification, message, hint };
}

function cliSelfReport(): DoctorCliReport {
  const entry = process.argv[1] ? realpathOrSelf(process.argv[1]) : "";
  const appBundled = /\/Contents\/Resources\/dist-node\/packages\/cli\/src\/cli\.js$/.test(entry);
  const pathCommand = findPathCommand("agentmesh");
  return {
    path: entry,
    source: appBundled ? "app" : entry ? "local" : "unknown",
    version: currentRuntimeVersion(),
    ...(pathCommand
      ? { path_command: pathCommand, path_command_app_managed: isAppCommandLineToolShim(pathCommand) }
      : {}),
  };
}

function cliSourceLabel(source: DoctorCliReport["source"]): string {
  if (source === "app") return "AgentMesh.app";
  if (source === "local") return "本地构建";
  return "未知";
}

function findPathCommand(command: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, command);
    try {
      const stats = statSync(candidate);
      if (stats.isFile() && (stats.mode & 0o111) !== 0) return candidate;
    } catch {
      // Not in this directory; keep searching PATH order.
    }
  }
  return undefined;
}

function isAppCommandLineToolShim(filePath: string): boolean {
  try {
    return readFileSync(filePath, "utf-8").slice(0, 400).includes(`# ${AGENTMESH_CLI_SHIM_MARKER}`);
  } catch {
    return false;
  }
}

function realpathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}
