import path from "node:path";
import { parseGlobalArgs } from "../../packages/cli/src/flags.js";
import { runCommand } from "../../packages/cli/src/commands/run.js";
import { call } from "../../packages/cli/src/commands/call.js";
import { workflowsAdd, workflowsList, workflowsRemove, workflowsShow, workflowsUpdate } from "../../packages/cli/src/commands/workflows.js";
import { agentsAdd, adaptersList, agentsList, agentsRemove, agentsShow, agentsUpdate } from "../../packages/cli/src/commands/agents.js";
import { workspacesCommand } from "../../packages/cli/src/commands/workspaces.js";
import { sessionsCommand } from "../../packages/cli/src/commands/sessions.js";
import { specCheck } from "../../packages/cli/src/commands/spec.js";
import { callsMark, callsSelect } from "../../packages/cli/src/commands/calls.js";
import { init } from "../../packages/cli/src/commands/init.js";
import { cliDetect } from "../../packages/cli/src/commands/cli-detect.js";
import { skillInstall, skillVerify } from "../../packages/cli/src/commands/skill.js";
import { mcpAdd, mcpInventory, mcpList, mcpRemove } from "../../packages/cli/src/commands/mcp.js";
import { correctionAdd, correctionList, correctionSupersede } from "../../packages/cli/src/commands/correction.js";
import { modernizeLegacyTestArgs } from "./write-side-runtime.js";

export interface InProcessCliResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Runs a CLI command function in-process with an isolated cwd/HOME and captured
 * output, for parameter-validation cases that do not need a fresh Node process.
 */
export async function captureCliRun(
  workspace: string,
  envOverrides: NodeJS.ProcessEnv,
  run: () => number | Promise<number>,
): Promise<InProcessCliResult> {
  const savedStdout = process.stdout.write;
  const savedStderr = process.stderr.write;
  const savedCwd = process.cwd();
  const touchedKeys = new Set([...Object.keys(envOverrides), "HOME", "AGENTMESH_CONFIG"]);
  const savedEnv = new Map<string, string | undefined>();
  for (const key of touchedKeys) savedEnv.set(key, process.env[key]);

  process.env.HOME = envOverrides.HOME ?? path.join(workspace, ".home");
  delete process.env.AGENTMESH_CONFIG;
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.chdir(workspace);

  const stdout: string[] = [], stderr: string[] = [];
  // Node's test runner sends serialized test events through stdout as Buffers
  // while tests run; forward non-string writes so in-process capture never
  // swallows them. CLI command output in these tests is plain strings.
  const write = (
    chunks: string[],
    saved: typeof process.stdout.write,
    stream: NodeJS.WriteStream,
  ) => function (this: unknown, chunk: unknown, encoding?: unknown, callback?: unknown) {
    if (typeof chunk !== "string") {
      return Reflect.apply(saved, stream, Array.prototype.slice.call(arguments));
    }
    chunks.push(chunk);
    if (typeof encoding === "function") encoding();
    else if (typeof callback === "function") callback();
    return true;
  } as typeof process.stdout.write;
  process.stdout.write = write(stdout, savedStdout, process.stdout);
  process.stderr.write = write(stderr, savedStderr, process.stderr);
  try {
    const status = await run();
    return { status, stdout: stdout.join(""), stderr: stderr.join("") };
  } catch (error) {
    stderr.push(`${error instanceof Error ? error.message : String(error)}\n`);
    return { status: 1, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    process.stdout.write = savedStdout;
    process.stderr.write = savedStderr;
    process.chdir(savedCwd);
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function captureSideRuntimeCli(
  workspace: string,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
): Promise<InProcessCliResult> {
  return captureCliRun(workspace, { AGENTMESH_RUNTIME_WORKER: "1", ...envOverrides }, async () => {
    const parsed = parseGlobalArgs(modernizeLegacyTestArgs(workspace, args));
    const [command, subcommand, ...rest] = parsed.args;
    if (command === "run") {
      return await runCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)), parsed.configPath);
    }
    if (command === "call") {
      return await call([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)), parsed.configPath);
    }
    if (command === "workflows") {
      if (subcommand === "list") return workflowsList(rest, parsed.configPath);
      if (subcommand === "show") return workflowsShow(rest, parsed.configPath);
      if (subcommand === "add") return workflowsAdd(rest, parsed.configPath);
      if (subcommand === "update") return workflowsUpdate(rest, parsed.configPath);
      if (subcommand === "remove") return workflowsRemove(rest, parsed.configPath);
    }
    if (command === "agents") {
      if (subcommand === "list") return agentsList(rest, parsed.configPath);
      if (subcommand === "show") return agentsShow(rest, parsed.configPath);
      if (subcommand === "add") return agentsAdd(rest, parsed.configPath);
      if (subcommand === "update") return agentsUpdate(rest, parsed.configPath);
      if (subcommand === "remove") return agentsRemove(rest);
    }
    if (command === "workspaces") {
      return workspacesCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "sessions") {
      return sessionsCommand([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    }
    if (command === "spec" && subcommand === "check") return specCheck(rest);
    if (command === "calls" && subcommand === "mark") return callsMark(rest);
    if (command === "calls" && subcommand === "select") return callsSelect(rest);
    if (command === "init") return init([subcommand, ...rest].filter((arg): arg is string => Boolean(arg)));
    if (command === "adapters" && subcommand === "list") return adaptersList(rest);
    if (command === "cli" && subcommand === "detect") return cliDetect(rest);
    if (command === "skill" && subcommand === "install") return skillInstall(rest);
    if (command === "skill" && subcommand === "verify") return skillVerify(rest);
    if (command === "mcp") {
      if (subcommand === "inventory") return await mcpInventory(rest, parsed.configPath);
      if (subcommand === "list") return mcpList(rest, parsed.configPath);
      if (subcommand === "add") return mcpAdd(rest, parsed.configPath);
      if (subcommand === "remove") return mcpRemove(rest);
    }
    if (command === "correction" && subcommand === "add") return correctionAdd(rest);
    if (command === "correction" && subcommand === "list") return correctionList(rest);
    if (command === "correction" && subcommand === "supersede") return correctionSupersede(rest);
    throw new Error(`captureSideRuntimeCli does not support command: ${command}`);
  });
}
