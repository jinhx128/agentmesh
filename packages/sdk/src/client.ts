import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
export type ContextLevel = "full" | "skills" | "lean";

export const PROTOCOL_VERSION = 1;
// Kept equal to RUNTIME_DATA_VERSION in packages/runtime/src/service/types.ts.
export const DATA_VERSION = 2;
export interface ServiceEndpoint { url: string; token: string; instanceId: string; epoch: number; protocolVersion: number; dataVersion: number }
export interface Workspace { id: string; path: string; dev: number; ino: number; volumeId?: string; birthtimeMs?: number; label: string; enabled?: boolean }
export interface ConversationProfile { toolId: string; model: string; reasoningEffort: string; contextLevel?: ContextLevel; command?: string; args?: string[]; env?: string[] }
export type ConversationPermissionMode = "read-only" | "workspace-write" | "full-access";
export interface MessageRoutingOptions { planOnly?: boolean; expectedPrimaryCoordination?: boolean; expectedCoordinatorAutoParticipation?: boolean; coordinatorParticipantId?: string; routingVersion?: 1 | 2; expectedPrimaryRevision?: number; inputMessageIds?: string[]; attachmentIds?: string[] }
export type MessageRouting = { version: 1 | 2; mode: "direct"; primaryRevision: number } | { version: 1; mode: "coordinated"; coordinatorParticipantId: string; coordinatorAutoParticipation?: boolean; primaryRevision: number }
  | { version: 2; mode: "coordinated"; coordinatorParticipantId: string; coordinatorSource: "primary" | "first_selected" | "explicit"; coordinatorAutoParticipation?: boolean; primaryRevision: number };
export interface ControlCapabilityStatus { state: "unverified" | "running" | "verified" | "failed"; code?: string }
export interface CreateConversation {
  permissionMode?: ConversationPermissionMode; confirmedFullAccess?: boolean;
  workspaceId: string; title: string; titleAuto?: boolean; mode: "single" | "team"; primaryParticipantIndex: number; primaryCoordination?: boolean; coordinatorAutoParticipation?: boolean; commandNetwork?: boolean; confirmChanges?: boolean;
  participants: Array<{ profileId: string; name: string; permissionMode?: ConversationPermissionMode; responsibility?: string; sourceAgentId?: string; profile?: ConversationProfile }>;
}
export interface Receipt { conversationId: string; revision: number; sequence: number; messageId?: string; controlState?: "stopping" | "paused" | "deleted" | "waiting_reconcile" }
export interface ConversationNotice {
  category: "membership" | "configuration" | "history" | "permissions" | "control" | "interruption" | "queue";
  title: string; details: string[]; actor: "desktop" | "sdk" | "cli" | "runtime" | "client";
}
export interface ConversationEvent { sequence: number; kind: string; requestId: string | null; payload: Record<string, unknown>;
  createdAt?: string; messageSequence?: number; notice?: ConversationNotice }
export interface EventPage { events: ConversationEvent[]; nextCursor: number; hasMore: boolean }
export type ConversationTimelineEntry = { type: "message"; position: number; message: NonNullable<ConversationView["transport"]>["messages"][number] }
  | { type: "system"; position: number; event: ConversationEvent; legacy?: boolean };
export interface ConversationTimelinePage { revision?: number; entries: ConversationTimelineEntry[]; messages: NonNullable<ConversationView["transport"]>["messages"];
  updates?: NonNullable<ConversationView["transport"]>["messages"]; hasMore: boolean; nextBefore: number }
export interface ExecutionResult { stdout: string; stderr: string; exitCode: number | null; truncated: boolean; status?: "completed" | "cancelled" | "unknown"; code?: string }
export interface ActivityRecord { id: string; kind: "call" | "run"; workspaceId: string; conversationId: string | null; workItemId: string | null; status: string; artifactRef: string; result?: ExecutionResult; outcome?: { status?: string; exitCode?: number | null } }
export type ExecutionCommand =
  | "call" | "run.create" | "run.dispatch" | "run.retry" | "run.resume"
  | "run.attach" | "run.prompt" | "run.status" | "run.events" | "run.validate" | "run.artifacts"
  | "calls.mark" | "calls.select" | "release-check.summary";
