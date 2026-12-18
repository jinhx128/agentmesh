import {
  formatWorkflow,
  getWorkflow,
  listWorkflows,
  workflowSearchDirs,
} from "@agentmesh/runtime/src/workflow/registry.js";
import {
  createWorkflowFromFile,
  deleteWorkflowFile,
  updateWorkflowFromFile,
  workflowVersion,
} from "@agentmesh/runtime/src/workflow/mutations.js";

import { optionValue, positionalArgs } from "../flags.js";

export function workflowsList(args: string[], configPath?: string): number {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  if (positional.length !== 0) {
    console.error("usage: agentmesh workflows list [--json]");
    return 2;
  }
  const workflows = listWorkflows(workflowSearchDirs(process.cwd(), configPath)).map((workflow) => ({ ...workflow, version: workflowVersion(workflow) }));
  if (json) {
    console.log(JSON.stringify(workflows, null, 2));
  } else {
    for (const workflow of workflows) {
      console.log(
        [
          workflow.workflowId,
          workflow.source,
          workflow.stages.join(", "),
          workflow.name,
        ].join("\t"),
      );
    }
  }
  return 0;
}

export function workflowsShow(args: string[], configPath?: string): number {
  const json = args.includes("--json");
  const positional = args.filter((arg) => arg !== "--json");
  const workflowId = positional[0];
  if (!workflowId || positional.length !== 1) {
    console.error("usage: agentmesh workflows show <workflow-id> [--json]");
    return 2;
  }
  const workflow = ({ ...getWorkflow(workflowId, workflowSearchDirs(process.cwd(), configPath)), version: workflowVersion(getWorkflow(workflowId, workflowSearchDirs(process.cwd(), configPath))) });
  if (json) {
    console.log(JSON.stringify(workflow, null, 2));
  } else {
    process.stdout.write(formatWorkflow(workflow as unknown as Parameters<typeof formatWorkflow>[0]));
  }
  return 0;
}

export function workflowsAdd(args: string[], configPath?: string): number {
  if (rejectScope(args)) return 2;
  const positional = positionalArgs(args);
  const workflowPath = positional[0];
  if (!workflowPath || positional.length !== 1) { console.error("usage: agentmesh workflows add <workflow-file>"); return 2; }
  const result = createWorkflowFromFile(workflowPath, { configPath });
  console.log(`Added workflow: ${result.workflowId}`); console.log(`Workflow file: ${result.path}`); console.log(`Version: ${result.version}`);
  return 0;
}

export function workflowsUpdate(args: string[], configPath?: string): number {
  if (rejectScope(args)) return 2;
  const positional = positionalArgs(args);
  const workflowId = positional[0], workflowPath = positional[1];
  if (!workflowId || !workflowPath || positional.length !== 2) { console.error("usage: agentmesh workflows update <workflow-id> <workflow-file>"); return 2; }
  const result = updateWorkflowFromFile(workflowId, workflowPath, { configPath, expectedVersion: optionValue(args, "--expected-version") });
  console.log(`Updated workflow: ${result.workflowId}`); console.log(`Workflow file: ${result.path}`); console.log(`Version: ${result.version}`);
  return 0;
}

export function workflowsRemove(args: string[], configPath?: string): number {
  if (rejectScope(args)) return 2;
  const positional = positionalArgs(args);
  const workflowId = positional[0];
  if (!workflowId || positional.length !== 1) { console.error("usage: agentmesh workflows remove <workflow-id> [--expected-version <version>]"); return 2; }
  const result = deleteWorkflowFile(workflowId, { configPath, expectedVersion: optionValue(args, "--expected-version") });
  console.log(`Removed workflow: ${result.workflowId}`); console.log(`Workflow file: ${result.path}`);
  return 0;
}

function rejectScope(args: string[]): boolean {
  if (!args.includes("--scope")) {
    return false;
  }
  console.error("workflows are global user-level resources; --scope is not supported");
  return true;
}
