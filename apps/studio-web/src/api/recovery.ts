import type { StudioApiClient } from "./client.js";
export interface PermitRecoveryRecord {
  id: string; hash: string | null; phase: string; status: "active" | "releasable" | "unknown" | "invalid";
  owner: { pid: number; host: string; start: string | null } | null;
  process: { pid: number; host: string; start: string | null } | null;
  resources: Array<{ path: string; dev: number; ino: number; identityMatches: boolean }>;
  canRelease: boolean; canStop: boolean; reason: string;
}
export interface MemberRecoveryView {
  state: "missing" | "new" | "ready" | "pending" | "blocked"; hash: string | null; epoch: number | null;
  attemptId: string | null; canReplace: boolean; reason: string; publicMessageCount: number;
}
export type PermitReleaseInput = { id: string; expectedHash: string; requestId: string; evidence: string };
export type PermitStopInput = { id: string; expectedHash: string };
export interface PermitStopResult { stopped: true; id: string; groupGone: boolean; signals: Array<"SIGTERM" | "SIGKILL"> }
export const recoveryApi = (client: StudioApiClient) => ({
  permits: () => client.getJson<{ claims: PermitRecoveryRecord[] }>("/api/recovery/permits"),
  release: (input: PermitReleaseInput) => client.postJson<{ released: true; id: string; requestId: string }>("/api/recovery/permits/release", input),
  stop: (input: PermitStopInput) => client.postJson<PermitStopResult>("/api/recovery/permits/stop", input),
});

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type RecoveryPending = { requestId: string; expectedHash: string; evidence: string; id?: string; sharePublicHistory?: true };
const keyFor = (scope: string) => `agentmesh:recovery:${scope}:pending`;
export function readRecoveryPending(storage: RecoveryStorage, scope: string): RecoveryPending | null {
  const raw = storage.getItem(keyFor(scope));
  if (!raw) return null;
  const input = JSON.parse(raw) as RecoveryPending;
  if (!input || typeof input.requestId !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedHash) || typeof input.evidence !== "string" || (input.id === undefined && input.sharePublicHistory !== true)) throw new Error("恢复请求记录无效，请保留记录并核对");
  return input;
}
export function saveRecoveryPending<T extends RecoveryPending>(storage: RecoveryStorage, scope: string, input: T): T {
  const prior = readRecoveryPending(storage, scope);
  if (prior && JSON.stringify(prior) !== JSON.stringify(input)) throw new Error("上一恢复请求尚未确认，不能覆盖");
  storage.setItem(keyFor(scope), JSON.stringify(input)); return input;
}
export function clearRecoveryPending(storage: RecoveryStorage, scope: string, requestId: string): boolean {
  const prior = readRecoveryPending(storage, scope);
  if (prior?.requestId !== requestId) return false;
  storage.removeItem(keyFor(scope)); return true;
}
