import type { Conversation, ConversationCommand, ConversationPermissionMode } from "@agentmesh/core";
import { assertDirectoryIdentity, sameDirectoryIdentity } from "../workspaces/identity.js";
import { ConversationControlError } from "./control-error.js";
import type { ClientWorkspace } from "./storage.js";

type Message = NonNullable<Conversation["transport"]>["messages"][number];
type PermissionCommand = Extract<ConversationCommand, { kind: "permission.set" | "member.permission.set" }>;

/** Undefined preserves the original scope of a member of a legacy conversation. */
export function effectivePermissionMode(value: Conversation, participantId: string, planOnly = false): ConversationPermissionMode | undefined {
  const member = value.participants.find(member => member.enabled && member.id === participantId);
  if (!member) throw new ConversationControlError(404, "PARTICIPANT_NOT_FOUND");
  return planOnly ? "read-only" : member.permissionMode ?? value.permissionMode;
}

/** An execution retry is a new root message; follow its original request, not arbitrary context references. */
export function isPlanOnlyRequest(value: Conversation, message: Message): boolean {
  const seen = new Set<string>();
  let current: Message | undefined = message;
  while (current && !seen.has(current.id)) {
    if (current.planOnly) return true;
    seen.add(current.id);
    let parentId: string | undefined;
    const workId = current.workItemId;
    if (workId) {
      const work = value.work?.find(w => w.goal.id === workId);
      if (!work) return true;
      parentId = work.authority.originMessageId ?? undefined;
    }
    const executionId: string | undefined = current.retryOfExecutionId ?? current.executionId;
    if ((!parentId || parentId === current.id) && executionId) {
      const execution: NonNullable<Conversation["executions"]>[number] | undefined = value.executions?.find(e => e.id === executionId);
      if (!execution) return true;
      parentId = execution.rootMessageId;
    }
    if (!parentId || parentId === current.id) return false;
    current = value.transport?.messages.find((m): boolean => m.id === parentId);
  }
  // A missing parent or cycle cannot establish that this continuation can write.
  return true;
}

export function requireFullAccessConfirmation(confirmed: boolean | undefined, members: ReadonlyArray<{ id?: string; name: string }>) {
  if (confirmed !== true) throw new ConversationControlError(409, "FULL_ACCESS_CONFIRMATION_REQUIRED", {
    participants: members.map(({ id, name }) => ({ ...(id ? { id } : {}), name })),
  });
}

/** New grants are attached to a verified directory, including when adopting a mode in an old conversation. */
export function pinPermissionRoot(value: Conversation, workspace: ClientWorkspace | undefined) {
  if (!workspace || workspace.id !== value.workspaceId) throw new ConversationControlError(404, "WORKSPACE_NOT_FOUND");
  if (workspace.enabled === false) throw new ConversationControlError(409, "WORKSPACE_DISABLED");
  try {
    const identity = assertDirectoryIdentity(workspace.path, workspace);
    if (value.executionRoot) {
      if (value.executionRoot.workspaceId !== workspace.id || value.executionRoot.id !== value.executionRootId) throw Error("ROOT_MISMATCH");
      assertDirectoryIdentity(value.executionRoot.path, value.executionRoot);
    } else {
      if (value.executionRootId) throw Error("ROOT_MISMATCH");
      value.executionRoot = { id: `source:${workspace.id}`, workspaceId: workspace.id, kind: "source", path: workspace.path, ...identity };
      value.executionRootId = value.executionRoot.id;
    }
  } catch { throw new ConversationControlError(409, "PERMISSION_ROOT_CHANGED"); }
}

/** A change of execution root invalidates write grants, including individual member overrides. */
export function resetPermissionModesForRoot(value: Conversation, previous: Conversation["executionRoot"]) {
  if (!previous) return;
  const current = value.executionRoot;
  if (current && previous.kind === current.kind && previous.workspaceId === current.workspaceId && previous.path === current.path
    && sameDirectoryIdentity(previous, current)) return;
  if (value.permissionMode) value.permissionMode = "read-only";
  for (const member of value.participants) if (member.permissionMode) member.permissionMode = "read-only";
}

export function setPermissionMode(value: Conversation, command: PermissionCommand, workspace: ClientWorkspace | undefined) {
  if (command.kind === "permission.set") {
    if (command.permissionMode === "full-access" && value.permissionMode !== "full-access") {
      requireFullAccessConfirmation(command.confirmedFullAccess, value.participants.filter(member => member.enabled && !member.permissionMode));
    }
    pinPermissionRoot(value, workspace);
    value.permissionMode = command.permissionMode;
    return;
  }
  const member = value.participants.find(member => member.enabled && member.id === command.participantId);
  if (!member) throw new ConversationControlError(404, "PARTICIPANT_NOT_FOUND");
  const next = command.permissionMode ?? value.permissionMode;
  if (next === "full-access" && effectivePermissionMode(value, member.id) !== "full-access") {
    requireFullAccessConfirmation(command.confirmedFullAccess, [member]);
  }
  pinPermissionRoot(value, workspace);
  if (command.permissionMode) member.permissionMode = command.permissionMode;
  else delete member.permissionMode;
}