export interface FileGrant {participantId:string;path:string;kind:"file"|"directory";access:"read"|"edit";epoch?:number}
export type ConversationCommand = { kind: "permission.set"; permissionMode: ConversationPermissionMode; confirmedFullAccess?: boolean; confirmChanges?: boolean }
  | { kind: "member.permission.set"; participantId: string; permissionMode: ConversationPermissionMode | null; confirmedFullAccess?: boolean; confirmChanges?: boolean | null }| ({ kind: "send" | "intent.submit"; text: string; participantIds?: string[] } & MessageRoutingOptions) | { kind: "intent.resolve"; messageId: string; decision: "chat" | "work.create" | "retry_classification" | "confirm_control"; participantIds?: string[]; expectedWorkRevision?: number; expectedAuthorityRevision?: number; expectedResultRevision?: number }
  | { kind: "pause" | "delete" } | { kind: "resume"; target?: { kind: "default" } | { kind: "queue" } | { kind: "roots"; rootMessageIds: string[] } } | { kind: "title.set"; title: string } | { kind: "retry"; messageId: string; replacement?: { participantId: string; expectedEpoch: number } }
  | { kind: "execution.retryCoordinated"; executionId: string }
  | { kind: "execution.control"; executionId: string; action: "pause" | "resume" | "cancel"; expectedExecutionRevision: number; text?: string; allowance?: { calls: number; durationMs: number; target?: { kind: "coordinator" } | { kind: "member"; participantId: string } } }
  | { kind: "message.edit"; messageId: string; text: string } | { kind: "message.cancel"; messageId: string }
  | { kind: "message.revise"; planOnly?: boolean; messageId: string; expectedMessageRevision: number; text: string; participantIds: string[]; attachmentIds: string[]; coordinatorParticipantId?: string; routingVersion: 1 | 2; expectedPrimaryRevision: number; expectedPrimaryCoordination?: boolean; expectedCoordinatorAutoParticipation?: boolean }
  | { kind: "message.deliver"; messageId: string }
  | ({ kind: "request.close"; expectedRequestRevision: number } & ({ executionId: string; workItemId?: never } | { workItemId: string; executionId?: never }))
  | { kind: "invite"; confirmedFullAccess?: boolean; participant: { profileId: string; name: string; permissionMode?: ConversationPermissionMode; responsibility?: string; sourceAgentId?: string; profile?: ConversationProfile }; grant: { boundarySequence: number; selectedMessageIds: string[]; summaryRef?: string | null; sourceRefs?: string[] } }
  | { kind: "history.grant"; participantId: string; expectedEpoch: number; expectedScopeRevision: number; grant: { boundarySequence: number; selectedMessageIds: string[]; summaryRef?: string | null; sourceRefs?: string[] } }
  | { kind: "attachment.add"; attachment: { id: string; name: string; mimeType: string; size: number; contentHash: string; source: unknown; permissions: Array<{ participantId: string; access: "read" | "edit" }> } }
  | { kind: "attachment.permissions"; attachmentId: string; expectedPermissionRevision: number; permissions: Array<{ participantId: string; access: "read" | "edit" }>; replaceSessions?: Array<{ participantId: string; expectedEpoch: number }> }
  | { kind: "attachment.remove"; attachmentId: string }
  | { kind: "coordination.set"; enabled: boolean }
  | { kind: "participation.set"; enabled: boolean }
  | { kind: "rebind.set"; enabled: boolean }
  | { kind: "network.set"; commandNetwork: boolean }
  | { kind: "member.execution.set"; participantId: string; commandNetwork?: boolean | null; confirmChanges?: boolean | null }
  | { kind: "confirm.set"; confirmChanges: boolean }
  | { kind: "approval.answer"; approvalId: string; decision: "allow" | "allow_request" | "deny"; message?: string }
  | { kind: "question.answer"; questionId: string; action: "submit" | "skip"; answers?: Record<string, string[]> }
  | { kind: "request.duration.set"; durationMs: 300000 | 600000 | 900000 | 1800000 }
  | { kind: "primary.set"; targetParticipantId: string; expectedPrimaryRevision?: number }
  | { kind: "member.remove"; participantId: string; replacementParticipantId?: string; pendingMessages?: { kind: "cancel" } | { kind: "redirect"; participantId: string } }
  | { kind: "member.config"; participantId: string; expectedEpoch?: number; replaceSession?: boolean; name?: string; profile: ConversationProfile }
  | { kind: "sessionDecision.answer"; participantId: string; messageId: string; attemptId: string; expectedEpoch: number; decision: "replace" | "cancel" }
  | { kind: "work.create"; text: string; participantIds?: string[]; attachmentIds?: string[]; requireAcceptance?: boolean }
  | { kind: "work.request"; workItemId: string; action: "supplement" | "summary"; text: string; expectedAuthorityRevision: number }
  | { kind: "work.accept"; workItemId: string; expectedWorkRevision: number; expectedResultRevision: number }
  | { kind: "work.review"; workItemId: string; taskId: string; reviewerParticipantId: string; expectedTaskRevision: number }
  | WorkControlCommand
  | { kind: "work.handoff"; workItemId: string; targetParticipantId: string; expectedAuthorityRevision: number; reason: string };
