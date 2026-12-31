import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function init(args: string[]): number {
  if (args.length > 0) {
    console.error("usage: agentmesh init");
    return 2;
  }
  const workspace = process.cwd();
  mkdirSync(path.join(workspace, ".agentmesh"), { recursive: true });
  console.log("Initialized: .agentmesh/");
  const gitignorePath = path.join(workspace, ".gitignore");
  const existing = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, { encoding: "utf-8" })
    : "";
  const nextGitignore = agentmeshGitignoreContent(existing);
  if (nextGitignore !== existing) {
    writeFileSync(gitignorePath, nextGitignore, { encoding: "utf-8" });
    console.log("Ignored: .gitignore");
  }
  return 0;
}

function agentmeshGitignoreContent(content: string): string {
  const lines = content.split(/\r?\n/);
  const alreadyIgnoresAgentmesh = lines.some((line) => isAgentmeshIgnore(line.trim()));
  let insertedAgentmeshIgnore = alreadyIgnoresAgentmesh;
  let changed = false;
  const nextLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (isLegacyAgentmeshRunsIgnore(trimmed)) {
      changed = true;
      if (!insertedAgentmeshIgnore) {
        nextLines.push(line.replace(trimmed, agentmeshIgnoreForLegacy(trimmed)));
        insertedAgentmeshIgnore = true;
      }
      continue;
    }
    nextLines.push(line);
  }
  if (insertedAgentmeshIgnore) {
    return changed ? nextLines.join("\n") : content;
  }
  return `${content}${content && !content.endsWith("\n") ? "\n" : ""}.agentmesh/\n`;
}

function isAgentmeshIgnore(trimmedLine: string): boolean {
  return trimmedLine === ".agentmesh"
    || trimmedLine === ".agentmesh/"
    || trimmedLine === "/.agentmesh"
    || trimmedLine === "/.agentmesh/";
}

function isLegacyAgentmeshRunsIgnore(trimmedLine: string): boolean {
  return trimmedLine === ".agentmesh/runs"
    || trimmedLine === ".agentmesh/runs/"
    || trimmedLine === "/.agentmesh/runs"
    || trimmedLine === "/.agentmesh/runs/";
}

function agentmeshIgnoreForLegacy(trimmedLine: string): string {
  return trimmedLine.startsWith("/") ? "/.agentmesh/" : ".agentmesh/";
}
