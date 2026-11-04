import {
  RoomActionReceiptSchema,
  RoomCommandRequestSchema,
  RoomEventPageSchema,
  RoomEventSchema,
  RoomMessageSchema,
  RoomOverviewSchema,
  RoomStateSchema,
  type RoomEventPage,
  type RoomOverview,
  type RoomState,
} from "@agentmesh/core";

export type RoomCommandRequest = ReturnType<typeof RoomCommandRequestSchema.parse>;
export interface RoomClientOptions {
  /** HTTP origin using the literal loopback address 127.0.0.1 or [::1]. */
  url: string;
  /** User or member-scoped credential; sent only in the Authorization header. */
  token?: string;
  fetch?: typeof fetch;
  /** Whole request deadline, including the response body; 1–120,000 ms. */
  timeoutMs?: number;
}
export interface RoomListOptions { scope?: "all" | "current" | "workspace"; workspaceId?: string }
export interface RoomHistoryOptions { after?: number; limit?: number; workspaceId?: string }
export interface RoomWorkspace { id: string; path: string; label: string }
export interface RoomRuntime { status: "online" | "external_owner" | "offline" | "disabled" | "error"; error: string | null }
export interface RoomListResponse {
  schemaVersion: 1;
  rooms: Array<RoomOverview & { workspaceId: string; runtime: RoomRuntime }>;
  workspaces: RoomWorkspace[];
  diagnostics: Array<{ workspaceId?: string; roomId?: string; error: string }>;
}
export interface RoomOverviewResponse {
  schemaVersion: 1; roomId: string; revision: number; cursor: number; overview: RoomOverview;
  room: RoomState["room"]; workspace: RoomWorkspace; members: RoomState["members"];
  goals: RoomState["goals"]; tasks: RoomState["tasks"]; turns: RoomState["turns"];
  decisions: RoomState["decisions"]; recordedDecisions: RoomState["recordedDecisions"];
  actionRequests: RoomState["actionRequests"]; controlRequests: RoomState["controlRequests"];
  grants: RoomState["grants"]; materialRequests: RoomState["materialRequests"];
  artifacts: RoomState["artifactVersions"]; reviews: RoomState["reviews"];
  activity: Array<{ turnId: string; memberId: string; startedAt: string | null; endedAt: string | null; actualModel: string | null; configuredModel: string | null }>;
  runtime: RoomRuntime; completionIssues: Record<string, string[]>;
}
export type RoomHistoryResponse = RoomEventPage & { messages: RoomState["messages"] };
export interface RoomCommandResponse {
  schemaVersion: 1; roomId: string; revision: number; cursor: number; replayed: boolean;
  receipt: RoomState["receipts"][number];
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/;
// A fixed vocabulary prevents a server's error code from echoing a credential.
const ERROR_MESSAGES = {
  invalid_url: "Room endpoint must be a literal loopback HTTP origin",
  invalid_request: "Invalid room request",
  invalid_response: "Invalid room response",
  network_error: "Room endpoint could not be reached",
  timeout: "Room request timed out",
  response_too_large: "Room response exceeds the size limit",
  redirect_rejected: "Room endpoint redirects are not allowed",
  http_error: "Room endpoint returned an error",
  unauthorized: "Room authentication failed",
  forbidden: "Room access denied",
  not_found: "Room resource was not found",
  conflict: "Room request conflicts with current state",
  command_rejected: "Room command was rejected",
  room_unavailable: "Room is unavailable",
  server_closing: "Room server is closing",
  invalid_scope: "Invalid room workspace scope",
  workspace_required: "Room workspace is required",
  workspace_missing: "Room workspace was not found",
  member_missing: "Room member was not found",
} as const;
export type RoomClientErrorCode = keyof typeof ERROR_MESSAGES;
export class RoomClientError extends Error {
  readonly code: RoomClientErrorCode;
  readonly status?: number;
  constructor(code: RoomClientErrorCode, status?: number) {
    const safeCode = Object.hasOwn(ERROR_MESSAGES, code) ? code : "http_error";
    super(ERROR_MESSAGES[safeCode]);
    this.name = "RoomClientError";
    this.code = safeCode;
    if (Number.isInteger(status) && status! >= 100 && status! <= 599) this.status = status;
  }
}

/** HTTP client only: no runtime/store imports, discovery, or workspace writes. */
export class RoomClient {
  #origin: string;
  #token?: string;
  #fetch: typeof fetch;
  #timeoutMs: number;

