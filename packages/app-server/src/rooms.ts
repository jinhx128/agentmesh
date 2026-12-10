import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { RoomActionSchema, RoomCommandRequestSchema, RoomMemberDetailSchema, RoomMemberSchema, roomGoalCompletionIssues, type RoomState } from "@agentmesh/core";
import { RoomMemberCredentials } from "@agentmesh/runtime/src/rooms/member-credentials.js";
import { RoomWorkflowService } from "@agentmesh/runtime/src/rooms/workflows.js";
import { RoomExecutionService } from "@agentmesh/runtime/src/rooms/executions.js";
import { RestrictedProbeManager } from "@agentmesh/runtime/src/invocations/restricted-probe-manager.js";
import { RoomSoftwareService } from "@agentmesh/runtime/src/rooms/software.js";
import { WorkspaceCheckRegistrationSchema } from "@agentmesh/runtime/src/invocations/workspace-check.js";
import { RoomExecutionPump } from "@agentmesh/runtime/src/rooms/execution-pump.js";
import { RoomStore, RoomRevisionConflict } from "@agentmesh/runtime/src/rooms/store.js";
import { RoomService } from "@agentmesh/runtime/src/rooms/service.js";
import { RoomCommandError } from "@agentmesh/runtime/src/rooms/tasks.js";
import { projectRoomOverview } from "@agentmesh/runtime/src/rooms/projections.js";
import { RoomContextService, redactRoomContext } from "@agentmesh/runtime/src/rooms/context.js";
import { RoomMaterialService, RoomMaterialProvisionSchema } from "@agentmesh/runtime/src/rooms/materials.js";
import { RoomArtifactService } from "@agentmesh/runtime/src/rooms/artifacts.js";
import { readRoomTurnEvidence, readMessageDeliveryEvidence } from "@agentmesh/runtime/src/rooms/evidence.js";
import { RoomCapabilityProbeManager } from "@agentmesh/runtime/src/invocations/room-probe-operations.js";
import { RoomSupervisor, type RoomSupervisorOptions } from "@agentmesh/runtime/src/rooms/supervisor.js";
import { RoomMemberRecovery, MemberSessionRecoveryInput } from "@agentmesh/runtime/src/rooms/member-session.js";
import { storageDirectory } from "@agentmesh/runtime/src/fs/transactions.js";
import { currentWorkspaceRegistryEntry, listRegisteredWorkspaces, registerWorkspace, resolveRegisteredWorkspace } from "@agentmesh/runtime/src/workspaces/registry.js";
import { readRoomHistory, roomInteger, RoomHttpError, streamRoomEvents } from "./room-events.js";
import { serializeRoomView } from "./room-views.js";
import { resolveRoomStudioCommand } from "./room-commands.js";
import { StudioDiscovery, StudioDiscoveryError } from "./discovery.js";
import { readStudioCall } from "./calls-browser.js";
import { readStudioRun } from "./packet-browser.js";

export interface StudioRoomOptions {
  configPath?: string;
  autoStart?: boolean;
  registryPath?: string;
  managedRoot?: string;
  supervisor?: RoomSupervisorOptions;
  eventPollIntervalMs?: number;
  /** Set only by an authenticated Studio host; never by a room command. */
  memberCredentialsEnabled?: boolean;
}
type Workspace = ReturnType<typeof currentWorkspaceRegistryEntry>;
type Session = { service: RoomService; supervisor: RoomSupervisor; executions: RoomExecutionService; workflows: RoomWorkflowService; software: RoomSoftwareService; executionPump: RoomExecutionPump; owned: boolean; error: string | null };
type ConfigurationStatus = { enabled: boolean; error?: string; code?: string };
const Id = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const CreateRoom = z.strictObject({
  idempotencyKey: Id.optional(),
  title: z.string().trim().min(1).max(500), outputPath: z.string().min(1).optional(), workspaceId: z.string().min(1).optional(),
  members: z.array(RoomMemberSchema.pick({ agentId: true, name: true, responsibility: true, role: true })).min(1).max(32),
});
const Preview = z.strictObject({ memberId: Id, goalId: Id.nullable(), taskId: Id.nullable(), triggerMessageIds: z.array(Id).max(100), reviewTargetId: Id.nullable().optional() });
const ViewCursor = z.strictObject({ sequence: z.number().int().nonnegative(), idempotencyKey: Id });

/** HTTP only binds the local authenticated user. Scheduling remains entirely
 * within the runtime supervisor, whose persisted lease spans Studio instances. */