export type WorkControlCommand = { kind: "work.control"; workItemId: string; action: "pause" | "resume" | "cancel" | "progress"; expectedWorkRevision: number; expectedAuthorityRevision: number };
export interface MessageEvidence { messageId: string; code: string; reason: string; canRetry: boolean; nextAction: string;
  /** Public reply text and assignments withheld when a repaired envelope was refused. */
  withheld?: { text: string; actions: Array<{ title: string; ownerParticipantId?: string }>; contextRead: boolean; review: boolean };
  attempts: Array<{ id: string; epoch: number; state: string; code: string | null; cliError?: string; unspawned: boolean; startedAt: string | null; endedAt: string | null }> }
/** One native tool call a member made in an attempt. */
/** A member's question before a change or command, and what the person decided. */
export interface ConversationApproval { id: string; turnId: string; participantId: string; messageId: string; executionId?: string; kind: "command" | "edit" | "other";
  title: string; detail?: string; state: "pending" | "allowed" | "denied" | "expired" | "cancelled"; scope?: "once" | "request"; message?: string; createdAt: string; decidedAt?: string }
/** A member's questions through its tool's own ask feature, and the person's answers. */
export interface ConversationQuestion { id: string; turnId: string; participantId: string; messageId: string; executionId?: string;
  questions: { id: string; header: string; question: string; options: { label: string; description?: string }[]; multiple: boolean; other: boolean; secret: boolean }[];
  state: "pending" | "answered" | "skipped" | "expired" | "cancelled"; answers?: Record<string, string[]>; createdAt: string; decidedAt?: string }
export interface ConversationToolCall { kind: "command" | "edit" | "read" | "search" | "web" | "other"; title: string; status: "succeeded" | "failed" | "denied"; detail?: string }

