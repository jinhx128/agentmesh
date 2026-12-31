import { readFileSync } from "node:fs";

export function parseGlobalArgs(argv: string[]): { args: string[]; configPath?: string } {
  const args = [...argv];
  let configPath: string | undefined;
  if (args[0] === "--config") {
    configPath = args[1];
    if (!configPath) {
      throw new Error("--config requires a path");
    }
    args.splice(0, 2);
  }
  return { args, configPath };
}

export function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return args[index + 1];
}

export function optionValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) {
      values.push(args[index + 1]);
      index += 1;
    }
  }
  return values;
}

/** True when a value-taking option is present without a usable value. */
export function hasOptionWithoutValue(args: string[], name: string): boolean {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (value === undefined || !value.trim() || value.startsWith("--")) return true;
    index += 1;
  }
  return false;
}

export function firstPresent(args: string[], names: string[]): string | undefined {
  return names.find((name) => args.includes(name));
}

export function optionalInteger(args: string[], name: string): number | undefined {
  const value = optionValue(args, name);
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}

export function readOptionFile(args: string[], name: string): string | undefined {
  const filePath = optionValue(args, name);
  return filePath ? readFileSync(filePath, { encoding: "utf-8" }) : undefined;
}

export function positionalArgs(args: string[]): string[] {
  const output: string[] = [];
  const optionsWithValues = new Set([
    "--workspace-id", "--request-id", "--expected-revision", "--root-message-id", "--expected-primary-revision", "--after", "--limit", "--participant-id", "--coordinator-id", "--permissions-file", "--mime-type",
    "--execution-id", "--execution-revision", "--action", "--add-calls", "--add-duration-ms", "--add-calls-target",
    "--work-item-id", "--request-revision",
    "--agent",
    "--prompt",
    "--prompt-file",
    "--output-file",
    "--timeout-secs",
    "--timeout-seconds",
    "--context",
    "--context-level",
    "--stderr",
    "--model",
    "--reasoning-effort",
    "--workflow",
    "--workflow-file",
    "--expected-version",
    "--require",
    "--assign",
    "--node",
    "--plan",
    "--execute",
    "--verify",
    "--review",
    "--decide",
    "--task",
    "--task-file",
    "--title",
    "--statement",
    "--source",
    "--owner",
    "--id",
    "--status",
    "--entrypoint",
    "--reason",
    "--summary-file",
    "--related-commit",
    "--related-run-id",
    "--superseded-by-call-id",
    "--scope",
    "--context-file",
    "--diff-file",
    "--verification-file",
    "--mcp-resource",
    "--exclude-correction",
    "--run-id",
    "--review-session-mode",
    "--host-kind",
    "--conversation-scope",
    "--stage",
    "--file",
    "--attachment",
    "--text",
    "--target",
    "--output",
    "--adapter",
    "--command",
    "--arg",
    "--resource-hint",
    "--label",
    "--format",
    "--path",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      if (optionsWithValues.has(arg)) {
        index += 1;
      }
      continue;
    }
    output.push(arg);
  }
  return output;
}