export class StudioRooms {
  private sessions = new Map<string, Promise<Session>>();
  private openedWorkspaces = new Map<string, Workspace>();
  private streams = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<void> | null = null;
  private closed = false;
  private probes = new RoomCapabilityProbeManager(undefined, { persistentMemberSessions: true });
  private credentials = new RoomMemberCredentials();
  private restrictedProbes = new RestrictedProbeManager();
  constructor(readonly cwd: string, readonly options: StudioRoomOptions = {}, private readonly discovery = new StudioDiscovery()) {}
  private workspaces(url?: URL): Workspace[] {
    const current = currentWorkspaceRegistryEntry(this.cwd), id = url?.searchParams.get("workspace_id"), scope = url?.searchParams.get("scope") ?? "all";
    if (!["all", "current", "workspace"].includes(scope)) throw new RoomHttpError(400, "invalid_scope", "工作区范围无效");
    if (id) {
      const workspace = resolveRegisteredWorkspace(id, { currentWorkspace: this.cwd, registryPath: this.options.registryPath });
      if (!workspace) throw new RoomHttpError(404, "workspace_missing", "工作区不存在或已停用");
      return [workspace];
    }
    if (scope === "workspace") throw new RoomHttpError(400, "workspace_required", "需要工作区 ID");
    if (scope === "current") return [current];
    return [current, ...listRegisteredWorkspaces({ registryPath: this.options.registryPath }).filter(w => w.enabled && w.id !== current.id)];
  }
  private roomIds(workspace: Workspace): Promise<string[]> {
    return this.discovery.read("rooms", { workspace: workspace.path });
  }
  private async locate(roomId: string, url: URL): Promise<Workspace> {
    Id.parse(roomId);
    const found: Workspace[] = [];
    for (const workspace of this.workspaces(url)) if ((await this.roomIds(workspace)).includes(roomId)) found.push(workspace);
    if (!found.length) throw new RoomHttpError(404, "room_missing", "协作群不存在");
    if (found.length > 1) throw new RoomHttpError(409, "workspace_required", "多个工作区存在该群，请选择所属工作区");
    return found[0];
  }
  private session(workspace: Workspace, roomId: string): Promise<Session> {
    this.openedWorkspaces.set(workspace.id, workspace);
    const key = workspace.id + ":" + roomId;
    let pending = this.sessions.get(key);
    if (!pending) {
      pending = (async () => {
        const service = new RoomService(new RoomStore(workspace.path), { publicRoomHistory: true }, { softwareEnabled: this.options.memberCredentialsEnabled, minimumMembers: 2 }), supervisor = new RoomSupervisor(service, { ...this.options.supervisor, persistentMemberSessions: true, configPath: this.options.configPath, enabled: () => this.enabled(workspace.path) });
        const executions = new RoomExecutionService(service), software = new RoomSoftwareService(service);
        const session: Session = { service, supervisor, executions, workflows: new RoomWorkflowService(service), software, executionPump: new RoomExecutionPump(service, executions, software, this.options.configPath), owned: false, error: null };
        if (this.options.autoStart !== false && !this.closed) {
          try { session.owned = await supervisor.start(roomId); }
          catch (error) { session.error = String(error); }
        }
        return session;
      })();
      this.sessions.set(key, pending);
      void pending.catch(() => this.sessions.delete(key));
    }
    return pending;
  }
  start(): void {
    if (this.timer || this.closed || this.options.autoStart === false) return;
    const refresh = () => {
      if (this.refreshing || this.closed) return;
      this.refreshing = (async () => {
        // Only resume the launch workspace and workspaces explicitly opened
        // through a read/action. A registry entry is not permission to scan a
        // disconnected or protected directory on every application launch.
        const current = currentWorkspaceRegistryEntry(this.cwd);
        const workspaces = new Map(this.openedWorkspaces);
        workspaces.set(current.id, current);
        for (const workspace of workspaces.values()) {
          try {
            const ids = await this.roomIds(workspace);
            const configuration = ids.length && this.options.memberCredentialsEnabled ? await this.configurationStatus(workspace.path) : undefined;
            for (const id of ids) {
              if (this.closed) return;
              const session = await this.session(workspace, id);
              if (!session.owned) {
                try { session.owned = await session.supervisor.start(id); session.error = null; }
                catch (error) { session.error = String(error); }
              }
              if (session.owned && this.options.memberCredentialsEnabled && configuration?.enabled) {
                try { await session.executionPump.pump(id); }
                catch { session.error = "目录执行流水线等待检查或用户核对"; }
              }
            }
          } catch { /* Read endpoints report inaccessible workspaces individually. */ }
        }
      })().catch(() => {}).finally(() => { this.refreshing = null; });
    };
    this.timer = setInterval(refresh, 1000); this.timer.unref(); refresh();
  }
  async close(): Promise<void> {
    this.credentials.close();
    this.closed = true; if (this.timer) clearInterval(this.timer);
    this.discovery.close();
    for (const close of this.streams) close();
    await this.refreshing;
    await Promise.allSettled([...this.sessions.values()].map(async pending => (await pending).supervisor.close()));
    await Promise.allSettled([...this.sessions.values()].map(async pending => (await pending).workflows.close()));
    await Promise.allSettled([...this.sessions.values()].map(async pending => (await pending).executions.close()));
    await Promise.allSettled([...this.sessions.values()].map(async pending => (await pending).software.close()));
    await this.probes.close();
    await this.restrictedProbes.close();
  }
  private async configurationStatus(workspace: string): Promise<ConfigurationStatus> {
    try { return { enabled: await this.enabled(workspace) }; }
    catch (error) {
      return { enabled: false, error: error instanceof StudioDiscoveryError ? error.message : "配置读取暂不可用，请检查配置、权限或稍后刷新", code: error instanceof StudioDiscoveryError ? error.code : "io_failed" };
    }
  }
  private async runtime(session: Session, configuration?: ConfigurationStatus) {
    const config = configuration ?? await this.configurationStatus(session.service.store.workspace);
    return { status: config.error ? "error" : !config.enabled ? "disabled" : session.error ? "error" : this.options.autoStart === false ? "offline" : session.owned ? "online" : "external_owner", error: config.error ?? session.error ?? session.workflows.lastError ?? session.executionPump.lastError ?? session.supervisor.lastError, ...(config.code ? { code: config.code } : {}) };
  }
  private enabled(workspace: string): Promise<boolean> {
    // Cache only an in-flight read for this exact workspace/config pair. Never
    // retain a stale enabled=true result after a user disables execution.
    return this.discovery.read("roomsEnabled", { workspace, configPath: this.options.configPath });
  }
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    try { if (this.closed) throw new RoomHttpError(503, "server_closing", "服务正在关闭"); await this.route(request, response, url); }
    catch (error) {
      if (response.headersSent) { response.end(); return; }
      const known = error instanceof RoomHttpError;
      const status = known ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : error instanceof RoomRevisionConflict || (error instanceof Error && error.message === "idempotency key already used by a different command") ? 409 : error instanceof RoomCommandError ? 422 : (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 503;
      json(response, status, { code: known || error instanceof StudioDiscoveryError ? error.code : status === 400 ? "invalid_request" : status === 404 ? "not_found" : status === 409 ? "conflict" : status === 422 ? "command_rejected" : "room_unavailable", error: error instanceof z.ZodError ? "请求字段不符合协作群合同" : error instanceof Error ? error.message : String(error) });
    }
  }
  private async route(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent), method = request.method ?? "GET";
    if (parts.length === 4 && parts[3] === "member-commands") {
      const auth = request.headers.authorization;
      const token = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!this.credentials.authenticate(token, parts[2])) throw new RoomHttpError(401, "invalid_member_credential", "成员凭据已失效");
    }
    if (parts.length === 2) {
      if (method === "GET") {
        const workspaces = this.workspaces(url), rooms: unknown[] = [], diagnostics: unknown[] = [];
        for (const workspace of workspaces) {
          try {
            const ids = await this.roomIds(workspace);
            const configuration = ids.length ? await this.configurationStatus(workspace.path) : undefined;
            for (const id of ids) {
              try { const session = await this.session(workspace, id); rooms.push({ ...session.service.readRoomOverview(id), workspaceId: workspace.id, executionDispatches: session.workflows.ownedIds(), runtime: await this.runtime(session, configuration) }); }
              catch (error) { diagnostics.push({ workspaceId: workspace.id, roomId: id, error: String(error) }); }
            }
          } catch (error) { diagnostics.push({ workspaceId: workspace.id, error: String(error) }); }
        }
        json(response, 200, { schemaVersion: 1, rooms, workspaces, diagnostics }); return;
      }
      requireMethod(method, "POST");
      const input = CreateRoom.parse(await body(request));
      if (!await this.enabled(this.cwd)) throw new RoomHttpError(503, "rooms_disabled", "协作群功能已关闭，已有记录仍可读取");
      let workspace: Workspace;
      if (input.workspaceId) {
        const existing = resolveRegisteredWorkspace(input.workspaceId, { currentWorkspace: this.cwd, registryPath: this.options.registryPath });
        if (!existing) throw new RoomHttpError(404, "workspace_missing", "工作区不存在或已停用");
        workspace = existing;
      } else {
        const directory = path.join(this.options.managedRoot ?? path.join(os.homedir(), ".local", "share", "agentmesh", "room-workspaces"), input.idempotencyKey ? createHash("sha256").update(input.idempotencyKey).digest("hex") : randomUUID());
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        workspace = currentWorkspaceRegistryEntry(directory);
      }
      const outputPath = input.outputPath ?? storageDirectory(workspace.path, ["outputs"], true);
      const service = new RoomService(new RoomStore(workspace.path), {}, { minimumMembers: 2 });
      const state = await service.createRoom({ title: input.title, members: input.members, outputPath, idempotencyKey: input.idempotencyKey });
      registerWorkspace(workspace.path, { registryPath: this.options.registryPath, label: input.title });
      const session = await this.session(workspace, state.room.id);
      json(response, 201, { schemaVersion: 1, roomId: state.room.id, workspace, room: state.room, members: state.members, runtime: await this.runtime(session) }); return;
    }
    const roomId = parts[2], workspace = await this.locate(roomId, url), session = await this.session(workspace, roomId);
    const { service } = session, store = service.store, resource = parts.slice(3).join("/");
    if (parts[3] === "members" && parts[5] === "recovery" && parts.length === 6) {
      if (!this.options.memberCredentialsEnabled) throw new RoomHttpError(403, "authenticated_host_required", "会话恢复需要认证服务");
      const memberId = Id.parse(parts[4]);
      if (method === "GET") { json(response, 200, await this.discovery.read("memberRecovery", { workspace: store.workspace, roomId, memberId })); return; }
      requireMethod(method, "POST");
      const input = MemberSessionRecoveryInput.extend({ sharePublicHistory: z.literal(true) }).parse(await body(request));
      json(response, 200, await new RoomMemberRecovery(service).replace(roomId, memberId, input)); return;
    }
    if (parts[3] === "tasks" && parts[5] === "execution-config" && parts.length === 6) {
      requireMethod(method, "POST");
      if (!this.options.memberCredentialsEnabled) throw new RoomHttpError(403, "authenticated_host_required", "自动执行配置需要认证服务");
      const input = z.strictObject({ target: z.string().min(1), settingsPath: z.string().min(1), registeredCheckId: Id, expectedRevision: z.number().int().nonnegative(), idempotencyKey: Id }).parse(await body(request));
      json(response, 200, { task: await session.executionPump.configure(roomId, { ...input, taskId: Id.parse(parts[4]) }) }); return;
    }
    if (resource === "executions/checks") {
      if (!this.options.memberCredentialsEnabled) throw new RoomHttpError(403, "authenticated_host_required", "检查命令注册需要认证服务");
      if (method === "GET") { json(response, 200, { checks: session.software.list() }); return; }
      requireMethod(method, "POST"); json(response, 201, { check: session.software.register(WorkspaceCheckRegistrationSchema.parse(await body(request))) }); return;
    }
    if (parts[3] === "executions" && parts.length === 6 && ["check", "report"].includes(parts[5])) {
      requireMethod(method, "POST");
      if (!this.options.memberCredentialsEnabled || !await this.enabled(store.workspace)) throw new RoomHttpError(403, "authenticated_host_required", "软件检查需要认证服务");
      const executionId = Id.parse(parts[4]);
      if (parts[5] === "check") {
        const input = z.strictObject({ registeredCheckId: Id, idempotencyKey: Id }).parse(await body(request));
        json(response, 202, { execution: await session.software.check(roomId, { ...input, executionId }) }); return;
      }
      const input = z.strictObject({ checkExecutionId: Id, idempotencyKey: Id }).parse(await body(request));
      const version = await session.software.publishReport(roomId, { ...input, executionId });
      json(response, 200, { artifactVersionId: version.id }); return;
    }
    if (resource === "executions/capability") {
      requireMethod(method, "POST");
      if (!this.options.memberCredentialsEnabled || !await this.enabled(store.workspace)) throw new RoomHttpError(403, "authenticated_host_required", "能力验证需要启用认证的服务");
      const input = z.strictObject({ memberId: Id, settingsPath: z.string().min(1), idempotencyKey: Id }).parse(await body(request));
      const member = store.read(roomId).members.find(m => m.id === input.memberId && m.enabled); if (!member) throw new RoomHttpError(404, "member_missing", "成员不存在");
      json(response, 202, this.restrictedProbes.start({ workspace: store.workspace, agentId: member.agentId, settingsPath: input.settingsPath, idempotencyKey: input.idempotencyKey, configPath: this.options.configPath })); return;
    }
    if (parts[3] === "executions" && parts[4] === "capability" && (parts.length === 6 || parts.length === 7 && parts[6] === "cancel")) {
      const id = Id.parse(parts[5]);
      if (parts.length === 7) { requireMethod(method, "POST"); json(response, 200, await this.restrictedProbes.cancel(store.workspace, id)); }
      else { requireMethod(method, "GET"); json(response, 200, this.restrictedProbes.get(store.workspace, id)); }
      return;
    }
    if (resource === "executions") {
      requireMethod(method, "GET"); json(response, 200, { executions: session.executions.list(roomId) }); return;
    }
    if (parts[3] === "executions" && parts.length === 6 && parts[5] === "evidence") {
      requireMethod(method, "GET"); const ref = session.executions.list(roomId).find(e => e.id === Id.parse(parts[4]));
      if (!ref) throw new RoomHttpError(404, "execution_missing", "执行记录不存在");
      if (ref.kind === "call") { json(response, 200, { kind: ref.kind, execution: ref, evidence: readStudioCall(ref.referenceId!, { cwd: store.workspace, previewBytes: 32768 }) }); return; }
      if (ref.kind === "workflow" || ref.kind === "run") { json(response, 200, { kind: ref.kind, execution: ref, evidence: readStudioRun(ref.referenceId!, { cwd: store.workspace, previewBytes: 32768, eventLimit: 50 }) }); return; }
      json(response, 200, { kind: ref.kind, execution: ref, evidence: ref.resultRef ? JSON.parse(store.readBlob(roomId, ref.resultRef).toString("utf8")) : null }); return;
    }
    if (resource === "executions/link") {
      requireMethod(method, "POST");
      const input = z.strictObject({ taskId: Id, kind: z.enum(["workflow", "run", "call"]), referenceId: Id, idempotencyKey: Id }).parse(await body(request));
      json(response, 200, { execution: await session.executions.link(roomId, input) }); return;
    }
    if (resource === "executions/start") {
      requireMethod(method, "POST");
      if (!this.options.memberCredentialsEnabled || !await this.enabled(store.workspace)) throw new RoomHttpError(403, "authenticated_host_required", "目录执行需要启用认证的服务");
      const input = z.strictObject({ taskId: Id, target: z.string().min(1), settingsPath: z.string().min(1), prompt: z.string().min(1).max(262144), timeoutMs: z.number().int().min(1000).max(3600000), idempotencyKey: Id }).parse(await body(request));
      json(response, 202, { execution: await session.executions.start(roomId, { ...input, configPath: this.options.configPath }) }); return;
    }
    if (parts[3] === "executions" && parts.length === 6 && parts[5] === "dispatch") {
      requireMethod(method, "POST");
      if (!this.options.memberCredentialsEnabled || !await this.enabled(store.workspace)) throw new RoomHttpError(403, "authenticated_host_required", "工作流调度需要启用认证的服务");
      const input = z.strictObject({ idempotencyKey: Id, timeoutMs: z.number().int().min(1).max(3_600_000) }).parse(await body(request));
      json(response, 202, { execution: await session.workflows.dispatch(roomId, { ...input, executionId: Id.parse(parts[4]), configPath: this.options.configPath }) }); return;
    }
    if (parts[3] === "executions" && parts.length === 6 && ["refresh", "stop", "reconcile"].includes(parts[5])) {
      requireMethod(method, "POST"); const executionId = Id.parse(parts[4]);
      if (parts[5] === "refresh") { json(response, 200, { execution: await session.executions.refresh(roomId, executionId) }); return; }
      if (parts[5] === "stop") { const ref = session.executions.list(roomId).find(e => e.id === executionId); if (ref?.dispatchId) await session.workflows.stop(executionId); else if (ref?.kind === "check") await session.software.stop(executionId); else await session.executions.stop(executionId); json(response, 200, { stopped: true }); return; }
      const input = z.strictObject({ evidence: z.string().min(1).max(8192), idempotencyKey: Id }).parse(await body(request));
      json(response, 200, { execution: await session.executions.reconcile(roomId, { ...input, executionId }) }); return;
    }
    if (resource === "member-credentials") {
      requireMethod(method, "POST");
      if (!this.options.memberCredentialsEnabled) throw new RoomHttpError(403, "authenticated_host_required", "成员凭据需要启用认证的服务");
      const input = z.strictObject({ turnId: Id, ttlMs: z.number().int().min(1).max(3600000).optional() }).parse(await body(request));
      const state = store.read(roomId), turn = state.turns.find(t => t.id === input.turnId), goal = state.goals.find(g => g.id === turn?.goalId);
      if (!turn || turn.state !== "running" || !goal || goal.state !== "active" || state.room.currentGoalId !== goal.id || state.room.state !== "open") throw new RoomHttpError(409, "turn_not_active", "只能为当前活动回合签发成员凭据");
      const token = this.credentials.issue({ roomId, workspace: store.workspace, memberId: turn.memberId, turnId: turn.id, attemptId: turn.attemptId, epoch: turn.epoch, goalId: goal.id, goalGeneration: goal.generation }, { ttlMs: input.ttlMs });
      // Deliberately serialize only this credential response directly. Generic
      // Room views remain secret-redacted; this user-authenticated handoff is
      // no-store and never persisted in room history.
      response.writeHead(201, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify({ token, roomId, turnId: turn.id, expiresInMs: input.ttlMs ?? 300000 })); return;
    }
    if (resource === "member-commands") {
      requireMethod(method, "POST");
      if (!await this.enabled(store.workspace)) throw new RoomHttpError(403, "rooms_disabled", "协作群功能已关闭");
      const auth = request.headers.authorization;
      const token = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const scoped = this.credentials.resolve(token, roomId, store.workspace);
      const state = store.read(roomId), turn = state.turns.find(t => t.id === scoped?.turnId), goal = state.goals.find(g => g.id === scoped?.goalId);
      if (!scoped || !turn || turn.state !== "running" || turn.attemptId !== scoped.attemptId || turn.memberId !== scoped.memberId || turn.epoch !== scoped.epoch || !goal || goal.generation !== scoped.goalGeneration || goal.state !== "active" || state.room.currentGoalId !== goal.id || state.room.state !== "open") throw new RoomHttpError(401, "invalid_member_credential", "成员凭据已失效");
      const input = RoomCommandRequestSchema.parse(await body(request));
      if (!this.credentials.resolve(token, roomId, store.workspace)) throw new RoomHttpError(401, "invalid_member_credential", "成员凭据已失效");
      if (input.goalId !== scoped.goalId || input.goalGeneration !== scoped.goalGeneration || !RoomActionSchema.safeParse(input.command).success) throw new RoomHttpError(403, "member_scope", "命令超出成员回合范围");
      const result = await service.applyRoomCommand(roomId, input, { kind: "member", memberId: scoped.memberId, turnId: scoped.turnId, attemptId: scoped.attemptId, epoch: scoped.epoch }, () => {
        if (!this.credentials.resolve(token, roomId, store.workspace)) throw new RoomHttpError(401, "invalid_member_credential", "成员凭据已失效");
      });
      json(response, result.receipt.status === "accepted" ? 200 : result.receipt.failureCode === "stale_revision" ? 409 : 422,
        { schemaVersion: 1, roomId, revision: result.state.room.revision, cursor: result.state.room.sequence, replayed: result.replayed, receipt: result.receipt }); return;
    }
    if (parts[3] === "members" && parts[5] === "capability" && parts.length === 6) {
      const member = store.readCollection(roomId, store.readIndex(roomId), "members").find(m => m.id === parts[4]);
      if (!member) throw new RoomHttpError(404, "member_missing", "成员不属于此群");
      if (method === "GET") {
        json(response, 200, await this.probes.inspect(workspace.path, member.agentId, this.options.configPath)); return;
      }
      requireMethod(method, "POST");
      const input = z.strictObject({ idempotencyKey: Id }).parse(await body(request));
      if (!member.enabled || !await this.enabled(workspace.path)) throw new RoomHttpError(422, "probe_disabled", "请先启用成员及协作群功能");
      json(response, 202, await this.probes.start({ workspace: workspace.path, agentId: member.agentId, configPath: this.options.configPath, idempotencyKey: input.idempotencyKey })); return;
    }
    if (parts[3] === "members" && parts[5] === "capability" && parts[6] === "cancel" && parts.length === 7) {
      requireMethod(method, "POST");
      const input = z.strictObject({ operationId: Id }).parse(await body(request));
      const member = store.readCollection(roomId, store.readIndex(roomId), "members").find(m => m.id === parts[4]);
      if (!member) throw new RoomHttpError(404, "member_missing", "成员不属于此群");
      await this.probes.cancel(workspace.path, member.agentId, input.operationId);
      json(response, 200, { cancelled: true }); return;
    }
    if (resource === "overview") {
      requireMethod(method, "GET"); const index = store.readIndex(roomId), state = { schemaVersion: 1, room: index.room } as RoomState;
      for (const collection of ["members", "goals", "tasks", "turns", "executions", "outbox", "decisions", "recordedDecisions", "actionRequests", "controlRequests", "grants", "materialRequests", "artifactVersions", "reviews"] as const) Object.assign(state, { [collection]: store.readCollection(roomId, index, collection) });
      const latestTurns = new Map(state.turns.map(turn => [turn.memberId, turn.id]));
      json(response, 200, { schemaVersion: 1, roomId, revision: state.room.revision, cursor: state.room.sequence, softwareEnabled: this.options.memberCredentialsEnabled === true, executionDispatches: session.workflows.ownedIds(), overview: projectRoomOverview(state), room: state.room, workspace,
        members: state.members, goals: state.goals, tasks: state.tasks, decisions: state.decisions, recordedDecisions: state.recordedDecisions, actionRequests: state.actionRequests, controlRequests: state.controlRequests, grants: state.grants, materialRequests: state.materialRequests, artifacts: state.artifactVersions, turns: state.turns,
        reviews: state.reviews, executions: state.executions, completionIssues: Object.fromEntries(state.goals.map(g => [g.id, roomGoalCompletionIssues(state, g.id)])),
        activity: state.turns.filter(t => ["starting", "running", "stopping"].includes(t.state) || latestTurns.get(t.memberId) === t.id).map(t => {
          const { turnId, memberId, startedAt, endedAt, configuredModel, actualModel } = readRoomTurnEvidence(store, roomId, t, false);
          return { turnId, memberId, startedAt, endedAt, configuredModel, actualModel };
        }), runtime: await this.runtime(session) }); return;
    }
    if (resource === "history" || resource === "events") {
      requireMethod(method, "GET");
      const after = roomInteger(url.searchParams.get("after") ?? (typeof request.headers["last-event-id"] === "string" ? request.headers["last-event-id"] : null), 0);
      if (resource === "history") json(response, 200, readRoomHistory(store, roomId, after, roomInteger(url.searchParams.get("limit"), 100, 500)));
      else {
        let close: () => void;
        close = streamRoomEvents(response, cursor => readRoomHistory(store, roomId, cursor, 100), after, { pollIntervalMs: this.options.eventPollIntervalMs, onClose: () => this.streams.delete(close) });
        this.streams.add(close);
      }
      return;
    }
    if (resource === "message-status") {
      requireMethod(method, "POST");
      const { sequences } = z.strictObject({ sequences: z.array(z.number().int().nonnegative()).max(500) }).parse(await body(request));
      const index = store.readIndex(roomId);
      const messages = [...new Set(sequences)].flatMap(sequence => store.readMessageRange(roomId, index, sequence - 1, sequence))
        .map(({ id, sequence, deliveryState }) => ({ id, sequence, deliveryState }));
      json(response, 200, { revision: index.room.revision, messages }); return;
    }
    if (resource === "materials/provide") {
      requireMethod(method, "POST");
      const input = RoomMaterialProvisionSchema.parse(await body(request));
      const result = await new RoomMaterialService(store).provide(roomId, input);
      json(response, 200, { schemaVersion: 1, roomId, revision: result.state.room.revision, cursor: result.state.room.sequence, replayed: result.replayed, receipt: result.receipt }); return;
    }
    if (resource === "commands" || (resource === "view-cursor" && method === "PUT")) {
      requireMethod(method, resource === "commands" ? "POST" : "PUT");
      const data = await body(request);
      const input = resource === "commands" ? resolveRoomStudioCommand(store, roomId, data) : (() => { const view = ViewCursor.parse(data); return { idempotencyKey: view.idempotencyKey, goalId: null, goalGeneration: null, command: { type: "view_cursor.update" as const, sequence: view.sequence } }; })();
      const result = await service.applyRoomCommand(roomId, input, { kind: "user" });
      json(response, result.receipt.status === "accepted" ? 200 : result.receipt.failureCode === "stale_revision" ? 409 : result.receipt.status === "unsupported" ? 422 : 422,
        { schemaVersion: 1, roomId, revision: result.state.room.revision, cursor: result.state.room.sequence, replayed: result.replayed, receipt: result.receipt }); return;
    }
    if (resource === "view-cursor") {
      requireMethod(method, "GET"); const { room } = store.readIndex(roomId);
      json(response, 200, { schemaVersion: 1, roomId, revision: room.revision, sequence: room.viewSequence, cursor: room.sequence }); return;
    }
    if (resource === "context-preview") {
      requireMethod(method, "POST"); json(response, 200, new RoomContextService(store).preview(roomId, Preview.parse(await body(request)))); return;
    }
    requireMethod(method, "GET");
    if (parts[3] === "messages" && parts[5] === "delivery" && parts.length === 6) {
      requireMethod(method, "GET"); json(response, 200, readMessageDeliveryEvidence(store,roomId,Id.parse(parts[4]))); return;
    }
    if (parts[3] === "messages" && parts.length === 5) {
      const state = store.read(roomId), message = state.messages.find(m => m.id === parts[4]);
      if (!message) throw new RoomHttpError(404, "message_missing", "消息不属于此群");
      json(response, 200, { schemaVersion: 1, roomId, revision: state.room.revision, message }); return;
    }
    if (parts[3] === "materials" && parts.length === 5) {
      const state = store.read(roomId), version = state.materialVersions.find(v => v.id === parts[4]);
      if (!version) throw new RoomHttpError(404, "material_missing", "资料版本不属于此群");
      const view = redactRoomContext(store.readBlob(roomId, version.bodyRef).toString("utf8"));
      json(response, 200, { schemaVersion: 1, roomId, revision: state.room.revision, version, body: view.content, redacted: view.redacted }); return;
    }
    if (parts[3] === "turns" && parts[5] === "evidence" && parts.length === 6) {
      const turn = store.read(roomId).turns.find(t => t.id === parts[4]);
      if (!turn) throw new RoomHttpError(404, "turn_missing", "回合不属于此群");
      json(response, 200, readRoomTurnEvidence(store, roomId, turn)); return;
    }
    if (resource === "context") {
      const state = store.read(roomId);
      json(response, 200, { schemaVersion: 1, roomId, revision: state.room.revision, entries: state.contextEntries, materials: state.materialVersions, decisions: state.recordedDecisions }); return;
    }
    if (parts[3] === "members" && parts.length === 5) {
      const state = store.read(roomId), member = state.members.find(m => m.id === parts[4]);
      if (!member) throw new RoomHttpError(404, "member_missing", "成员不属于此群");
      json(response, 200, RoomMemberDetailSchema.parse({ schemaVersion: 1, roomId, revision: state.room.revision, member,
        tasks: state.tasks.filter(t => t.ownerId === member.id || t.reviewerId === member.id), turns: state.turns.filter(t => t.memberId === member.id), pendingMessageIds: state.messages.filter(m => m.to === member.id && ["queued", "claimed"].includes(m.deliveryState)).map(m => m.id) })); return;
    }
    if (parts[3] === "turns" && parts[5] === "context" && parts.length === 6) {
      if (!store.read(roomId).turns.some(t => t.id === parts[4])) throw new RoomHttpError(404, "turn_missing", "回合不属于此群");
      json(response, 200, new RoomContextService(store).readTurnContext(roomId, parts[4])); return;
    }
    if (parts[3] === "artifacts" && parts[5] === "versions" && parts.length === 7) {
      const state = store.read(roomId);
      if (!state.artifactVersions.some(v => v.id === parts[6] && v.artifactId === parts[4])) throw new RoomHttpError(404, "artifact_missing", "成果版本不属于此群或成果");
      json(response, 200, new RoomArtifactService(store).readVersion(roomId, parts[6])); return;
    }
    throw new RoomHttpError(404, "route_missing", "接口不存在");
  }
}

function json(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); response.end(serializeRoomView(payload));
}
function requireMethod(actual: string, expected: string): void {
  if (actual !== expected) throw new RoomHttpError(405, "method_not_allowed", "请求方法不支持");
}
async function body(request: IncomingMessage): Promise<unknown> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) throw new RoomHttpError(415, "json_required", "需要 application/json");
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); bytes += data.length;
    // Allow a 256 KiB artifact plus its escaped JSON framing without unbounded input.
    if (bytes > 2 * 1024 * 1024) throw new RoomHttpError(413, "body_too_large", "请求正文超过上限");
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