export interface ConversationView {
  permissionMode?: ConversationPermissionMode;
  /** Whether commands members run may reach the network; absent follows the level's default. */
  commandNetwork?: boolean;
  confirmChanges?: boolean;
  approvals?: ConversationApproval[];
  questions?: ConversationQuestion[];
  id: string; workspaceId: string; title: string; state: "active" | "paused" | "deleted"; revision: number;
  pendingControl?: { kind: "pause" | "delete"; requestId: string; requestedAt: string; state: "stopping" | "waiting_reconcile" };
  executionRootId?:string|null; executionRoot?:{id:string;path:string;kind:"source"|"worktree"};
  primaryParticipantId: string; primaryRevision: number; primaryCoordination?: boolean; coordinatorAutoParticipation?: boolean; rebindOnRouteChange?: boolean;
  /** Each new request's run time, all its calls together; absent means 5 minutes. */
  requestDurationMs?: number;
  capabilities?: { routingVersions: number[]; messageRevisions?: boolean };
  lastUserMessageId?: string | null;
  messageRevisionStatus?: {
    supersededMessageIds: string[];
    waitingMessageIds: string[];
    editable: null | { messageId: string; impact: { consumed: boolean; memberIds: string[]; laterUserInputIds: string[]; startedToolCount: number; confirmedEditCount: number; externalToolCount: number; unconfirmedStarts: number } };
    continueMessageId: string | null;
    resumeTargets?: Array<{ rootMessageId: string; sequence: number; preview: string; executionIds: string[]; workItemIds: string[]; isDefault: boolean }>;
    resumeQueue?: { count: number; messageIds: string[] };
  };
  resumeScope?: { pauseRequestId?: string; rootMessageIds: string[]; foregroundRootMessageId: string | null };
  primaryChange?: { allowed: boolean; reasons: Array<{ code: string; messageId?: string }> };
  /** Whole-conversation recovery projection independent of the paginated message window. */
  executionRecovery?: { unconfirmedExecutionIds: string[]; unconfirmedRootMessageIds: string[]; unconfirmedWorkItemIds?: string[]; partialFailures: Record<string, Array<{ participantId: string; messageId: string }>>;
    /** Runtime-authoritative check used by paused grants and the composer's reconcile guard. */
    unknownBlocked?: boolean };
  requestClosures?: Array<{ executionId?: string; workItemId?: string; expectedRequestRevision: number; messageId: string | null; allowed: boolean; participantIds: string[] }>;
  attachments?: Array<{ id: string; conversationId: string; uploaderParticipantId?: "user"; createdAt?: string; name: string; mimeType: string; size: number; contentHash: string; permissionRevision: number; permissions: Array<{ participantId: string; access: "read" | "edit"; revision: number }>;
    source: { kind: "upload"; attachmentId: string; contentHash: string } | { kind: "workspace"; workspaceId: string; executionRootId: string | null; relativePath: string; contentHash: string } | { kind: "derived"; parentAttachmentIds: string[]; operation: string } }>;
  work?: Array<{ goal: { id: string; title: string; state: string; revision: number }; authority: { originMessageId?:string|null; coordinatorParticipantId: string; authorityRevision: number }; tasks: Array<{ id: string; title: string; state: string; ownerId: string | null; revision: number }>; resultRevision?: number; resultMessageId?: string | null; pendingControl?: { kind?: string } | null; conversationSuspendedState?: string; workSuspendedState?: string; manualClose?: { requestId: string; closedAt: string; resultUnverified: true } }>;
  executions?: MessageExecution[];
  dispatchGrants?: Array<{ id: string; rootMessageId: string; state: "active" | "consumed" | "revoked"; createdAt: string; consumedAt?: string }>;
  historyRecoveries?: Array<{ id: string; revisionMessageId: string; sourceMessageIds: string[]; participantId: string; channel: "control" | "execution"; epoch: number; executionEpoch?: number;
    fromGeneration: number; toGeneration: number; strategy: "revert" | "rebuild"; beforeTurnId?: string; state: "pending" | "applying" | "applied" | "blocked"; failureCode?: string; createdAt: string; appliedAt?: string }>;
  historyGrants?: Array<{ id: string; recipientParticipantId: string; boundarySequence: number; selectedMessageIds: string[]; summaryRef: string | null; sourceRefs: string[]; scopeRevision: number; epoch: number }>;
  participants: Array<{ id: string; profileId: string; sourceAgentId?: string; name: string; permissionMode?: ConversationPermissionMode; commandNetwork?: boolean; confirmChanges?: boolean; responsibility?: string; enabled: boolean; sessionEpoch: number; configRevision?: number; profile?: ConversationProfile;
    pendingConfig?: { profile: ConversationProfile; revision: number; expectedEpoch: number; replaceSession: boolean } }>;
  /** A failed delivery is waiting for the person to choose whether to create a new native session. */
  sessionDecisions?: Array<{ id: string; participantId: string; messageId: string; attemptId: string; epoch: number; failureCode: string; executionId?: string; workItemId?: string;
    previousConfig?: { profile: ConversationProfile; hash: string; revision: number } }>;
  transport?: {
    queue: { frozen: boolean; reason: "none" | "service_restart" | "user" | "deleted"; ownerInstanceId: string };
    messages: Array<{ id: string; sequence: number; planOnly?: boolean; text: string; addressedParticipantIds: string[]; effectiveParticipantIds?: string[]; disposition?: "redirected" | "cancelled"; primaryRevision: number;
      senderParticipantId?: string; inputMessageIds?: string[]; createdAt?: string; workItemId?: string | null; attachmentIds?: string[]; internal?: boolean;
      retryOfExecutionId?: string; executionId?: string; delegationId?: string; routing?: MessageRouting;
      messageRevision?: number; dispatchOrder?: number; revisionOf?: string; supersededBy?: string;
      previousVersions?: Array<{ revision: number; text: string; addressedParticipantIds: string[]; attachmentIds: string[]; revisedAt: string }>;
      intentSource?: "natural" | "structured"; intentFailureCode?: string;
      deliveries?: Array<{ participantId: string; turnId: string; state: "starting" | "running" | "succeeded" | "failed" | "cancelled" | "unknown"; outputMessageId: string | null }>;
      attempts?: Array<{ id: string; epoch: number; state: "queued" | "starting" | "running" | "succeeded" | "failed" | "cancelled" | "unknown"; code: string | null; cliError?: string; unspawned: boolean; retryable?: boolean; startedAt: string | null; endedAt: string | null; tools?: ConversationToolCall[] }>;
      status: "queued" | "running" | "needs_user_choice" | "succeeded" | "failed" | "cancelled" | "unknown"; intentStatus?: "pending" | "classifying" | "classified" | "needs_user_choice" | "failed"; intentKind?: "chat" | "work.create" | "work.update" | "control" | "clarify"; intentProposal?: { kind?: "chat" | "work.create" | "work.update" | "control" | "clarify"; action?: string; targetWorkItemId?: string | null; explanation: string; ambiguity: "none" | "needs_user_choice"; proposedSteps: string[] };
      classificationAttempts?: Array<{ id: string; state: "running" | "succeeded" | "failed" | "unknown"; code: string | null; startedAt: string; endedAt: string | null; processGroup?: { pid: number; host: string } }> }>;
    events: ConversationEvent[];
    messageCount?: number; eventCount?: number;
  };
}
export interface MessageExecution {
  id: string; rootMessageId: string; ownerParticipantId: string; revision: number;
  state: "active" | "waiting" | "paused" | "completed" | "failed" | "cancelled";
  waitingReason?: "user" | "budget"; pendingControl?: "pause" | "cancel";
  pauseCheckpoints?: Array<{ turnId: string; participantId: string; inputMessageIds: string[]; delegationId?: string; reviewTask?: boolean; closing?: boolean; disposition?: boolean; continuationMessageId?: string; toolResults?: unknown[] }>;
  budget: { calls: number; maxCalls: number; elapsedMs: number; maxDurationMs: number;
    coordinator?: { limit: number; charged: number; reserved: number };
    members: Array<{ participantId: string; limit: number; charged: number; reserved: number }> };
  retryMessageId?: string; resultMessageId: string | null; closingMessageId: string | null;
  dispositionMessageId?: string; dispositionCorrectionUsed?: boolean;
  nonParticipation?: Array<{ participantId: string; reason: string; sourceMessageId: string; kind?: "cap" | "dependency" | "review-not-started" | "not-started" | "skipped" }>;
  manualClose?: { requestId: string; closedAt: string; resultUnverified: true; turnProofs: Array<{ turnId: string; evidenceHash: string }> };
  delegations: Array<{ id: string; parentId: string | null; ownerParticipantId: string; reviewerParticipantId: string | null; request: string; dependsOn: string[]; depth: number; revision: number;
    state: "queued" | "running" | "waiting" | "reviewing" | "changes_requested" | "done" | "failed" | "cancelled"; inputMessageIds: string[]; dispatchMessageId: string | null; resultMessageId: string | null; reviewMessageId?: string | null; /** false: a read-only step that runs alongside others. */ writes?: boolean; failureCode?: string; dispositioned?: boolean; autoRetryUsed?: boolean }>;
}
export interface ConversationExecutionRoot {id:string;path:string;kind:"source"|"worktree";workspaceId:string;dev:number;ino:number;volumeId?:string;birthtimeMs?:number}
export interface ExecutionConfigure {operation:"configure";mode:"source"|"worktree";requestId:string;expectedRevision:number;repositoryId:string;expectedBase:string;includeDirtyPaths?:string[]}
export interface ExecutionPreview {rootId:string;token:string;patch:string;resultTree:string;targetTree:string;targetHead:string}
export interface ExecutionApplied {rootId:string;token:string;requestId:string;applied:true;sourceIndexUnchanged:true}
export type ExecutionRootCommand=ExecutionConfigure|{operation:"preview"}|{operation:"apply";requestId:string;expectedRevision:number;token:string};
export interface ExecutionRootResults {configure:{root:ConversationExecutionRoot;permissionsReset:true;executionEpoch:number};preview:ExecutionPreview;apply:ExecutionApplied}
export interface ExecutionRootStatus {root:ConversationExecutionRoot|null;pending:{requestId:string;reason:"configure"|"apply";requestHash:string;wasFrozen:boolean}|null;executionEpoch:number;scopeRevision:number}
export class AgentMeshClientError extends Error {
  constructor(readonly code: string, readonly status?: number, readonly details?: Record<string, unknown>) { super(status ? `${code} (${status})` : code); this.name = "AgentMeshClientError"; }
}
const safeId = (value: string) => { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value)) throw new AgentMeshClientError("INVALID_ID"); return encodeURIComponent(value); };