  constructor(options: RoomClientOptions) {
    this.#origin = parseOrigin(options.url);
    if (options.token !== undefined && (typeof options.token !== "string" || !/^[A-Za-z0-9._~+\/-]+=*$/.test(options.token))) throw new RoomClientError("invalid_request");
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 120_000) throw new RoomClientError("invalid_request");
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== "function") throw new RoomClientError("invalid_request");
  }

  async list(options: RoomListOptions = {}): Promise<RoomListResponse> {
    const params = new URLSearchParams();
    if (options.scope !== undefined) {
      if (!["all", "current", "workspace"].includes(options.scope)) throw new RoomClientError("invalid_request");
      params.set("scope", options.scope);
    }
    if (options.scope === "workspace" && !options.workspaceId) throw new RoomClientError("invalid_request");
    addWorkspace(params, options.workspaceId);
    return this.#request("/api/rooms", params);
  }

  async overview(roomId: string, workspaceId?: string): Promise<RoomOverviewResponse> {
    return this.#request(roomRoute(roomId, "overview"), workspaceParams(workspaceId), undefined, roomId);
  }

  async history(roomId: string, options: RoomHistoryOptions = {}): Promise<RoomHistoryResponse> {
    const params = workspaceParams(options.workspaceId);
    if (options.after !== undefined) {
      if (!isRevision(options.after)) throw new RoomClientError("invalid_request");
      params.set("after", String(options.after));
    }
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 500) throw new RoomClientError("invalid_request");
      params.set("limit", String(options.limit));
    }
    return this.#request(roomRoute(roomId, "history"), params, undefined, roomId);
  }

  /** Business rejections (409/422) retain their receipt; transport failures throw. */
  async command(roomId: string, request: RoomCommandRequest, workspaceId?: string): Promise<RoomCommandResponse> {
    return this.#command(roomId, "commands", request, workspaceId);
  }

  /** The server derives member authority from the scoped token, never the body. */
  async memberCommand(roomId: string, request: RoomCommandRequest, workspaceId?: string): Promise<RoomCommandResponse> {
    return this.#command(roomId, "member-commands", request, workspaceId);
  }

  async #command(roomId: string, resource: string, request: RoomCommandRequest, workspaceId?: string): Promise<RoomCommandResponse> {
    const parsed = RoomCommandRequestSchema.safeParse(request);
    if (!parsed.success) throw new RoomClientError("invalid_request");
    return this.#request(roomRoute(roomId, resource), workspaceParams(workspaceId), parsed.data, roomId);
  }

  async #request<T>(pathname: string, params: URLSearchParams, command?: RoomCommandRequest, roomId?: string): Promise<T> {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => { reject(new RoomClientError("timeout")); controller.abort(); }, this.#timeoutMs);
    });
    const operation = async (): Promise<T> => {
      const headers = new Headers({ accept: "application/json" });
      if (this.#token) headers.set("authorization", `Bearer ${this.#token}`);
      if (command) headers.set("content-type", "application/json");
      const query = params.toString();
      let response: Response;
      try {
        response = await this.#fetch(`${this.#origin}${pathname}${query ? `?${query}` : ""}`, {
          method: command ? "POST" : "GET", headers, redirect: "manual", signal: controller.signal,
          ...(command ? { body: JSON.stringify(command) } : {}),
        });
      } catch { throw new RoomClientError(controller.signal.aborted ? "timeout" : "network_error"); }
      if (controller.signal.aborted) { void response.body?.cancel().catch(() => {}); throw new RoomClientError("timeout"); }
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        void response.body?.cancel().catch(() => {});
        throw new RoomClientError("redirect_rejected", response.status);
      }
      const data = await readJson(response, controller.signal);
      if (command && (response.ok || response.status === 409 || response.status === 422)) {
        const result = commandResult(data, roomId!);
        if (result) return result as T;
        if (response.ok) throw new RoomClientError("invalid_response", response.status);
      }
      if (!response.ok) {
        const code = isRecord(data) && typeof data.code === "string" && Object.hasOwn(ERROR_MESSAGES, data.code) ? data.code as RoomClientErrorCode : "http_error";
        throw new RoomClientError(code, response.status);
      }
      if (!validReadResponse(data, pathname, roomId)) throw new RoomClientError("invalid_response", response.status);
      return data as T;
    };
    try { return await Promise.race([operation(), deadline]); }
    finally { clearTimeout(timeout); }
  }
}

