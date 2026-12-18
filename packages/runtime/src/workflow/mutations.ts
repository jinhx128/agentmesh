import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  BUILTIN_WORKFLOWS,
  findRegistryWorkflow,
  generateWorkflowRegistrationId,
  listWorkflows,
  loadWorkflowFile,
  workflowRegistryDirForWrite,
  workflowSearchDirs,
  type Workflow,
} from "./registry.js";

export interface WorkflowMutationOptions { cwd?: string; configPath?: string; expectedVersion?: string; }
export interface WorkflowMutationResult { workflowId: string; path: string; version: string; }

export function workflowVersion(workflow: Workflow): string {
  if (workflow.source === "builtin") return `builtin:${workflow.workflowRecipeVersion}:${workflow.workflowId}`;
  if (!workflow.path) throw new Error(`workflow ${workflow.workflowId} has no readable source`);
  return `sha256:${createHash("sha256").update(readFileSync(workflow.path)).digest("hex")}`;
}

export function createWorkflowFromFile(sourcePath: string, options: WorkflowMutationOptions = {}): WorkflowMutationResult {
  const cwd = options.cwd ?? process.cwd();
  const registryDir = workflowRegistryDirForWrite(cwd, options.configPath);
  return withRegistryLock(registryDir, () => {
    const existing = listWorkflows(workflowSearchDirs(cwd, options.configPath));
    const workflowId = generateWorkflowRegistrationId(existing.map((item) => item.workflowId));
    const workflow = loadWorkflowFile(sourcePath, cwd, { workflowId });
    const target = path.join(registryDir, `${workflowId}.toml`);
    if (existsSync(target)) throw new Error(`workflow file already exists: ${target}`);
    atomicWrite(target, readFileSync(workflow.path ?? sourcePath));
    return { workflowId, path: target, version: workflowVersion(loadWorkflowFile(target, cwd)) };
  });
}

export function updateWorkflowFromFile(workflowId: string, sourcePath: string, options: WorkflowMutationOptions = {}): WorkflowMutationResult {
  const cwd = options.cwd ?? process.cwd();
  const registryDir = workflowRegistryDirForWrite(cwd, options.configPath);
  return withRegistryLock(registryDir, () => {
    const existing = editableWorkflow(workflowId, cwd, options.configPath);
    assertExpectedVersion(existing, options.expectedVersion);
    const candidate = loadWorkflowFile(sourcePath, cwd, { workflowId });
    if (existing.copyOf && candidate.copyOf !== existing.copyOf) throw new Error(`workflow ${workflowId}: cannot remove or change copy_of`);
    for (const requirement of existing.enforcedRequirements) {
      if (!candidate.enforcedRequirements.includes(requirement)) throw new Error(`workflow ${workflowId}: cannot remove enforced requirement '${requirement}'`);
    }
    if (existing.releaseGate && !candidate.releaseGate) throw new Error(`workflow ${workflowId}: cannot disable the release gate`);
    if (existing.reviewSessionMode === "independent" && candidate.reviewSessionMode !== "independent") throw new Error(`workflow ${workflowId}: cannot relax independent review`);
    atomicWrite(existing.path!, readFileSync(candidate.path ?? sourcePath));
    return { workflowId, path: existing.path!, version: workflowVersion(loadWorkflowFile(existing.path!, cwd)) };
  });
}

export function deleteWorkflowFile(workflowId: string, options: WorkflowMutationOptions = {}): { workflowId: string; path: string } {
  const cwd = options.cwd ?? process.cwd();
  const registryDir = workflowRegistryDirForWrite(cwd, options.configPath);
  return withRegistryLock(registryDir, () => {
    const existing = editableWorkflow(workflowId, cwd, options.configPath);
    assertExpectedVersion(existing, options.expectedVersion);
    rmSync(existing.path!, { force: false });
    return { workflowId, path: existing.path! };
  });
}

function editableWorkflow(workflowId: string, cwd: string, configPath?: string): Workflow {
  const existing = findRegistryWorkflow(workflowId, cwd, configPath);
  if (!existing?.path) {
    if (BUILTIN_WORKFLOWS.some((item) => item.workflowId === workflowId)) throw new Error(`cannot modify built-in workflow: ${workflowId}`);
    throw new Error(`workflow not found in user registry: ${workflowId}`);
  }
  return existing;
}

function assertExpectedVersion(workflow: Workflow, expectedVersion?: string): void {
  if (expectedVersion === undefined) return;
  const actual = workflowVersion(workflow);
  if (actual !== expectedVersion) throw new Error(`workflow version conflict for ${workflow.workflowId}: expected ${expectedVersion}, actual ${actual}`);
}

function atomicWrite(target: string, content: Buffer): void {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(target), `.workflow-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withRegistryLock<T>(registryDir: string, action: () => T): T {
  mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  const lockDir = path.join(registryDir, ".write.lock");
  try {
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }), { mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`workflow registry is locked: ${lockDir}; verify no writer is active before manual recovery`);
    throw error;
  }
  try { return action(); }
  finally {
    try { if (statSync(lockDir).isDirectory()) rmSync(lockDir, { recursive: true, force: true }); } catch { /* preserve an uncertain lock for explicit recovery */ }
  }
}
