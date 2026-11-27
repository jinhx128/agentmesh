import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { Conversation } from "@agentmesh/core";
import { GitWorktreeService } from "../workspaces/git-worktree.js";
import { ConversationAttachmentStore } from "./attachment-store.js";
import type { ConversationStorage } from "./storage.js";

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function removeDirectoryWithin(root: string, target: string): void {
  if (!existsSync(target)) return;
  if (lstatSync(root).isSymbolicLink() || lstatSync(target).isSymbolicLink()) throw new Error("CONVERSATION_PURGE_UNSAFE_PATH");
  const actualRoot = realpathSync(root), actual = realpathSync(target), stat = lstatSync(actual);
  if (!isWithin(actualRoot, actual) || !stat.isDirectory() || stat.isSymbolicLink()) throw new Error("CONVERSATION_PURGE_UNSAFE_PATH");
  rmSync(actual, { recursive: true, force: false });
}

function removeFileWithin(root: string, target: string): void {
  if (!existsSync(target)) return;
  const actualRoot = realpathSync(root), actual = realpathSync(target), parent = realpathSync(path.dirname(target)), stat = lstatSync(actual);
  if (!(parent === actualRoot || isWithin(actualRoot, parent)) || !stat.isFile() || stat.isSymbolicLink()) throw new Error("CONVERSATION_PURGE_UNSAFE_PATH");
  unlinkSync(target);
}

function privateJson(file: string): Record<string, unknown> | undefined {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  }
  catch { return undefined; }
}

/** Deletes runtime-owned conversation state. It never traverses or removes source workspace files. */
export async function purgeConversationData(store: ConversationStorage, workspaceId: string, conversationId: string): Promise<void> {
  const conversation = store.read(workspaceId, conversationId);
  assertQuiescent(conversation);
  const workspace = store.listClientWorkspaces().find(item => item.id === workspaceId);
  if (!workspace) throw new Error("CONVERSATION_WORKSPACE_NOT_FOUND");
  const activity = path.join(store.root, "activity", workspaceId);
  const linkedActivities = store.listActivity().filter(item => item.workspaceId === workspaceId && item.conversationId === conversationId);

  await new GitWorktreeService(id => store.listClientWorkspaces().find(item => item.id === id), store.root).removeConversation(workspaceId, conversationId);
  await new ConversationAttachmentStore(store.root).removeConversationArtifacts(workspaceId, conversationId);

  for (const item of linkedActivities) removeDirectoryWithin(store.root, path.join(activity, `${item.kind}s`, item.id));
  const sessions = path.join(activity, "conversation-sessions");
  if (existsSync(sessions)) for (const name of readdirSync(sessions)) {
    const directory = path.join(sessions, name), binding = privateJson(path.join(directory, "binding.json"));
    if (binding?.roomId === conversationId && binding?.workspace === workspace.path) {
      const nativeRoot = path.join(path.dirname(store.root), path.basename(store.root) + ".provider-sessions", "codex");
      if (/^[a-f0-9]{64}$/.test(name)) removeDirectoryWithin(nativeRoot, path.join(nativeRoot, name));
      const antigravityRoot = path.join(path.dirname(store.root), path.basename(store.root) + ".provider-sessions", "antigravity");
      if (/^[a-f0-9]{64}$/.test(name)) removeDirectoryWithin(antigravityRoot, path.join(antigravityRoot, name));
      for (const toolId of ["claude-code-cli", "opencode-cli"]) {
        const root = path.join(path.dirname(store.root), path.basename(store.root) + ".provider-sessions", toolId);
        if (/^[a-f0-9]{64}$/.test(name)) removeDirectoryWithin(root, path.join(root, name));
      }
      removeDirectoryWithin(store.root, directory);
    }
  }
  for (const kind of ["conversation-invocations", "conversation-failures"]) {
    const directory = path.join(activity, kind);
    if (existsSync(directory)) for (const name of readdirSync(directory)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(directory, name);
      if (privateJson(file)?.conversationId === conversationId) removeFileWithin(store.root, file);
    }
  }
  const requests = path.join(activity, "requests");
  if (existsSync(requests)) for (const name of readdirSync(requests)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file = path.join(requests, name), record = privateJson(file)?.record;
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const linked = record as Record<string, unknown>;
    if (linked.conversationId !== conversationId) continue;
    removeFileWithin(store.root, file);
    const kind = linked.kind, id = linked.id;
    if ((kind === "call" || kind === "run") && typeof id === "string")
      removeDirectoryWithin(store.root, path.join(activity, `${kind}s`, id));
  }
  await store.removeConversation(workspaceId, conversationId);
}

function assertQuiescent(conversation: Conversation): void {
  if (conversation.state !== "deleted" || conversation.pendingControl) throw new Error("CONVERSATION_NOT_READY_FOR_PURGE");
  if (conversation.turns?.some(turn => ["starting", "running", "unknown"].includes(turn.state))
    || conversation.transport?.messages.some(message => ["running", "unknown"].includes(message.status)
      || message.attempts?.some(attempt => ["starting", "running", "unknown"].includes(attempt.state))))
    throw new Error("CONVERSATION_NOT_QUIESCENT");
}
