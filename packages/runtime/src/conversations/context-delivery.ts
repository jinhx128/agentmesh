import { createHash, randomUUID } from "node:crypto";
import { unlinkSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Conversation } from "@agentmesh/core";
import type { ConversationTurn } from "./executor.js";
import type { conversationContext } from "./context.js";
import type { RoomMemberSessionClaim, RoomMemberSessionStore } from "../member-sessions/member-session.js";
import { readStorageFile, replaceStorageFile, withStorageTransaction, writeStorageFile } from "../fs/transactions.js";

const Receipt = z.strictObject({
  /** 1: released format. 2 and 3 were written only by unreleased intermediate builds that let a text-shaped task confirm
   *  records, so their ids are never trusted. 4: only a message the runtime marked as a read result confirms its records. */
  schemaVersion: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]), bindingHash: z.string().regex(/^[a-f0-9]{64}$/),
  messageIds: z.array(z.string().min(1)).max(10000), materialHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(10000),
  lastTurnId: z.string().min(1),
  stateKeys: z.array(z.string().max(256)).max(10000).optional(),
  /** Delivered turns in this native session, and the turn at which each fixed instruction block was sent. */
  turns: z.number().int().nonnegative().optional(),
  protocol: z.record(z.string().max(200), z.number().int().nonnegative()).optional(),
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Optimized image receipts identify the authorized original, independent of encoder output.
function materialHash(material: unknown) {
  if (material && typeof material === "object" && "imagePreview" in material && "hash" in material && material.hash) {
    const { id, name, size, access, hash: original } = material as import("./materials.js").ConversationMaterial;
    return hash(["image-preview-v1", id, name, size, access, original]);
  }
  if (material && typeof material === 'object' && 'status' in material && material.status === 'DOCUMENT_TEXT_PROVIDED' && 'truncated' in material && material.truncated === false) {
    const { id, name, size, access, hash: original } = material as import('./materials.js').ConversationMaterial;
    return hash(['document-body-v1', id, name, size, access, original]);
  }
  return hash(material);
}

/** Private delivery receipt, scoped to the actual owned native session. Preparing a
 * turn never acknowledges delivery. A legacy session without a receipt bootstraps
 * once; a replacement session cannot inherit an old session's receipt. */
export class ConversationContextDelivery {
  readonly knownMessageIds = new Set<string>();
  readonly knownStateKeys = new Set<string>();
  /** Fixed instruction blocks this native session already received, with the delivered turn they were sent at. */
  readonly protocol = new Map<string, number>();
  /** Turns already delivered to this native session. */
  turns = 0;
  private readonly materialHashes = new Set<string>();
  private readonly bindingHash: string;
  private readonly file: string;
  constructor(value: Conversation, turn: ConversationTurn, private readonly claim: RoomMemberSessionClaim, private readonly identityHash: string) {
    this.bindingHash = hash([claim.key, claim.epoch, claim.sessionId, identityHash]);
    this.file = path.join(claim.directory, "context-delivery.json");
    if (claim.mode !== "resume") return;
    let receipt: z.infer<typeof Receipt>;
    try { receipt = Receipt.parse(JSON.parse(readStorageFile(this.file).toString("utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (receipt.bindingHash !== this.bindingHash) return;
    // Versions 2 and 3 came from unreleased builds whose ids may name records that were never sent: distrust them, so
    // the session resends its known history once instead of hiding records it never received. Materials, states and
    // turn counters are unaffected. A released version 1 receipt keeps its ids, except records whose image could not
    // be delivered: those are selected again so the attachment is offered once.
    if (receipt.schemaVersion !== 2 && receipt.schemaVersion !== 3) for (const id of receipt.messageIds) {
      if (receipt.schemaVersion === 1 && value.transport?.messages.find(message => message.id === id)?.attachmentIds?.length) continue;
      this.knownMessageIds.add(id);
    }
    for (const digest of receipt.materialHashes) this.materialHashes.add(digest);
    for (const key of receipt.stateKeys ?? []) this.knownStateKeys.add(key);
    this.turns = receipt.turns ?? 0;
    for (const [key, at] of Object.entries(receipt.protocol ?? {})) this.protocol.set(key, at);
    // The provider has already generated its own last reply. Its public ID only
    // exists after executor.finish, so resolve it on the next turn.
    const previous = value.turns?.find(item => item.id === receipt.lastTurnId);
    if (previous?.participantId === turn.participantId && previous.epoch === turn.epoch && previous.channel === turn.channel
      && (turn.channel !== "execution" || previous.executionEpoch === turn.executionEpoch)) {
      for (const message of value.transport?.messages ?? []) for (const delivery of message.deliveries ?? []) {
        if (delivery.turnId === previous.id && delivery.participantId === turn.participantId && delivery.outputMessageId) this.knownMessageIds.add(delivery.outputMessageId);
      }
    }
  }
  isKnownMaterial(material: unknown): boolean { return this.materialHashes.has(materialHash(material)); }
  pendingMaterials<T>(materials: T[]): T[] { return materials.filter(material => !this.isKnownMaterial(material)); }
  /** sections: fixed instruction blocks this turn actually sent. */
  async acknowledge(sessions: RoomMemberSessionStore, settledClaim: RoomMemberSessionClaim, turnId: string, context: ReturnType<typeof conversationContext>, materials: unknown[], sections: readonly string[] = [], deliveredRecords: Iterable<string> = [], notDelivered: Iterable<string> = []): Promise<void> {
    if (settledClaim.key !== this.claim.key || settledClaim.epoch !== this.claim.epoch || settledClaim.token !== this.claim.token) throw new Error("CONTEXT_DELIVERY_OWNERSHIP_CHANGED");
    // A read result delivers its records inside one message; once that message is sent, those records are known too.
    // A record whose image was deferred is NOT: its attachment must be reachable when the next turn has room.
    const withheld = new Set(notDelivered), current = [...context.messages.map(m => m.id).filter(id => !withheld.has(id)), ...deliveredRecords];
    // Keep the newest ids when the old receipt already sits at the cap, so a successful call never fails the write.
    // This turn's ids move to the tail: they are the most recent, and a re-sent old record is refreshed to the tail.
    const messageIds = [...new Set([...[...this.knownMessageIds].filter(id => !current.includes(id)), ...current])];
    const receipt = Receipt.parse({ schemaVersion: 4, bindingHash: hash([settledClaim.key, settledClaim.epoch, settledClaim.sessionId, this.identityHash]), lastTurnId: turnId,
      messageIds: messageIds.slice(-10000),
      // Both sets are capped by the schema; keep the newest so a full migrated receipt never fails a successful call.
      stateKeys: [...new Set([...this.knownStateKeys, ...(context.requestStates ?? []).map(s => `${s.executionId}:${s.stateRevision}`)])].slice(-10000),
      materialHashes: [...new Set([...this.materialHashes, ...materials.map(materialHash)])].slice(-10000),
      turns: this.turns + 1,
      // Keep only blocks still in use: a renamed or retired block drops out after its refresh window.
      protocol: Object.fromEntries([...[...this.protocol].filter(([, at]) => this.turns - at < 64), ...sections.map(key => [key, this.turns] as const)]) });
    await withStorageTransaction(this.claim.directory, () => {
      sessions.assertOwned(settledClaim);
      const temporary = path.join(this.claim.directory, `.context-${randomUUID()}`);
      let owned = false;
      try {
        writeStorageFile(temporary, JSON.stringify(receipt), () => { owned = true; });
        replaceStorageFile(temporary, this.file); owned = false;
      } finally { if (owned) unlinkSync(temporary); }
    });
  }
}
