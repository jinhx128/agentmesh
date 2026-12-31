import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const cliPath = fileURLToPath(new URL("../../packages/cli/src/cli.js", import.meta.url));
export const fakeServerPath = fileURLToPath(
  new URL("../fixtures/mcp/fake-server.js", import.meta.url),
);

export function makeWorkspace(): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "agentmesh-write-side-"));
  mkdirSync(path.join(workspace, ".home"), { recursive: true });
  return workspace;
}

export function runCli(
  workspace: string,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // Engine unit fixtures use the internal worker entry; public protocol is covered by client-cli-protocol.
    AGENTMESH_RUNTIME_WORKER: "1",
    HOME: path.join(workspace, ".home"),
    ...envOverrides,
  };
  if (!("AGENTMESH_CONFIG" in envOverrides)) {
    delete env.AGENTMESH_CONFIG;
  }
  return spawnSync(process.execPath, [cliPath, ...modernizeLegacyTestArgs(workspace, args)], {
    cwd: workspace,
    encoding: "utf-8",
    env,
  });
}

export function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content);
  chmodSync(filePath, 0o755);
}

export function writeConfig(workspace: string, agents: string): string {
  const configPath = path.join(workspace, "agentmesh.toml");
  const userConfigPath = path.join(workspace, ".home", ".config", "agentmesh", "config.toml");
  const split = splitUserResourceTables(agents);
  mkdirSync(path.dirname(userConfigPath), { recursive: true });
  writeFileSync(userConfigPath, "schema_version = 1\n\n" + split.user);
  writeFileSync(configPath, "schema_version = 1\n\n" + split.project);
  return configPath;
}

function splitUserResourceTables(content: string): { user: string; project: string } {
  const user: string[] = [];
  const project: string[] = [];
  let target = user;
  for (const line of content.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) {
      const table = header[1].trim();
      target = table === "capability_profiles"
        || table.startsWith("capability_profiles.")
        || table === "review_policy"
        || table.startsWith("review_policy.")
        || table === "release_policy"
        || table.startsWith("release_policy.")
        ? project
        : user;
    }
    target.push(line);
  }
  return {
    user: trimConfigFragment(user),
    project: trimConfigFragment(project),
  };
}

function trimConfigFragment(lines: string[]): string {
  return `${lines.join("\n").trim()}\n`;
}

export function workflowHash(filePath: string): string {
  return "sha256:" + createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function writeRunMutationLock(
  runDir: string,
  operation: string,
  expiresAt: Date,
): string {
  const lockDir = path.join(runDir, ".agentmesh.lock");
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(
    path.join(lockDir, "lease.json"),
    JSON.stringify(
      {
        schema_version: 1,
        operation,
        pid: 12345,
        created_at: new Date(Date.now() - 1000).toISOString(),
        expires_at: expiresAt.toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
  return lockDir;
}


const LEGACY_STAGES: Record<string, string[]> = {
  "w-4963ede2": ["plan", "decide"], "w-9d94d0db": ["review", "decide"],
  "w-f43236a0": ["plan", "execute", "review", "decide"],
  "w-218be11e": ["plan", "execute", "decide"], "w-67ef1b1f": ["review", "decide"],
  "w-1ab330ed": ["plan", "execute", "verify", "review", "decide"],
  "w-7db15660": ["plan", "execute", "review", "decide"],
};
/** Historical engine tests exercise runtime behavior; translate their input to the new public contract. */
export function modernizeLegacyTestArgs(workspace: string, input: string[]): string[] {
  const args = [...input];
  let offset = 0;
  if (args[0] === "--config") offset = 2;
  const family = args[offset], operation = args[offset + 1];
  if ((family === "flow" && operation === "run") || (family === "run" && operation?.startsWith("--"))) {
    if (family === "flow") args.splice(offset, 2, "run", "create"); else args.splice(offset, 1, "run", "create");
    const wfIndex = args.indexOf("--workflow"), fileIndex = args.indexOf("--workflow-file");
    let stages = ["plan", "execute", "review", "decide"];
    if (wfIndex >= 0) stages = LEGACY_STAGES[args[wfIndex + 1] ?? ""] ?? stages;
    else if (fileIndex >= 0) {
      try { const text = readFileSync(path.resolve(workspace, args[fileIndex + 1] ?? ""), "utf-8"); const raw = text.match(/^\s*stages\s*=\s*(\[[^\n]+\])/m)?.[1]; if (raw) stages = JSON.parse(raw); } catch {}
    }
    if (wfIndex < 0 && fileIndex < 0) args.splice(offset + 2, 0, "--workflow", "w-f43236a0");
    const converted: string[] = [], seen = new Set<string>();
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i]!;
      if (!["--plan", "--execute", "--verify", "--review", "--decide"].includes(flag)) { converted.push(flag); continue; }
      const value = args[++i]!; const type = flag.slice(2); const targets = stages.flatMap((stage, index) => stage === type ? [node(stages, index)] : []);
      if (!targets.length) { converted.push(flag, value); continue; }
      for (const target of targets) { if (!seen.has(`${target}\0${value}`)) converted.push("--assign", `${target}=${value}`); seen.add(`${target}\0${value}`); }
    }
    return converted;
  }
  if (family === "flow" || family === "packet") {
    args[offset] = "run";
    if (operation === "run") args.splice(offset, 2, "run", "create");
    for (let i = offset; i < args.length; i += 1) if (args[i] === "--stage") args[i] = "--node";
    return args;
  }
  return args;
}
function node(stages: string[], index: number): string { const type = stages[index]!; const occurrence = stages.slice(0, index + 1).filter((item) => item === type).length; return occurrence === 1 ? type : `${type}_${occurrence}`; }