/** Node ESM client. Only explicit writes; reconnecting never replays a command. */
export class ConversationClient {
  readonly #endpoint: ServiceEndpoint;
  private readonly clientId: string;
  constructor(endpoint: ServiceEndpoint, source: "sdk" | "cli" = "sdk") {
    this.clientId = `${source}:${randomUUID()}`;
    if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(endpoint.url) || new URL(endpoint.url).origin !== endpoint.url) throw new Error("AgentMesh requires a literal loopback origin.");
    if (endpoint.protocolVersion !== PROTOCOL_VERSION || endpoint.dataVersion !== DATA_VERSION) throw new Error("AgentMesh service version is incompatible.");
    if (!endpoint.token || !endpoint.instanceId || !Number.isSafeInteger(endpoint.epoch) || endpoint.epoch < 1) throw new Error("Invalid AgentMesh service identity.");
    this.#endpoint = { ...endpoint };
  }
  private async response(route: string, options: { body?: unknown; signal?: AbortSignal; stream?: boolean } = {}): Promise<Response> {
    const e = this.#endpoint;
    const response = await fetch(`${e.url}${route}`, { method: options.body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${e.token}`, "content-type": "application/json",
        ...(options.stream ? { accept: "text/event-stream" } : {}),
        "x-agentmesh-instance-id": e.instanceId, "x-agentmesh-epoch": String(e.epoch),
        "x-agentmesh-protocol-version": String(PROTOCOL_VERSION), "x-agentmesh-data-version": String(DATA_VERSION) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "error", signal: options.signal ?? AbortSignal.timeout(route.endsWith("/execute") ? 24 * 60 * 60_000 : 15_000) });
    if (response.headers.get("x-agentmesh-instance-id") !== e.instanceId || response.headers.get("x-agentmesh-epoch") !== String(e.epoch)
      || response.headers.get("x-agentmesh-protocol-version") !== String(PROTOCOL_VERSION) || response.headers.get("x-agentmesh-data-version") !== String(DATA_VERSION)) {
      await response.body?.cancel(); throw new AgentMeshClientError("IDENTITY_MISMATCH");
    }
    return response;
  }
  /** A call that answers only when its work ends. Node's built-in fetch gives up after 300 s without response headers, which reported
   * a still-running call as failed; node:http has no such limit. Once the request is sent, losing the connection means the outcome
   * is unknown (OUTCOME_UNKNOWN): the task may still be running, and once it has finished the same requestId returns the recorded result instead of running it twice. */
  private longRequest<T>(route: string, body: unknown): Promise<T> {
    const e = this.#endpoint, payload = JSON.stringify(body), signal = AbortSignal.timeout(24 * 60 * 60_000);
    return new Promise<T>((resolve, reject) => {
      let sent = false;
      const lost = (error: unknown) => { const cause = signal.aborted ? signal.reason ?? error : error;
        return sent ? new AgentMeshClientError("OUTCOME_UNKNOWN", undefined, { cause: cause instanceof Error ? cause.message : String(cause) }) : cause; };
      const request = http.request(`${e.url}${route}`, { method: "POST", agent: false, signal, headers: { authorization: `Bearer ${e.token}`, "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)), "x-agentmesh-instance-id": e.instanceId, "x-agentmesh-epoch": String(e.epoch),
        "x-agentmesh-protocol-version": String(PROTOCOL_VERSION), "x-agentmesh-data-version": String(DATA_VERSION) } }, response => {
        const status = response.statusCode ?? 0, received = response.headers, fail = (error: Error) => { response.destroy(); reject(error); };
        if (status >= 300 && status < 400) return fail(new AgentMeshClientError("REDIRECT_REFUSED", status));
        if (received["x-agentmesh-instance-id"] !== e.instanceId || received["x-agentmesh-epoch"] !== String(e.epoch)
          || received["x-agentmesh-protocol-version"] !== String(PROTOCOL_VERSION) || received["x-agentmesh-data-version"] !== String(DATA_VERSION)) return fail(new AgentMeshClientError("IDENTITY_MISMATCH"));
        const chunks: Buffer[] = []; let size = 0;
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 4 * 1024 * 1024) return fail(new AgentMeshClientError("RESPONSE_TOO_LARGE")); chunks.push(chunk); });
        response.once("error", error => reject(lost(error)));
        response.once("close", () => { if (!response.complete) reject(lost(new Error("response ended early"))); });
        response.once("end", () => {
          let value: any;
          try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return reject(new AgentMeshClientError("INVALID_RESPONSE", status)); }
          if (value === null || typeof value !== "object") return reject(new AgentMeshClientError("INVALID_RESPONSE", status));
          if (status < 200 || status >= 300) return reject(new AgentMeshClientError(typeof value.code === "string" ? value.code : "REQUEST_REJECTED", status, value));
          resolve(value as T);
        });
      });
      request.once("finish", () => { sent = true; });
      request.once("error", error => reject(lost(error)));
      request.end(payload);
    });
  }
  private async request<T>(route: string, body?: unknown): Promise<T> {
    const response = await this.response(route, { body });
    const reader = response.body?.getReader(); if (!reader) throw new AgentMeshClientError("EMPTY_RESPONSE");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) { const { value, done } = await reader.read(); if (done) break;
        size += value.length; if (size > 4 * 1024 * 1024) throw new AgentMeshClientError("RESPONSE_TOO_LARGE"); chunks.push(value); }
    } finally { await reader.cancel().catch(() => {}); }
    let value: any;
    try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new AgentMeshClientError("INVALID_RESPONSE", response.status); }
    if (value === null || typeof value !== "object") throw new AgentMeshClientError("INVALID_RESPONSE", response.status);
    if (!response.ok) throw new AgentMeshClientError(typeof value.code === "string" ? value.code : "REQUEST_REJECTED", response.status, value);
    return value as T;
  }
  openWorkspace(path: string, requestId: string = randomUUID()): Promise<Workspace> { return this.request("/api/v1/workspaces", { path, requestId }); }
  confirmWorkspaceDirectory(workspaceId: string, path: string): Promise<Workspace> { return this.request("/api/v1/workspaces", { path, requestId: randomUUID(), confirmLegacyWorkspaceId: workspaceId }); }
  serviceStatus(): Promise<{ state: string; instanceId: string; epoch: number; pid: number; stopping: boolean }> { return this.request("/api/v1/service/status"); }
  execute(command: ExecutionCommand, args: string[], cwd: string, options: { requestId?: string; configPath?: string; conversationId?: string; workItemId?: string } = {}): Promise<ExecutionResult> {
    return this.longRequest(`/api/v1/${command === "call" || command.startsWith("calls.") ? "calls" : "runs"}/execute`, {
      command, args, cwd, ...options, requestId: options.requestId ?? randomUUID(),
    });
  }
  records(kind: "calls" | "runs", workspaceId: string, recordId?: string): Promise<{ records: ActivityRecord[] }> {
    return this.request(`/api/v1/${kind}${recordId ? `/${safeId(recordId)}` : ""}?workspaceId=${safeId(workspaceId)}`);
  }
  artifact(kind: "calls" | "runs", workspaceId: string, recordId: string, relative: string): Promise<{ text: string; truncated: boolean; size: number }> {
    return this.request(`/api/v1/${kind}/${safeId(recordId)}/artifacts?workspaceId=${safeId(workspaceId)}&path=${encodeURIComponent(relative)}`);
  }
  execution(workspaceId:string,conversationId:string):Promise<ExecutionRootStatus>;
  execution<T extends ExecutionRootCommand>(workspaceId:string,conversationId:string,body:T):Promise<ExecutionRootResults[T["operation"]]>;
  execution(workspaceId:string,conversationId:string,body?:ExecutionRootCommand):Promise<ExecutionRootStatus|ExecutionRootResults[keyof ExecutionRootResults]>{return this.request(this.route(workspaceId,conversationId,"/execution"),body);}
  gitRepositories(workspaceId:string):Promise<{repositories:any[]}>{return this.request(`/api/v1/workspaces/${safeId(workspaceId)}/git`);}
  workspaces(): Promise<{ workspaces: Workspace[] }> { return this.request("/api/v1/workspaces"); }
  beginUpload(workspaceId: string, conversationId: string, input: { requestId: string; name: string; mimeType: string; size: number; contentHash?: string }): Promise<{ id: string; offset: number; state: string }> { return this.request(this.route(workspaceId, conversationId, "/attachments/uploads"), input); }
  uploadStatus(workspaceId: string, conversationId: string, uploadId: string): Promise<{ id: string; offset: number; size: number; state: string }> { return this.request(this.route(workspaceId, conversationId, `/attachments/uploads/${safeId(uploadId)}`)); }
  uploadChunk(workspaceId: string, conversationId: string, uploadId: string, offset: number, bytes: Uint8Array): Promise<{ id: string; offset: number }> { return this.request(this.route(workspaceId, conversationId, `/attachments/uploads/${safeId(uploadId)}/chunk`), { offset, data: Buffer.from(bytes).toString("base64") }); }
  completeUpload(workspaceId: string, conversationId: string, uploadId: string, permissions: Array<{ participantId: string; access: "read" | "edit" }>, expectedRevision?: number): Promise<{ attachment: NonNullable<ConversationView["attachments"]>[number]; revision: number }> { return this.request(this.route(workspaceId, conversationId, `/attachments/uploads/${safeId(uploadId)}/complete`), { permissions, ...(expectedRevision === undefined ? {} : { expectedRevision }) }); }
  cancelUpload(workspaceId: string, conversationId: string, uploadId: string): Promise<{ id: string; state: string }> { return this.request(this.route(workspaceId, conversationId, `/attachments/uploads/${safeId(uploadId)}/cancel`), {}); }
  async uploadAttachment(workspaceId: string, conversationId: string, input: { name: string; mimeType: string; bytes: Uint8Array; requestId?: string }, permissions: Array<{ participantId: string; access: "read" | "edit" }>) {
    const contentHash = createHash("sha256").update(input.bytes).digest("hex");
    const upload = await this.beginUpload(workspaceId, conversationId, { requestId: input.requestId ?? randomUUID(), name: input.name, mimeType: input.mimeType, size: input.bytes.byteLength, contentHash });
    let offset = upload.offset;
    while (offset < input.bytes.byteLength) offset = (await this.uploadChunk(workspaceId, conversationId, upload.id, offset, input.bytes.subarray(offset, offset + 128 * 1024))).offset;
    return this.completeUpload(workspaceId, conversationId, upload.id, permissions);
  }
  async downloadAttachment(workspaceId: string, conversationId: string, attachmentId: string, participantId?: string): Promise<Uint8Array> {
    const route = this.route(workspaceId, conversationId, `/attachments/${safeId(attachmentId)}/content`);
    const response = await this.response(`${route}${participantId ? `&participantId=${safeId(participantId)}` : ""}`);
    if (!response.ok) { await response.body?.cancel(); throw new AgentMeshClientError(response.status === 403 ? "ATTACHMENT_SCOPE_DENIED" : "ATTACHMENT_DOWNLOAD_FAILED", response.status); }
    const reader = response.body!.getReader(), chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > 128 * 1024 * 1024) throw new AgentMeshClientError("ATTACHMENT_TOO_LARGE"); chunks.push(value); } } finally { await reader.cancel().catch(() => {}); }
    return Buffer.concat(chunks);
  }
  capability(profile: ConversationProfile): Promise<ControlCapabilityStatus> { return this.request(`/api/v1/agents/tools/${safeId(profile.toolId)}/capability?model=${encodeURIComponent(profile.model)}&reasoningEffort=${encodeURIComponent(profile.reasoningEffort)}`); }
  probe(profile: ConversationProfile): Promise<ControlCapabilityStatus> { return this.request(`/api/v1/agents/tools/${safeId(profile.toolId)}/probe`, profile); }
  create(input: CreateConversation, requestId: string = randomUUID()): Promise<Receipt> { return this.request("/api/v1/conversations", { schemaVersion: 1, clientId: this.clientId, requestId, input }); }
  list(workspaceId?: string): Promise<{ conversations: ConversationView[] }> { return this.request(`/api/v1/conversations${workspaceId ? `?workspaceId=${safeId(workspaceId)}` : ""}`); }
  private route(workspaceId: string, conversationId: string, suffix = "") { return `/api/v1/conversations/${safeId(conversationId)}${suffix}?workspaceId=${safeId(workspaceId)}`; }
  show(workspaceId: string, conversationId: string): Promise<ConversationView> { return this.request(this.route(workspaceId, conversationId)); }
  messages(workspaceId: string, conversationId: string, before?: number, limit = 20, participantId?: string): Promise<{ messages: NonNullable<ConversationView["transport"]>["messages"]; hasMore: boolean; nextBefore: number }> {
    return this.request(`${this.route(workspaceId, conversationId, "/messages")}&limit=${limit}${before === undefined ? "" : `&before=${before}`}${participantId ? `&participantId=${safeId(participantId)}` : ""}`);
  }
  messageEvidence(workspaceId: string, conversationId: string, messageId: string): Promise<MessageEvidence> {
    return this.request(this.route(workspaceId, conversationId, `/messages/${safeId(messageId)}/evidence`));
  }
  /** Unified client audit history. System entries never become member input. */
  timeline(workspaceId: string, conversationId: string, before?: number, limit = 20): Promise<ConversationTimelinePage> {
    return this.request(`${this.route(workspaceId, conversationId, "/timeline")}&limit=${limit}${before === undefined ? "" : `&before=${before}`}`);
  }
  command(workspaceId: string, conversationId: string, command: ConversationCommand | WorkControlCommand, requestId: string = randomUUID(), expectedRevision?: number): Promise<Receipt> {
    return this.request(this.route(workspaceId, conversationId, "/commands"), { schemaVersion: 1, clientId: this.clientId,
      requestId, workspaceId, conversationId, ...(expectedRevision === undefined ? {} : { expectedRevision }), command });
  }
  send(workspaceId: string, conversationId: string, text: string, requestId: string = randomUUID(), participantIds?: string[], options: MessageRoutingOptions = {}): Promise<Receipt> {
    return this.command(workspaceId, conversationId, { kind: "send", text, ...(participantIds ? { participantIds } : {}), ...options }, requestId);
  }
  controlExecution(workspaceId: string, conversationId: string, command: Omit<Extract<ConversationCommand, { kind: "execution.control" }>, "kind">, requestId: string, expectedRevision: number): Promise<Receipt> {
    return this.command(workspaceId, conversationId, { kind: "execution.control", ...command }, requestId, expectedRevision);
  }
  deliverMessage(workspaceId: string, conversationId: string, messageId: string, requestId: string, expectedRevision: number): Promise<Receipt> {
    return this.command(workspaceId, conversationId, { kind: "message.deliver", messageId }, requestId, expectedRevision);
  }
  submitIntent(workspaceId: string, conversationId: string, text: string, requestId: string = randomUUID(), participantIds?: string[], expectedRevision?: number, options: MessageRoutingOptions = {}): Promise<Receipt> {
    return this.command(workspaceId, conversationId, { kind: "intent.submit", text, ...(participantIds ? { participantIds } : {}), ...options }, requestId, expectedRevision);
  }
  events(workspaceId: string, conversationId: string, after = 0, limit = 100): Promise<EventPage> {
    return this.request(`${this.route(workspaceId, conversationId, "/events")}&after=${after}&limit=${limit}`);
  }
  async *streamEvents(workspaceId: string, conversationId: string, after = 0, signal?: AbortSignal): AsyncGenerator<ConversationEvent> {
    const abort = new AbortController();
    const response = await this.response(`${this.route(workspaceId, conversationId, "/events")}&after=${after}`, {
      stream: true, signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.body?.cancel(); throw new AgentMeshClientError("STREAM_REJECTED", response.status);
    }
    const reader = response.body!.getReader(), decoder = new TextDecoder(); let pending = "", cursor = after;
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) return;
        pending += decoder.decode(value, { stream: true });
        if (pending.length > 512 * 1024) throw new AgentMeshClientError("EVENT_TOO_LARGE");
        let end: number;
        while ((end = pending.indexOf("\n\n")) >= 0) {
          const frame = pending.slice(0, end); pending = pending.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data: "));
          if (!data) continue;
          const event = JSON.parse(data.slice(6)) as ConversationEvent;
          if (!Number.isSafeInteger(event.sequence) || event.sequence !== cursor + 1) throw new AgentMeshClientError("EVENT_CURSOR_GAP");
          cursor = event.sequence; yield event;
        }
      }
    } finally { abort.abort(); await reader.cancel().catch(() => {}); }
  }
}
