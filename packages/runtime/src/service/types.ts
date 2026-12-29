import type { IncomingMessage, ServerResponse } from "node:http";
import type { processOwner } from "../fs/transactions.js";

export const RUNTIME_PROTOCOL_VERSION = 1;
// Bump whenever the persisted conversation/activity schema changes in a way earlier strict readers
// reject (e.g. v1 added titleAuto and coordinatorAutoParticipation). A live owner of another data
// version is never reused: clients stop with an explicit version mismatch instead of mixing writers.
export const RUNTIME_DATA_VERSION = 2;
export type RuntimeServiceScope = "service" | "control" | "read";
export interface RuntimeServiceIdentity {
  instanceId: string;
  epoch: number;
  protocolVersion: number;
  dataVersion: number;
}
export interface RuntimeServiceEndpoint extends RuntimeServiceIdentity {
  url: string;
  token: string;
  scope: RuntimeServiceScope;
}
export interface RuntimeServiceContext extends RuntimeServiceIdentity {
  scope: RuntimeServiceScope;
}
export interface RuntimeServiceStatus extends Partial<RuntimeServiceIdentity> {
  state: "absent" | "running" | "unavailable";
  url?: string;
  pid?: number;
  clients?: number;
  stopping?: boolean;
  reason?: string;
  build?: RuntimeBuild;
}
export interface RuntimeServiceLocation { directory?: string; timeoutMs?: number }
export interface RuntimeWorkImpact {
  workspaces: Array<{ path: string; activeCalls: number; unknownCalls: number }>;
  activeCalls: number;
  unknownCalls: number;
}
export interface RuntimeServiceImpact extends RuntimeServiceIdentity, RuntimeWorkImpact {
  clients: number;
  stopping: boolean;
  build?: RuntimeBuild;
}
export type RuntimeCliWorkerCommand =
  | "call" | "run.create" | "run.dispatch" | "run.retry" | "run.resume"
  | "run.attach" | "run.prompt" | "run.status" | "run.events" | "run.validate" | "run.artifacts"
  | "calls.mark" | "calls.select" | "release-check.summary";
export interface RuntimeCliWorkerResult { stdout: string; stderr: string; exitCode: number | null; truncated: boolean; status?: "completed" | "cancelled" | "unknown"; code?: string }
export interface EnsureRuntimeServiceOptions extends RuntimeServiceLocation {
  entrypoint: string;
  workerEntrypoint?: string;
  scope?: RuntimeServiceScope;
}
export interface RuntimeServiceHandle {
  endpoint: RuntimeServiceEndpoint;
  closed: Promise<void>;
  close(): Promise<void>;
}
export interface RunRuntimeServiceOptions {
  onStart?: (identity: RuntimeServiceIdentity) => void | Promise<void>;
  directory?: string;
  idleTimeoutMs?: number;
  /** Idle confirmation window after a desktop client requests early idle shutdown. */
  idleShutdownGraceMs?: number;
  drainTimeoutMs?: number;
  handler?: (request: IncomingMessage, response: ServerResponse, context: RuntimeServiceContext) => boolean | Promise<boolean>;
  /** Return false for active work or unknown/unreconciled execution ownership. */
  canIdle?: () => boolean | Promise<boolean>;
  /** Freeze dispatch and stop/reconcile work before releasing this owner. */
  onStop?: () => void | Promise<void>;
  inboxRange?: (workspaceId: string, conversationId: string, after: number, through: number) => number[] | undefined;
  inboxHeads?: () => { workspaceId: string; conversationId: string; sequence: number; title?: string; approvals?: { id: string; member: string; kind: string; title: string }[] }[];
  inspectImpact?: () => RuntimeWorkImpact | Promise<RuntimeWorkImpact>;
}
export interface RuntimeOwnerRecord extends RuntimeServiceIdentity {
  owner: ReturnType<typeof processOwner>;
  url: string | null;
  tokens: Record<RuntimeServiceScope, string>;
  /** Which install started this owner. Absent on owners started before the field existed. */
  build?: RuntimeBuild;
}
/** Identifies the code the owner runs, so an App upgrade can tell whether the resident service is stale. */
export interface RuntimeBuild {
  version: string;
  entrypoint: string;
}
