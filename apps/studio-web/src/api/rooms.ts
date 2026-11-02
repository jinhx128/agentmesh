import type { RoomEventPage, RoomMemberDetail, RoomOverview, RoomState, RoomUserCommand, RoomTurnContextView, RoomArtifactVersionView } from "@agentmesh/core";
import type { StudioApiClient } from "./client.js";

export interface RoomWorkspace { id: string; path: string; label: string }
export interface RoomRuntime { status: "online" | "external_owner" | "offline" | "disabled" | "error"; error: string | null }
export interface RoomActivity { turnId: string; memberId: string; startedAt: string | null; endedAt: string | null; actualModel: string | null; configuredModel: string | null }
export interface RoomOverviewPayload {
  schemaVersion: 1; roomId: string; revision: number; cursor: number; overview: RoomOverview;
  room: RoomState["room"]; workspace: RoomWorkspace; members: RoomState["members"];
  goals: RoomState["goals"]; tasks: RoomState["tasks"]; turns: RoomState["turns"];
  decisions: RoomState["decisions"]; recordedDecisions: RoomState["recordedDecisions"]; actionRequests: RoomState["actionRequests"];
  controlRequests: RoomState["controlRequests"]; grants: RoomState["grants"]; materialRequests: RoomState["materialRequests"];
  artifacts: RoomState["artifactVersions"]; reviews?: RoomState["reviews"]; activity?: RoomActivity[]; runtime: RoomRuntime; completionIssues?: Record<string, string[]>;
}
export type RoomHistoryPage = RoomEventPage & { messages: RoomState["messages"] };
export type RoomStudioCommand = RoomUserCommand
  | { type: "material.provide"; locators: string[]; memberId: string; maxUses: number }
  | { type: "material.retry"; retryRequestId: string; expectedRevision: number; memberId: string; maxUses: number }
  | { type: "decision.choose"; decisionId: string; expectedRevision: number; optionIndex: number }
  | { type: "grant.approve"; requestId: string; maxUses: number }
  | { type: "context.revise_saved_sources"; entryId: string; expectedRevision: number; body: string }
  | { type: "decision.replace"; decisionId: string; statement: string };
export type RoomCommandInput = { goalId: string | null; goalGeneration: number | null; command: RoomStudioCommand };
export interface RoomCommandResponse { schemaVersion: 1; roomId: string; revision: number; cursor: number; replayed: boolean; receipt: RoomState["receipts"][number] }
export interface RoomListPayload { schemaVersion: 1; rooms: Array<RoomOverview & { workspaceId: string; runtime: RoomRuntime }>; workspaces: RoomWorkspace[]; diagnostics: Array<{ error: string }> }
export interface RoomCreateInput { idempotencyKey: string; title: string; workspaceId?: string; outputPath?: string; members: Array<Pick<RoomState["members"][number], "agentId" | "name" | "responsibility" | "role">> }
export interface RoomContextPayload { schemaVersion: 1; roomId: string; revision: number; entries: RoomState["contextEntries"]; materials: RoomState["materialVersions"]; decisions: RoomState["recordedDecisions"] }
export interface RoomPreviewInput { memberId: string; goalId: string | null; taskId: string | null; triggerMessageIds: string[]; reviewTargetId?: string | null }
export type RoomContextPreview = Omit<RoomTurnContextView, "turnId"> & { kind: "preview"; generatedAt: string };
export interface RoomMaterialView { version: RoomState["materialVersions"][number]; body: string; redacted: boolean }
export interface RoomProbeOperation { id: string; status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted" | "stop_unconfirmed"; phase: string; startedAt: string; endedAt: string | null; error: string | null }
export interface RoomCapabilityStatus { operation: RoomProbeOperation | null; report: { eligible: boolean; reason: string }; probedAt: string | null; actualModel: string | null }
export interface RoomTurnEvidence extends RoomActivity { output: string | null; protocolComplete: boolean; category: string | null; actions: Array<{ actionId: string; receipt: RoomState["receipts"][number] }>; result: { exitCode: number | null; closeConfirmed: boolean; processGroupGone: boolean; cancelled: boolean; timedOut: boolean } | null }

export function roomPath(roomId: string, workspaceId: string, resource: string, query: Record<string, string | number> = {}): string {
  const params = new URLSearchParams({ workspace_id: workspaceId });
  for (const [key, value] of Object.entries(query)) params.set(key, String(value));
  return `/api/rooms/${encodeURIComponent(roomId)}/${resource}?${params}`;
}
export function createRoomApi(client: StudioApiClient, roomId: string, workspaceId: string) {
  const route = (resource: string, query?: Record<string, string | number>) => roomPath(roomId, workspaceId, resource, query);
  return {
    overview: () => client.getJson<RoomOverviewPayload>(route("overview")),
    history: (after: number, limit = 200) => client.getJson<RoomHistoryPage>(route("history", { after, limit })),
    command: ({ idempotencyKey, goalId, goalGeneration, command }: RoomCommandInput & { idempotencyKey: string }) => command.type === "material.provide"
      ? client.postJsonWithStatus<RoomCommandResponse & { error?: string }>(route("materials/provide"), { idempotencyKey, goalId, goalGeneration, locators: command.locators, memberId: command.memberId, maxUses: command.maxUses })
      : command.type === "material.retry" ? client.postJsonWithStatus<RoomCommandResponse & { error?: string }>(route("materials/provide"), { idempotencyKey, goalId, goalGeneration, retryRequestId: command.retryRequestId, expectedRevision: command.expectedRevision, memberId: command.memberId, maxUses: command.maxUses })
      : client.postJsonWithStatus<RoomCommandResponse & { error?: string }>(route("commands"), { idempotencyKey, goalId, goalGeneration, command }),
    messageStatus: (sequences: number[]) => client.postJson<{ revision: number; messages: Array<Pick<RoomState["messages"][number], "id" | "sequence" | "deliveryState">> }>(route("message-status"), { sequences }),
    viewed: (sequence: number) => client.putJson(route("view-cursor"), { sequence, idempotencyKey: `view-${roomId}-${sequence}` }),
    member: (id: string) => client.getJson<RoomMemberDetail>(route(`members/${encodeURIComponent(id)}`)),
    capability: (id: string) => client.getJson<RoomCapabilityStatus>(route(`members/${encodeURIComponent(id)}/capability`)),
    probe: (id: string, idempotencyKey: string) => client.postJson<RoomProbeOperation>(route(`members/${encodeURIComponent(id)}/capability`), { idempotencyKey }),
    cancelProbe: (id: string, operationId: string) => client.postJson(route(`members/${encodeURIComponent(id)}/capability/cancel`), { operationId }),
    turnEvidence: (id: string) => client.getJson<RoomTurnEvidence>(route(`turns/${encodeURIComponent(id)}/evidence`)),
    context: () => client.getJson<RoomContextPayload>(route("context")),
    preview: (input: RoomPreviewInput) => client.postJson<RoomContextPreview>(route("context-preview"), input),
    material: (id: string) => client.getJson<RoomMaterialView>(route(`materials/${encodeURIComponent(id)}`)),
    message: (id: string) => client.getJson<{ message: RoomState["messages"][number] }>(route(`messages/${encodeURIComponent(id)}`)),
    turnContext: (id: string) => client.getJson<RoomTurnContextView>(route(`turns/${encodeURIComponent(id)}/context`)),
    artifact: (artifactId: string, versionId: string) => client.getJson<RoomArtifactVersionView>(route(`artifacts/${encodeURIComponent(artifactId)}/versions/${encodeURIComponent(versionId)}`)),
    eventsPath: (after: number) => route("events", { after }),
  };
}
