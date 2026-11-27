import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { RoomContextEntrySchema, RoomMaterialRequestSchema, roomControlBlocksWork, type RoomState, type RoomUserCommand } from "@agentmesh/core";
import { RoomStore, type RoomEventDraft } from "./store.js";
import { RoomCommandError, closedRoomGoal, enabledRoomMember } from "./tasks.js";
import { readLocalRoomMaterial } from "./material-local.js";
import { roomProcessOwner, roomProcessOwnerIsLive } from "./transactions.js";
import { refreshRoomSourceImpacts } from "./context-sources.js";

type MaterialRequest = RoomState["materialRequests"][number];
type Address = { address: string; family: number };
type Response = { statusCode: number; headers: Record<string, string | string[] | undefined>; body: AsyncIterable<Uint8Array>; close?: () => void };
/** Trusted injection boundary for deterministic tests, never accepted from HTTP. */
export interface RoomMaterialIO {
  resolveHost(hostname: string, signal: AbortSignal): Promise<Address[]>;
  get(url: URL, address: Address, signal: AbortSignal): Promise<Response>;
}
export interface RoomMaterialOptions { io?: RoomMaterialIO; maxBytes?: number; timeoutMs?: number }
const MAX_BYTES = 10 * 1024 * 1024, TIMEOUT_MS = 30_000, MAX_REDIRECTS = 3;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const operationKey = (id: string, revision: number, phase: string) => `material:${hash([id, revision, phase])}`;
class MaterialDeferred extends Error {}
class MissingMaterialGrant extends RoomCommandError {
  constructor(readonly locator: string) { super("缺少该精确资料对象的有效授权，请补充 missingLocator 指向的资料"); }
}
const activeReaders = new Set<string>();
const privateV4 = new BlockList(), publicV6 = new BlockList(), specialV6 = new BlockList();
for (const [network, prefix] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3]] as const) privateV4.addSubnet(network, prefix, "ipv4");
publicV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]] as const) specialV6.addSubnet(network, prefix, "ipv6");
export function isPublicRoomAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !privateV4.check(address, "ipv4") : family === 6 && publicV6.check(address, "ipv6") && !specialV6.check(address, "ipv6");
}
export function normalizeRoomMaterialLocator(workspace: string, locator: string): string {
  try { return normalizeLocator(workspace, locator); }
  catch (error) { if (error instanceof RoomCommandError) throw error; throw new RoomCommandError("资料路径或链接无效"); }
}
function normalizeLocator(workspace: string, locator: string): string {
  if (!locator.trim() || /[\u0000-\u001f\u007f]/.test(locator)) throw new RoomCommandError("资料路径或链接无效");
  if (/^https?:/i.test(locator)) {
    const url = new URL(locator);
    if (url.username || url.password) throw new RoomCommandError("资料链接不允许用户信息或凭据");
    url.hash = "";
    return url.href;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(locator) && !locator.startsWith("file:")) throw new RoomCommandError("不支持的资料协议");
  let absolute: string;
  if (locator.startsWith("file:")) {
    const url = new URL(locator);
    if (url.host || url.search || url.hash) throw new RoomCommandError("本地资料不能包含主机、查询或片段");
    absolute = fileURLToPath(url);
  } else absolute = path.resolve(workspace, locator);
  const relative = path.relative(workspace, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new RoomCommandError("资料路径超出 workspace 范围");
  if (relative.split(path.sep).some(segment => [".agentmesh", ".git"].includes(segment.toLowerCase()))) throw new RoomCommandError("内部记录目录不能作为资料路径");
  return pathToFileURL(absolute).href;
}
function validGrant(state: RoomState, request: Pick<MaterialRequest, "goalId" | "memberId">, locator: string) {
  return state.grants.find((g) => g.goalId === request.goalId && g.capability === "material.read" && g.object === locator && (g.memberId === null || g.memberId === request.memberId) && g.state === "active" && g.used < g.maxUses && (g.expiresAt === null || Date.parse(g.expiresAt) > Date.now()));
}
function consumeGrant(state: RoomState, request: MaterialRequest, locator: string): string {
  const grant = validGrant(state, request, locator);
  if (!grant) throw new MissingMaterialGrant(locator);
  grant.used++; grant.revision++; if (grant.used === grant.maxUses) grant.state = "exhausted";
  return grant.id;
}
export function queueRoomMaterialRequest(state: RoomState, command: Extract<RoomUserCommand, { type: "material.request" }>, memberId: string, goalId: string): MaterialRequest {
  enabledRoomMember(state, memberId);
  const goal = state.goals.find((g) => g.id === goalId)!;
  const locator = normalizeRoomMaterialLocator(state.room.workspacePath, command.locator);
  const prior = state.materialRequests.find((r) => (r.clientRequestId ?? r.id) === command.requestId && r.goalId === goalId && r.memberId === memberId);
  if (prior) {
    if (prior.goalId !== goalId || prior.memberId !== memberId || prior.locator !== locator || prior.taskId !== (command.taskId ?? null) || prior.purpose !== command.purpose) throw new RoomCommandError("资料请求标识已用于不同内容");
    return prior;
  }
  const request = RoomMaterialRequestSchema.parse({ id: randomUUID(), clientRequestId: command.requestId, revision: 0, goalId, goalGeneration: goal.generation, memberId, taskId: command.taskId ?? null, locator, purpose: command.purpose, grantId: null, state: "pending", resultVersionId: null, error: null, shareWithGoal: false });
  if (!validGrant(state, request, locator)) { request.state = "failed"; request.missingLocator = locator; request.error = "资料尚未提供或未获精确授权，请补充资料"; }
  state.materialRequests.push(request); return request;
}
function requestEnded(state: RoomState, request: MaterialRequest): boolean {
  return !state.members.some(m => m.id === request.memberId && m.enabled) || state.goals.some(g => g.id === request.goalId && (closedRoomGoal(g.state) || g.generation !== request.goalGeneration)) || !!(request.taskId && state.tasks.some(t => t.id === request.taskId && ["done", "cancelled"].includes(t.state)));
}
export function settleRoomMaterialRequests(state: RoomState): void {
  for (const request of state.materialRequests) if (["pending", "failed"].includes(request.state) && requestEnded(state, request)) { request.state = "cancelled"; request.revision++; }
}
export function restoreRoomMaterialRequests(state: RoomState, goalId: string, locator: string, memberId: string | null): MaterialRequest[] {
  const requests = state.materialRequests.filter(r => r.goalId === goalId && (memberId === null || r.memberId === memberId) && r.state === "failed" && !requestEnded(state, r) && (r.locator === locator || r.missingLocator === locator));
  for (const request of requests) { request.state = "pending"; request.error = null; request.revision++; }
  return requests;
}
const defaultIO: RoomMaterialIO = {
  resolveHost: (hostname) => lookup(hostname, { all: true, verbatim: true }),
  get: (url, address, signal) => new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET", agent: false, signal, family: address.family,
      headers: { Accept: "text/plain, text/markdown, text/html, application/json", "Accept-Encoding": "identity" },
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [address]); else callback(null, address.address, address.family);
      },
    }, (response) => resolve({ statusCode: response.statusCode ?? 0, headers: response.headers, body: response, close: () => response.destroy() }));
    request.on("error", reject); request.end();
  }),
};
async function acquireMaterial(workspace: string, initial: string, options: Required<RoomMaterialOptions>, authorize: (locator: string, hop: number, phase: "reserve" | "connect") => Promise<void>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const timeout = new Promise<never>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(new RoomCommandError("资料读取超时")), { once: true }));
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, options.timeoutMs);
  try {
    return await Promise.race([timeout, (async () => {
      let locator = initial;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        controller.signal.throwIfAborted(); await authorize(locator, hop, "reserve"); controller.signal.throwIfAborted();
        if (locator.startsWith("file:")) return { locator, bytes: await readLocalRoomMaterial(workspace, locator, controller.signal, options.maxBytes) };
        const url = new URL(locator), hostname = url.hostname.replace(/^\[|\]$/g, "");
        const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await options.io.resolveHost(hostname, controller.signal);
        if (!addresses.length || addresses.some((address) => !isPublicRoomAddress(address.address) || isIP(address.address) !== address.family)) throw new RoomCommandError("资料地址不是允许的公网地址");
        await authorize(locator, hop, "connect");
        controller.signal.throwIfAborted();
        const response = await options.io.get(url, addresses[0], controller.signal);
        try {
          if ([301,302,303,307,308].includes(response.statusCode)) {
            const location = response.headers.location;
            if (typeof location !== "string" || hop === MAX_REDIRECTS) throw new RoomCommandError("资料重定向无效或超过上限");
            const next = new URL(location, url);
            if (!["http:", "https:"].includes(next.protocol) || (url.protocol === "https:" && next.protocol !== "https:")) throw new RoomCommandError("资料重定向协议不允许");
            locator = normalizeRoomMaterialLocator(workspace, next.href); continue;
          }
          if (response.statusCode < 200 || response.statusCode >= 300) throw new RoomCommandError(`资料读取失败：HTTP ${response.statusCode}`);
          const type = response.headers["content-type"] ?? "text/plain", encoding = response.headers["content-encoding"];
          if (typeof type !== "string" || !/^(text\/(plain|markdown|html|csv)|application\/(json|xml|xhtml\+xml))(\s*;|$)/i.test(type) || (/charset=/i.test(type) && !/charset\s*=\s*"?utf-8\b/i.test(type)) || (encoding && encoding !== "identity")) throw new RoomCommandError("资料格式或编码不支持，请转换为 UTF-8 文本");
          const length = response.headers["content-length"];
          if (typeof length === "string" && Number(length) > options.maxBytes) throw new RoomCommandError("资料超过大小上限");
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of response.body) { controller.signal.throwIfAborted(); size += chunk.byteLength; if (size > options.maxBytes) throw new RoomCommandError("资料超过大小上限"); chunks.push(Buffer.from(chunk)); }
          return { locator, bytes: Buffer.concat(chunks) };
        } finally { response.close?.(); }
      }
      throw new RoomCommandError("资料重定向超过上限");
    })()]);
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); controller.abort(); }
}
/** Shares only the bounded public-HTTP reader; grants come from the calling conversation. */
export async function readPublicText(url: string, allowed: ReadonlySet<string>, signal?: AbortSignal, io = defaultIO) {
  const authorize = async (locator: string) => {
    const target = new URL(locator);
    if (target.protocol !== 'https:' || target.username || target.password || !allowed.has(target.href)) throw Error('PUBLIC_URL_APPROVAL_REQUIRED');
  };
  const result = await acquireMaterial('', url, { io, maxBytes: 256 * 1024, timeoutMs: 15000 }, authorize, signal);
  return result.bytes.toString('utf8');
}
const provisionScope = { idempotencyKey: z.string().min(1).max(160), goalId: z.string().min(1), goalGeneration: z.number().int().positive(), memberId: z.string().min(1), maxUses: z.number().int().min(1).max(100) };
export const RoomMaterialProvisionSchema = z.union([
  z.strictObject({ ...provisionScope, locators: z.array(z.string().min(1)).min(1).max(100) }),
  z.strictObject({ ...provisionScope, retryRequestId: z.string().min(1), expectedRevision: z.number().int().nonnegative() }),
]);

