import type { IncomingMessage, ServerResponse } from "node:http";
import type { roomProcessOwner } from "../rooms/transactions.js";

export const RUNTIME_PROTOCOL_VERSION = 1;
export const RUNTIME_DATA_VERSION = 1;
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
}
export type RuntimeCliWorkerCommand = "call" | "run" | "flow.run" | "flow.dispatch" | "flow.retry" | "flow.resume" | "flow.attach" | "flow.prompt" | "calls.mark" | "calls.select";
export interface RuntimeCliWorkerResult { stdout: string; stderr: string; exitCode: number | null; truncated: boolean }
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
  directory?: string;
  idleTimeoutMs?: number;
  drainTimeoutMs?: number;
  handler?: (request: IncomingMessage, response: ServerResponse, context: RuntimeServiceContext) => boolean | Promise<boolean>;
  /** Return false for active work or unknown/unreconciled execution ownership. */
  canIdle?: () => boolean | Promise<boolean>;
  /** Freeze dispatch and stop/reconcile work before releasing this owner. */
  onStop?: () => void | Promise<void>;
  inspectImpact?: () => RuntimeWorkImpact | Promise<RuntimeWorkImpact>;
}
export interface RuntimeOwnerRecord extends RuntimeServiceIdentity {
  owner: ReturnType<typeof roomProcessOwner>;
  url: string | null;
  tokens: Record<RuntimeServiceScope, string>;
}
