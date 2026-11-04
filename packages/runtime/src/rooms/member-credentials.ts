import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
const Scope = z.strictObject({ roomId: z.string().min(1), workspace: z.string().min(1), memberId: z.string().min(1), turnId: z.string().min(1), attemptId: z.string().min(1), epoch: z.number().int().nonnegative(), goalId: z.string().min(1), goalGeneration: z.number().int().positive() });
export type RoomMemberScope = z.infer<typeof Scope>;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
/** Per-server, bounded, restart-revoked credentials. Persisted owner lease UUIDs
 * are never authentication tokens; callers recheck current turn state per use. */
export class RoomMemberCredentials {
  #entries = new Map<string, { scope: RoomMemberScope; expiresAt: number }>();
  #closed = false;
  constructor(private readonly now: () => number = Date.now) {}
  issue(input: RoomMemberScope, options: { ttlMs?: number } = {}) {
    if (this.#closed) throw new Error("member credential store closed");
    const ttlMs = options.ttlMs ?? 300000;
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3600000) throw new Error("invalid member credential duration");
    const scope = Scope.parse(input), now = this.now();
    for (const [key, entry] of this.#entries) if (entry.expiresAt <= now) this.#entries.delete(key);
    if (this.#entries.size >= 1024) throw new Error("member credential capacity exceeded");
    const token = randomBytes(32).toString("base64url");
    this.#entries.set(hash(token), { scope, expiresAt: now + ttlMs });
    return token;
  }
  resolve(token: string, roomId: string, workspace: string): RoomMemberScope | null {
    const scope = this.authenticate(token, roomId);
    return scope?.workspace === workspace ? scope : null;
  }
  authenticate(token: string, roomId: string): RoomMemberScope | null {
    if (this.#closed || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const entry = this.#entries.get(hash(token));
    if (!entry || entry.expiresAt <= this.now() || entry.scope.roomId !== roomId) return null;
    return { ...entry.scope };
  }
  revokeTurn(roomId: string, turnId: string) { for (const [key, entry] of this.#entries) if (entry.scope.roomId === roomId && entry.scope.turnId === turnId) this.#entries.delete(key); }
  close() { this.#entries.clear(); this.#closed = true; }
}