export class RoomMaterialService {
  private readonly options: Required<RoomMaterialOptions>;
  constructor(readonly store: RoomStore, options: RoomMaterialOptions = {}) {
    const limits = z.strictObject({ maxBytes: z.number().int().positive().max(MAX_BYTES), timeoutMs: z.number().int().positive().max(TIMEOUT_MS) }).parse({ maxBytes: options.maxBytes ?? MAX_BYTES, timeoutMs: options.timeoutMs ?? TIMEOUT_MS });
    this.options = { ...limits, io: options.io ?? defaultIO };
  }
  /** Trusted user entry point: this records explicit batch provision. It is not
   * an action that a model can invoke or a generic origin-wide permission. */
  async provide(roomId: string, input: z.infer<typeof RoomMaterialProvisionSchema>) {
    const request = RoomMaterialProvisionSchema.parse(input);
    return this.store.transact(roomId, { idempotencyKey: request.idempotencyKey, commandHash: hash({ type: "material.provide", request }) }, (state) => {
      const goal = state.goals.find((g) => g.id === request.goalId && g.generation === request.goalGeneration);
      if (!goal || closedRoomGoal(goal.state) || state.room.state !== "open") throw new RoomCommandError("目标已关闭或代际已变化");
      enabledRoomMember(state, request.memberId);
      const prior = "retryRequestId" in request ? state.materialRequests.find(r => r.id === request.retryRequestId && r.goalId === goal.id && r.goalGeneration === goal.generation && r.memberId === request.memberId && r.revision === request.expectedRevision && r.state === "failed") : null;
      if ("retryRequestId" in request && !prior) throw new RoomCommandError("资料读取请求已变化，请重新查看后重试");
      const raw = "locators" in request ? request.locators : [prior!.missingLocator ?? prior!.locator];
      const locators = [...new Set(raw.map(locator => normalizeRoomMaterialLocator(this.store.workspace, locator)))];
      const events: RoomEventDraft[] = [];
      for (const locator of locators) {
        const grantId = randomUUID(); state.grants.push({ id: grantId, revision: 0, goalId: goal.id, capability: "material.read", object: locator, memberId: null, maxUses: request.maxUses, used: 0, expiresAt: null, state: "active" });
        const retry = restoreRoomMaterialRequests(state, goal.id, locator, null);
        if (retry.length) for (const item of retry) item.shareWithGoal = true;
        else state.materialRequests.push(RoomMaterialRequestSchema.parse({ id: randomUUID(), revision: 0, goalId: goal.id, goalGeneration: goal.generation, memberId: request.memberId, taskId: null, locator, purpose: "用户提供资料", grantId: null, state: "pending", resultVersionId: null, error: null, shareWithGoal: true }));
        events.push({ id: randomUUID(), type: "material.changed", actorId: "user", entityId: grantId, goalId: goal.id, message: "用户已提供精确资料来源" });
      }
      return { events, receipt: { status: "accepted", entityId: goal.id, entityRevision: goal.revision, reason: "" } };
    });
  }
  private allowed(state: RoomState, request: MaterialRequest): boolean {
    const goal = state.goals.find((g) => g.id === request.goalId);
    return state.room.state === "open" && goal?.state === "active" && goal.generation === request.goalGeneration && state.members.some((m) => m.id === request.memberId && m.enabled)
      && (!request.taskId || state.tasks.some((t) => t.id === request.taskId && !t.suspended && !["done", "cancelled"].includes(t.state)))
      && !state.controlRequests.some((r) => roomControlBlocksWork(state, r, request));
  }
  private readerKey(roomId: string, requestId: string): string { return `${this.store.workspace}\0${roomId}\0${requestId}`; }
  /** No timed lease stealing. Only exited owners, or finished in-process IO, are recovered. */
  async recoverInterrupted(roomId: string): Promise<void> {
    await this.store.transact(roomId, { idempotencyKey: `material-recover:${randomUUID()}`, commandHash: hash("recover") }, state => {
      const events: RoomEventDraft[] = [];
      for (const request of state.materialRequests) {
        if (request.state !== "reading" || !request.reader || activeReaders.has(this.readerKey(roomId, request.id))) continue;
        if (request.reader.pid !== process.pid && roomProcessOwnerIsLive(request.reader)) continue;
        request.state = requestEnded(state, request) ? "cancelled" : "failed"; request.revision++; request.error = "资料读取中断，已保留原授权计数；请明确补料后重试";
        events.push({ id: randomUUID(), type: "material.changed", actorId: "user", entityId: request.id, goalId: request.goalId, message: request.error });
      }
      return { events, receipt: { status: "accepted", entityId: state.room.id, entityRevision: null, reason: "已核对资料读取进程" } };
    });
  }
  async process(roomId: string, requestId: string): Promise<void> {
    const key = this.readerKey(roomId, requestId);
    if (activeReaders.has(key)) return;
    activeReaders.add(key);
    try { await this.processRequest(roomId, requestId); } finally { activeReaders.delete(key); }
  }
  private async processRequest(roomId: string, requestId: string): Promise<void> {
    const initial = this.store.read(roomId).materialRequests.find((r) => r.id === requestId);
    if (!initial || initial.state !== "pending") return;
    let claimed: Awaited<ReturnType<RoomStore["transact"]>>;
    try { claimed = await this.store.transact(roomId, { idempotencyKey: operationKey(requestId, initial.revision, "claim"), commandHash: hash({ requestId, revision: initial.revision }) }, (state) => {
      const request = state.materialRequests.find((r) => r.id === requestId)!;
      if (request.state !== "pending" || request.revision !== initial.revision) throw new MaterialDeferred();
      if (!requestEnded(state, request) && !this.allowed(state, request)) throw new MaterialDeferred();
      try {
        if (requestEnded(state, request)) request.state = "cancelled";
        else { request.grantId = consumeGrant(state, request, request.missingLocator ?? request.locator); request.reader = roomProcessOwner(); request.state = "reading"; request.error = null; }
      }
      catch (error) { request.state = "failed"; if (error instanceof MissingMaterialGrant) request.missingLocator = error.locator; request.error = error instanceof RoomCommandError ? error.message : "资料授权不可用"; }
      request.revision++;
      return { events: [{ id: randomUUID(), type: "material.changed", actorId: request.memberId, entityId: request.id, goalId: request.goalId, message: request.error ?? "资料开始读取" }], receipt: { status: request.state === "reading" ? "accepted" : "rejected", entityId: request.id, entityRevision: request.revision, reason: request.error ?? "" } };
    }); } catch (error) { if (error instanceof MaterialDeferred) return; throw error; }
    if (claimed.replayed || claimed.receipt.status !== "accepted") return;
    const request = claimed.state.materialRequests.find((r) => r.id === requestId)!;
    let acquired: { locator: string; bytes: Buffer } | undefined, error: string | null = null, missingLocator: string | null = null;
    const reserved = new Map<number, string>([[0, request.grantId!]]);
    try {
      acquired = await acquireMaterial(this.store.workspace, request.missingLocator ?? request.locator, this.options, async (locator, hop, phase) => {
        const latest = this.store.read(roomId), current = latest.materialRequests.find((r) => r.id === requestId)!;
        if (current.state !== "reading" || current.revision !== request.revision || !this.allowed(latest, current)) throw new RoomCommandError("资料读取已被暂停或取消");
        if (hop === 0 || phase === "connect") {
          const grant = latest.grants.find((g) => g.id === reserved.get(hop));
          if (!grant || grant.object !== locator || grant.state === "revoked" || (grant.expiresAt && Date.parse(grant.expiresAt) <= Date.now())) throw new RoomCommandError("资料授权已撤销或过期");
          return;
        }
        const result = await this.store.transact(roomId, { idempotencyKey: operationKey(requestId, request.revision, `hop:${hop}`), commandHash: hash({ locator }) }, (state) => {
          const current = state.materialRequests.find((r) => r.id === requestId)!;
          if (current.state !== "reading" || current.revision !== request.revision || !this.allowed(state, current)) throw new RoomCommandError("资料读取已被暂停或取消");
          const grantId = consumeGrant(state, current, locator);
          return { events: [{ id: randomUUID(), type: "grant.changed", actorId: current.memberId, entityId: grantId, goalId: current.goalId, message: "重定向已使用精确对象授权" }], receipt: { status: "accepted", entityId: grantId, entityRevision: null, reason: "" } };
        });
        reserved.set(hop, result.receipt.entityId!);
      });
      if (!new TextDecoder("utf-8", { fatal: true }).decode(acquired.bytes).length) throw new RoomCommandError("资料正文为空，请提供有效内容");
      if (acquired.bytes.includes(0)) throw new RoomCommandError("资料不是支持的文本格式");
    } catch (failure) { acquired = undefined; if (failure instanceof MissingMaterialGrant) missingLocator = failure.locator; error = failure instanceof RoomCommandError ? failure.message : "资料读取失败或编码不支持"; }
    const readAt = new Date().toISOString(), bodyRef = acquired ? this.store.putBlob(roomId, acquired.bytes) : null;
    await this.store.transact(roomId, { idempotencyKey: operationKey(requestId, request.revision, "result"), commandHash: hash({ bodyRef, error, locator: acquired?.locator }) }, (state) => {
      const current = state.materialRequests.find((r) => r.id === requestId)!, goal = state.goals.find((g) => g.id === current.goalId)!;
      const task = current.taskId ? state.tasks.find((t) => t.id === current.taskId) : null;
      const live = current.state === "reading" && current.revision === request.revision && !closedRoomGoal(goal.state) && goal.generation === current.goalGeneration && state.members.some((m) => m.id === current.memberId && m.enabled) && (!task || !["done", "cancelled"].includes(task.state));
      if (!live && current.state === "reading" && current.revision === request.revision) { current.state = "cancelled"; current.revision++; }
      const events: RoomEventDraft[] = [];
      if (acquired && bodyRef) {
        const versionId = randomUUID(); state.materialVersions.push({ id: versionId, requestId, goalId: current.goalId, locator: acquired.locator, readAt, contentHash: bodyRef, bodyRef, bytes: acquired.bytes.length });
        if (live) {
          current.state = "completed"; current.resultVersionId = versionId; current.error = null; current.missingLocator = null; current.revision++;
          if (current.shareWithGoal) state.contextEntries.push(RoomContextEntrySchema.parse({ id: randomUUID(), versionId: randomUUID(), revision: 0, goalId: current.goalId, kind: "material", body: "用户提供的资料", materialVersionId: versionId, sourceRefs: [{ kind: "material", materialId: current.id, versionId, contentHash: bodyRef }], state: "accepted", verification: "unverified", hardConstraint: false, authorId: "user", supersedes: null }));
          refreshRoomSourceImpacts(state);
          events.push({ id: randomUUID(), type: "material.completed", actorId: current.memberId, entityId: current.id, goalId: current.goalId, message: "资料已读取并保存来源" });
        } else events.push({ id: randomUUID(), type: "material.changed", actorId: current.memberId, entityId: current.id, goalId: current.goalId, message: "晚到资料仅保存执行证据" });
      } else if (live) {
        current.state = "failed"; current.error = error; current.missingLocator = missingLocator; current.revision++;
        events.push({ id: randomUUID(), type: "material.changed", actorId: current.memberId, entityId: current.id, goalId: current.goalId, message: error ?? "资料读取失败" });
      }
      return { events, receipt: { status: "accepted", entityId: current.id, entityRevision: current.revision, reason: error ?? "" } };
    });
  }
}
