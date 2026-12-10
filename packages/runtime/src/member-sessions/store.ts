import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RoomActionReceiptSchema, RoomEventSchema, RoomMessageSchema, RoomStateSchema, type RoomState } from "@agentmesh/core";
import { publishStorageFile, readStorageFile, replaceStorageFile, storageDirectory, syncStorageDirectory, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";
import { enqueueRoomWakeups } from "./wakeups.js";
import { accountRoomBudgets, settleRoomBudgets } from "./budget.js";

const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const RoomId = z.string().max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const PointerSchema = z.strictObject({ schemaVersion: z.literal(1), roomId: RoomId, revision: z.number().int().positive(), sequence: z.number().int().nonnegative(), transactionId: z.string().regex(/^\d+-[a-f0-9-]{36}$/), checksum: Hash, manifestHash: Hash, eventsHash: Hash });
type Pointer = z.infer<typeof PointerSchema>;
const collections = ["members", "goals", "tasks", "turns", "messages", "contextEntries", "contextSnapshots", "artifactVersions", "reviews", "decisions", "recordedDecisions", "grants", "materialRequests", "materialVersions", "receipts", "controlRequests", "actionRequests", "executions"] as const;
export type RoomCollection = typeof collections[number] | "outbox";
type Receipt = z.infer<typeof RoomActionReceiptSchema>;
type Event = z.infer<typeof RoomEventSchema>;
export type RoomEventDraft = Omit<Event, "sequence" | "revision" | "at">;
const DedupSchema = z.strictObject({ key: z.string().min(1).max(160), attemptId: z.string().min(1).max(160).nullable(), commandHash: Hash, receiptId: z.string().min(1) });
type Dedup = z.infer<typeof DedupSchema>;
const IndexSchema = z.strictObject({
  schemaVersion: z.literal(1), room: RoomStateSchema.shape.room,
  messageOrder: z.literal("sequence").optional(),
  collections: z.strictObject(Object.fromEntries(collections.map((key) => [key, ["controlRequests", "actionRequests", "executions"].includes(key) ? z.array(Hash).default([]) : z.array(Hash)]))),
  commands: z.array(DedupSchema), eventIds: z.array(z.string().min(1)),
});
const OutboxSchema = z.strictObject({ schemaVersion: z.literal(1), items: z.array(Hash) });
const EventsSchema = z.strictObject({ schemaVersion: z.literal(1), events: z.array(RoomEventSchema) });
const ManifestSchema = z.strictObject({ schemaVersion: z.literal(1), roomId: RoomId, revision: z.number().int().positive(), sequence: z.number().int().nonnegative(), previous: PointerSchema.nullable(), ancestors: z.array(PointerSchema).max(53) });
export interface RoomIndex {
  schemaVersion: 1;
  messageOrder?: "sequence";
  room: RoomState["room"];
  collections: Record<RoomCollection, string[]>;
  commands: Dedup[];
  eventIds: string[];
}
export interface RoomTransactionRequest {
  /** Trusted ephemeral authorization, evaluated under the lock before replay. */
  authorize?: (state: RoomState) => void;
  idempotencyKey: string;
  /** Hash includes actor, scope and full command; callers must not hash just its ID. */
  commandHash: string;
  expected?: { collection: "tasks" | "goals" | "members"; id: string; revision: number };
  attemptId?: string;
}
export interface RoomMutation {
  events: RoomEventDraft[];
  receipt: Pick<Receipt, "status" | "entityId" | "entityRevision" | "reason" | "failureCode">;
}
export type RoomStoreFault = "after_blob" | "after_state" | "after_events" | "after_outbox" | "after_manifest" | "after_transaction_publish" | "after_current_write" | "after_current_publish";
export interface RoomStoreOptions { lockTimeoutMs?: number; fault?: (point: RoomStoreFault) => void; now?: () => number }
export class RoomRevisionConflict extends Error {
  readonly code = "REVISION_CONFLICT";
  constructor(readonly currentRevision: number | null) { super("room entity revision conflict"); }
}
function hash(content: string | Buffer): string { return createHash("sha256").update(content).digest("hex"); }
function json(value: unknown): string { return `${JSON.stringify(value)}\n`; }
function parseFile<T>(file: string, schema: z.ZodType<T>): T {
  const value = JSON.parse(readStorageFile(file).toString("utf8"));
  if (value?.schemaVersion !== 1) throw new Error("unsupported room storage schema version");
  return schema.parse(value);
}
function checksum(parts: Buffer[]): string { return hash(Buffer.concat(parts.flatMap((part) => [part, Buffer.from([0])]))); }

/** Immutable transaction batches, one atomic CURRENT pointer, room-local blobs.
 * readIndex/readCollection allow overviews to avoid loading historical bodies.
 * Mutations run under the local single-writer lock; no provider is invoked here.
 */
export class RoomStore {
  readonly workspace: string;
  constructor(workspace: string, private readonly options: RoomStoreOptions = {}) { this.workspace = realpathSync(workspace); }
  now():number {return this.options.now?.()??Date.now();}
  private directory(roomId: string, create = false): string {
    RoomId.parse(roomId);
    return storageDirectory(this.workspace, [".agentmesh", "rooms", roomId], create);
  }
  private pointer(roomId: string): Pointer | null {
    const directory = this.directory(roomId);
    const file = path.join(directory, "CURRENT.json");
    if (!existsSync(file)) return null;
    const pointer = parseFile(file, PointerSchema);
    if (pointer.roomId !== roomId || !pointer.transactionId.startsWith(`${pointer.revision}-`)) throw new Error("room pointer scope mismatch");
    return pointer;
  }
  private batch(roomId: string, pointer: Pointer) {
    PointerSchema.parse(pointer);
    if (pointer.roomId !== roomId) throw new Error("cross-room transaction reference");
    const directory = storageDirectory(this.directory(roomId), ["transactions", pointer.transactionId]);
    const names = ["state.json", "events.json", "outbox.json", "manifest.json"];
    const files = names.map((name) => readStorageFile(path.join(directory, name)));
    if (checksum(files) !== pointer.checksum) throw new Error("room transaction integrity mismatch");
    const [state, events, outbox, manifest] = files.map((content) => JSON.parse(content.toString("utf8")));
    for (const value of [state, events, outbox, manifest]) if (value?.schemaVersion !== 1) throw new Error("unsupported room transaction schema version");
    const index = IndexSchema.parse(state), parsedEvents = EventsSchema.parse(events), parsedOutbox = OutboxSchema.parse(outbox), meta = ManifestSchema.parse(manifest);
    this.validateManifest(roomId, pointer, meta);
    if (hash(files[1]) !== pointer.eventsHash || hash(files[3]) !== pointer.manifestHash) throw new Error("room history index integrity mismatch");
    if (index.room.id !== roomId || meta.roomId !== roomId || index.room.revision !== pointer.revision || meta.revision !== pointer.revision
      || index.room.sequence !== pointer.sequence || meta.sequence !== pointer.sequence
      || (meta.previous && (meta.previous.roomId !== roomId || meta.previous.revision !== pointer.revision - 1 || meta.previous.sequence > pointer.sequence))
      || (!meta.previous && pointer.revision !== 1)) throw new Error("room transaction scope or revision mismatch");
    const previousSequence = meta.previous?.sequence ?? 0;
    if (parsedEvents.events.length !== pointer.sequence - previousSequence
      || parsedEvents.events.some((event, i) => event.revision !== pointer.revision || event.sequence !== previousSequence + i + 1)) throw new Error("room event sequence mismatch");
    return { index: { ...index, collections: { ...index.collections, outbox: parsedOutbox.items } } as RoomIndex, events: parsedEvents.events, previous: meta.previous };
  }
  private validateManifest(roomId: string, pointer: Pointer, meta: z.infer<typeof ManifestSchema>): void {
    if (pointer.roomId !== roomId || meta.roomId !== roomId || meta.revision !== pointer.revision || meta.sequence !== pointer.sequence
      || JSON.stringify(meta.previous) !== JSON.stringify(meta.ancestors[0] ?? null)
      || meta.ancestors.length !== Math.ceil(Math.log2(pointer.revision))
      || meta.ancestors.some((ancestor, level) => ancestor.roomId !== roomId || ancestor.revision !== pointer.revision - 2 ** level || ancestor.sequence > pointer.sequence)) throw new Error("invalid room history index");
  }
  private manifest(roomId: string, pointer: Pointer): z.infer<typeof ManifestSchema> {
    PointerSchema.parse(pointer);
    if (pointer.roomId !== roomId) throw new Error("cross-room history reference");
    const directory = storageDirectory(this.directory(roomId), ["transactions", pointer.transactionId]);
    const content = readStorageFile(path.join(directory, "manifest.json"));
    if (hash(content) !== pointer.manifestHash) throw new Error("room history index integrity mismatch");
    const value = JSON.parse(content.toString("utf8"));
    if (value?.schemaVersion !== 1) throw new Error("unsupported room history schema version");
    const manifest = ManifestSchema.parse(value);
    this.validateManifest(roomId, pointer, manifest);
    return manifest;
  }
  readIndex(roomId: string): RoomIndex {
    const pointer = this.pointer(roomId);
    if (!pointer) throw new Error("room has no committed state");
    return this.batch(roomId, pointer).index;
  }
  readCollection<K extends RoomCollection>(roomId: string, index: RoomIndex, collection: K): RoomState[K] {
    if (index.room.id !== roomId) throw new Error("cross-room index reference");
    if (![...collections, "outbox"].includes(collection)) throw new Error("unknown room collection");
    const items = index.collections[collection].map((ref) => JSON.parse(this.readBlob(roomId, ref).toString("utf8")));
    return RoomStateSchema.shape[collection].parse(items) as RoomState[K];
  }
  readMessageRange(roomId: string, index: RoomIndex, after: number, through: number): RoomState["messages"] {
    if (index.room.id !== roomId) throw new Error("cross-room index reference");
    if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < 0 || through < after || through > index.room.sequence) throw new Error("invalid room message range");
    // Old v1 indexes remain readable; their next commit writes the ordering marker.
    if (index.messageOrder !== "sequence") return this.readCollection(roomId, index, "messages").filter(m => m.sequence > after && m.sequence <= through);
    const refs = index.collections.messages;
    const read = (i: number) => RoomMessageSchema.parse(JSON.parse(this.readBlob(roomId, refs[i]).toString("utf8")));
    let low = 0, high = refs.length;
    while (low < high) { const middle = Math.floor((low + high) / 2); if (read(middle).sequence <= after) low = middle + 1; else high = middle; }
    const messages: RoomState["messages"] = [];
    for (let i = low; i < refs.length; i++) { const message = read(i); if (message.sequence > through) break; messages.push(message); }
    return messages;
  }
  read(roomId: string): RoomState {
    const index = this.readIndex(roomId);
    const state: Record<string, unknown> = { schemaVersion: 1, room: index.room };
    for (const key of [...collections, "outbox"] as const) state[key] = this.readCollection(roomId, index, key);
    return RoomStateSchema.parse(state);
  }
  readBlob(roomId: string, ref: string): Buffer {
    Hash.parse(ref);
    const directory = storageDirectory(this.directory(roomId), ["blobs"]);
    const content = readStorageFile(path.join(directory, ref));
    if (hash(content) !== ref) throw new Error("room blob hash integrity mismatch");
    return content;
  }
  putBlob(roomId: string, content: string | Buffer): string {
    this.directory(roomId, true);
    const current = this.pointer(roomId);
    if (current) this.batch(roomId, current); // Check the committed format, not just CURRENT.
    return this.persistBlob(roomId, content);
  }
  private persistBlob(roomId: string, content: string | Buffer): string {
    const directory = this.directory(roomId);
    const blobs = storageDirectory(directory, ["blobs"], true);
    const ref = hash(content), file = path.join(blobs, ref);
    if ((existsSync(file) || !publishStorageFile(file, content)) && !readStorageFile(file).equals(Buffer.from(content))) throw new Error("room blob hash integrity mismatch");
    this.options.fault?.("after_blob");
    return ref;
  }
  readEvents(roomId: string, after = 0, limit = 100): { events: Event[]; cursor: number; hasMore: boolean } {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error("invalid room event cursor or limit");
    const head = this.pointer(roomId);
    if (!head) throw new Error("room has no committed state");
    if (after > head.sequence) throw new Error("room event cursor exceeds committed sequence");
    const events: Event[] = [];
    let cursor = after;
    while (cursor < head.sequence && events.length < limit) {
      let pointer = head, meta = this.manifest(roomId, pointer);
      // Immutable power-of-two ancestor links locate the first batch after a
      // sequence in O(log revisions), without reading historical state/bodies.
      while (true) {
        const ancestor = [...meta.ancestors].reverse().find((item) => item.sequence > cursor);
        if (!ancestor) break;
        pointer = ancestor; meta = this.manifest(roomId, pointer);
      }
      const directory = storageDirectory(this.directory(roomId), ["transactions", pointer.transactionId]);
      const content = readStorageFile(path.join(directory, "events.json"));
      if (hash(content) !== pointer.eventsHash) throw new Error("room events integrity mismatch");
      const batch = EventsSchema.parse(JSON.parse(content.toString("utf8"))).events;
      const previousSequence = meta.previous?.sequence ?? 0;
      if (batch.length !== pointer.sequence - previousSequence || batch.some((event, i) => event.revision !== pointer.revision || event.sequence !== previousSequence + i + 1)) throw new Error("room event sequence mismatch");
      events.push(...batch.filter((event) => event.sequence > cursor).slice(0, limit - events.length));
      cursor = events.at(-1)!.sequence;
    }
    return { events, cursor, hasMore: cursor < head.sequence };
  }
  async create(input: RoomState): Promise<RoomState> {
    const state = RoomStateSchema.parse(input), roomId = state.room.id;
    if (state.room.revision !== 0 || state.room.sequence !== 0 || state.receipts.length || state.outbox.length) throw new Error("new room must have empty commit history");
    const directory = this.directory(roomId, true);
    this.pointer(roomId);
    return withStorageTransaction(directory, () => {
      if (this.pointer(roomId)) throw new Error("room already exists");
      state.room.revision = 1; state.room.sequence = 1;
      const events: Event[] = [{ id: randomUUID(), type: "room.created", at: new Date().toISOString(), sequence: 1, revision: 1, goalId: null, actorId: "user", entityId: roomId, message: "协作群已创建" }];
      this.commit(state, events, [], events.map((event) => event.id), null);
      return state;
    }, this.options.lockTimeoutMs);
  }
  async transact(roomId: string, request: RoomTransactionRequest, mutate: (state: RoomState) => RoomMutation): Promise<{ replayed: boolean; receipt: Receipt; state: RoomState }> {
    const attemptId = request.attemptId ?? null;
    DedupSchema.omit({ receiptId: true }).parse({ key: request.idempotencyKey, attemptId, commandHash: request.commandHash });
    this.readIndex(roomId); // Reject unsupported/corrupt storage before creating claims.
    return withStorageTransaction(this.directory(roomId), () => {
      const previous = this.pointer(roomId)!;
      const index = this.batch(roomId, previous).index;
      const state = this.read(roomId);
      request.authorize?.(state);
      const prior = index.commands.find((command) => command.key === request.idempotencyKey && command.attemptId === attemptId);
      if (prior) {
        if (prior.commandHash !== request.commandHash) throw new Error("idempotency key already used by a different command");
        const receipt = state.receipts.find((item) => item.id === prior.receiptId);
        if (!receipt) throw new Error("room idempotency receipt missing");
        return { replayed: true, receipt, state };
      }
      const expected = request.expected;
      if (expected) {
        const entity = state[expected.collection]?.find((item) => item.id === expected.id);
        if (!entity || entity.revision !== expected.revision) throw new RoomRevisionConflict(entity?.revision ?? null);
      }
      const before = structuredClone(state), now=this.now();
      accountRoomBudgets(state,now);
      const mutation = mutate(state);
      if (!mutation || typeof (mutation as unknown as { then?: unknown }).then === "function") throw new Error("room mutation must be synchronous");
      if (state.room.id !== roomId || state.room.revision !== previous.revision || state.room.sequence !== previous.sequence) throw new Error("mutation cannot override room commit identity");
      accountRoomBudgets(state,now);
      settleRoomBudgets(before,state,mutation.events);
      enqueueRoomWakeups(before,state,mutation.events);
      if(mutation.receipt.status==="accepted"&&mutation.receipt.entityId) {
        const entity=[...state.tasks,...state.goals,...state.members,...state.decisions,...state.materialRequests,...state.actionRequests,...state.grants].find(item=>item.id===mutation.receipt.entityId);
        if(entity)mutation.receipt.entityRevision=entity.revision;
      }
      const revision = previous.revision + 1, at = new Date().toISOString();
      const events = mutation.events.map((event, i) => RoomEventSchema.parse({ ...event, at, sequence: previous.sequence + i + 1, revision }));
      const eventIds = [...index.eventIds, ...events.map((event) => event.id)];
      if (new Set(eventIds).size !== eventIds.length) throw new Error("duplicate room event identity");
      for (const event of events) {
        if (event.actorId !== "user" && !state.members.some((member) => member.id === event.actorId)) throw new Error("unknown room event actor");
        if (event.goalId && !state.goals.some((goal) => goal.id === event.goalId)) throw new Error("cross-room event goal");
      }
      state.room.revision = revision; state.room.sequence = previous.sequence + events.length;
      const receipt = RoomActionReceiptSchema.parse({ ...mutation.receipt, id: randomUUID(), actionId: request.idempotencyKey, attemptId: request.attemptId ?? null, revision });
      state.receipts.push(receipt);
      this.commit(state, events, [...index.commands, { key: request.idempotencyKey, attemptId, commandHash: request.commandHash, receiptId: receipt.id }], eventIds, previous);
      return { replayed: false, receipt, state };
    }, this.options.lockTimeoutMs);
  }
  private commit(input: RoomState, events: Event[], commands: Dedup[], eventIds: string[], previous: Pointer | null): void {
    const state = RoomStateSchema.parse(input), roomId = state.room.id, directory = this.directory(roomId);
    for (const item of [...state.contextSnapshots, ...state.artifactVersions, ...state.materialVersions]) this.readBlob(roomId, item.bodyRef);
    for (const version of state.artifactVersions) if (version.executionBinding) this.readBlob(roomId, version.executionBinding.checkResultRef);
    for (const turn of state.turns) for (const ref of [turn.invocationRef, turn.invocationStartedRef, turn.invocationResultRef, turn.protocolRef, turn.recoveryRef]) if (ref) this.readBlob(roomId, ref);
    for (const execution of state.executions) if (execution.resultRef) this.readBlob(roomId, execution.resultRef);
    if (state.outbox.some((item) => !eventIds.includes(item.eventId))) throw new Error("outbox references an uncommitted or foreign event");
    const refs = Object.fromEntries(collections.map((key) => [key, (key === "messages" ? [...state.messages].sort((a, b) => a.sequence - b.sequence) : state[key]).map((item) => this.persistBlob(roomId, json(item)))]));
    const outbox = state.outbox.map((item) => this.persistBlob(roomId, json(item)));
    const ancestors: Pointer[] = previous ? [previous] : [];
    for (let level = 1; level <= 52 && ancestors[level - 1]; level++) {
      const next = this.manifest(roomId, ancestors[level - 1]).ancestors[level - 1];
      if (!next) break;
      ancestors.push(next);
    }
    const transactions = storageDirectory(directory, ["transactions"], true);
    const id = `${state.room.revision}-${randomUUID()}`;
    const stage = storageDirectory(transactions, [`.stage-${id}`], true);
    const payloads = [
      json({ schemaVersion: 1, room: state.room, messageOrder: "sequence", collections: refs, commands, eventIds }),
      json({ schemaVersion: 1, events }), json({ schemaVersion: 1, items: outbox }),
      json({ schemaVersion: 1, roomId, revision: state.room.revision, sequence: state.room.sequence, previous, ancestors }),
    ];
    const files = ["state.json", "events.json", "outbox.json", "manifest.json"];
    const faults = ["after_state", "after_events", "after_outbox", "after_manifest"] as const;
    for (let i = 0; i < files.length; i++) { writeStorageFile(path.join(stage, files[i]), payloads[i]); this.options.fault?.(faults[i]); }
    syncStorageDirectory(stage);
    renameSync(stage, path.join(transactions, id)); syncStorageDirectory(transactions);
    this.options.fault?.("after_transaction_publish");
    const pointer: Pointer = { schemaVersion: 1, roomId, revision: state.room.revision, sequence: state.room.sequence, transactionId: id, checksum: checksum(payloads.map((value) => Buffer.from(value))), eventsHash: hash(payloads[1]), manifestHash: hash(payloads[3]) };
    const temporary = path.join(directory, `.CURRENT-${randomUUID()}`);
    writeStorageFile(temporary, json(pointer)); this.options.fault?.("after_current_write");
    // This internal revision check supplements the owner lock, rather than
    // imposing a room-wide optimistic precondition on user commands.
    if (JSON.stringify(this.pointer(roomId)) !== JSON.stringify(previous)) throw new Error("room commit pointer changed under owner lock");
    replaceStorageFile(temporary, path.join(directory, "CURRENT.json"));
    this.options.fault?.("after_current_publish");
  }
}