function parseOrigin(value: string): string {
  // Validate the raw input too: URL normalizes dot paths, numeric hosts and
  // empty query/hash delimiters, all of which must be rejected here.
  if (typeof value !== "string" || !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/.test(value)) throw new RoomClientError("invalid_url");
  try {
    const url = new URL(value);
    if (url.port === "0") throw new RoomClientError("invalid_url");
    return url.origin;
  } catch { throw new RoomClientError("invalid_url"); }
}
function validateId(value: string): void {
  if (typeof value !== "string" || !ID.test(value)) throw new RoomClientError("invalid_request");
}
function roomRoute(roomId: string, resource: string): string { validateId(roomId); return `/api/rooms/${encodeURIComponent(roomId)}/${resource}`; }
function addWorkspace(params: URLSearchParams, workspaceId?: string): void {
  if (workspaceId !== undefined) { validateId(workspaceId); params.set("workspace_id", workspaceId); }
}
function workspaceParams(workspaceId?: string): URLSearchParams { const params = new URLSearchParams(); addWorkspace(params, workspaceId); return params; }
function isRecord(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function isRevision(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
const OverviewReadSchema = RoomOverviewSchema.loose();
const HistoryReadSchema = RoomEventPageSchema.loose().extend({
  events: RoomEventSchema.loose().array(), messages: RoomMessageSchema.loose().array(),
});
function validWorkspace(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" && ID.test(value.id)
    && typeof value.path === "string" && value.path.length > 0 && typeof value.label === "string";
}
function validRuntime(value: unknown): boolean {
  return isRecord(value) && typeof value.status === "string"
    && ["online", "external_owner", "offline", "disabled", "error"].includes(value.status)
    && (value.error === null || typeof value.error === "string");
}
function validReadResponse(data: unknown, pathname: string, roomId?: string): boolean {
  if (!isRecord(data) || data.schemaVersion !== 1) return false;
  if (pathname === "/api/rooms") {
    return Array.isArray(data.rooms) && data.rooms.every(room => isRecord(room)
      && OverviewReadSchema.safeParse(room).success && typeof room.workspaceId === "string" && ID.test(room.workspaceId) && validRuntime(room.runtime))
      && Array.isArray(data.workspaces) && data.workspaces.every(validWorkspace)
      && Array.isArray(data.diagnostics) && data.diagnostics.every(item => isRecord(item) && typeof item.error === "string"
        && [item.workspaceId, item.roomId].every(id => id === undefined || typeof id === "string" && ID.test(id)));
  }
  if (data.roomId !== roomId || !isRevision(data.revision) || !isRevision(data.cursor)) return false;
  if (pathname.endsWith("/history")) return HistoryReadSchema.safeParse(data).success;
  if (!OverviewReadSchema.safeParse(data.overview).success || !isRecord(data.overview)
    || data.overview.roomId !== roomId || data.overview.revision !== data.revision || data.overview.cursor !== data.cursor
    || !RoomStateSchema.shape.room.loose().safeParse(data.room).success || !isRecord(data.room)
    || data.room.id !== roomId || data.room.revision !== data.revision || data.room.sequence !== data.cursor
    || !validWorkspace(data.workspace) || !validRuntime(data.runtime)) return false;
  for (const key of ["members", "goals", "tasks", "turns", "decisions", "recordedDecisions", "grants", "materialRequests", "reviews", "controlRequests", "actionRequests"] as const) {
    if (!Array.isArray(data[key]) || !RoomStateSchema.shape[key].safeParse(data[key]).success) return false;
  }
  if (!RoomStateSchema.shape.artifactVersions.safeParse(data.artifacts).success || !Array.isArray(data.activity)
    || !data.activity.every(item => isRecord(item) && typeof item.turnId === "string" && ID.test(item.turnId)
      && typeof item.memberId === "string" && ID.test(item.memberId)
      && [item.startedAt, item.endedAt, item.actualModel, item.configuredModel].every(value => value === null || typeof value === "string"))) return false;
  return isRecord(data.completionIssues) && Object.values(data.completionIssues).every(issues => Array.isArray(issues) && issues.every(issue => typeof issue === "string"));
}
function commandResult(data: unknown, roomId: string): RoomCommandResponse | null {
  if (!isRecord(data) || data.schemaVersion !== 1 || data.roomId !== roomId || !isRevision(data.revision) || !isRevision(data.cursor) || typeof data.replayed !== "boolean") return null;
  const receipt = RoomActionReceiptSchema.safeParse(data.receipt);
  if (!receipt.success) return null;
  return { schemaVersion: 1, roomId, revision: data.revision, cursor: data.cursor, replayed: data.replayed, receipt: receipt.data };
}
async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length && Number(length) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new RoomClientError("response_too_large", response.status);
  }
  if (!response.body) throw new RoomClientError("invalid_response", response.status);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let bytes = 0, text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new RoomClientError("timeout");
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) { cancel(); throw new RoomClientError("response_too_large", response.status); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    try { return JSON.parse(text); }
    catch { throw new RoomClientError("invalid_response", response.status); }
  } catch (error) {
    if (error instanceof RoomClientError) throw error;
    throw new RoomClientError(signal.aborted ? "timeout" : "network_error", response.status);
  } finally { signal.removeEventListener("abort", cancel); reader.releaseLock(); }
}
