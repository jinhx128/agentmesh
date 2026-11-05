import { ROOM_MAX_ENVELOPE_BYTES, type RoomSourceRef, type RoomState } from "@agentmesh/core";
import { roomSourceKey } from "./context-sources.js";

type Encoding = NonNullable<RoomState["contextSnapshots"][number]["referenceEncoding"]>;
type Kind = Encoding["entities"][number]["kind"];
const prefixes: Record<Kind, string> = { member: "m", task: "t", message: "q", artifact: "a", artifact_version: "v", decision: "d", decision_request: "u", grant: "g", action_request: "r", material_request: "f" };
const referencePattern = /^[mtqavdugrfs][1-9][0-9]*\.[1-9][0-9]*$/;
const object = (value: any): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);
const fields: Record<string, Kind> = {
  memberId: "member", ownerId: "member", reviewerId: "member", authorId: "member", to: "member", reportedBy: "member", responderId: "member", adoptedBy: "member", acceptedBy: "member", resolvedBy: "member",
  taskId: "task", messageId: "message", inReplyTo: "message", questionId: "message", artifactId: "artifact", artifactVersionId: "artifact_version", reviewTargetId: "artifact_version", baseVersion: "artifact_version", acceptedVersionId: "artifact_version", grantId: "grant",
};
const lists: Record<string, Kind> = { dependsOn: "task", blockedTaskIds: "task", taskIds: "task", triggerMessageIds: "message", deliveryVersionIds: "artifact_version" };
const collections: Record<string, Kind> = { member: "member", members: "member", tasks: "task", dependencies: "task", permissions: "grant" };
const waitingKind: Partial<Record<string, Kind>> = { member: "member", task: "task", decision: "decision_request", grant: "grant", action_request: "action_request", material: "material_request" };
const evidenceKind: Record<string, Kind> = { artifact: "artifact_version", message: "message", decision: "decision" };

/** Model-only representation. Catalog lookup never grants authority, and only
 * fields actually rendered are entered into the frozen encoding. */
export class RoomReferenceEncoder {
  readonly encoding: Encoding = { version: 1, entities: [], sources: [] };
  private readonly catalog = new Map<Kind, Set<string>>();
  private readonly scope: string;
  constructor(state: RoomState, scope: string, captured: RoomSourceRef[]) {
    const register = (kind: Kind, ids: string[]) => this.catalog.set(kind, new Set(ids));
    register("member", state.members.map(m => m.id)); register("task", state.tasks.map(t => t.id));
    register("message", state.messages.map(m => m.id)); register("artifact", state.artifactVersions.map(v => v.artifactId));
    register("artifact_version", state.artifactVersions.map(v => v.id)); register("decision", state.recordedDecisions.map(d => d.id));
    register("decision_request", state.decisions.map(d => d.id)); register("grant", state.grants.map(g => g.id));
    register("action_request", state.actionRequests.map(r => r.id)); register("material_request", state.materialRequests.map(r => r.id));
    const occupied = [...this.catalog.values()].flatMap(ids => [...ids]);
    for (const snapshot of state.contextSnapshots) occupied.push(...(snapshot.referenceEncoding?.entities ?? []).map(e => e.ref), ...(snapshot.referenceEncoding?.sources ?? []).map(s => s.ref));
    while (occupied.some(id => referencePattern.test(id) && id.slice(1).split(".")[0] === scope)) scope = String(Number(scope) + 2);
    this.scope = scope;
    this.capture(captured);
  }
  capture(sources: RoomSourceRef[]): void {
    for (const source of sources) if (!this.encoding.sources.some(s => roomSourceKey(s.source) === roomSourceKey(source))) {
      this.encoding.sources.push({ ref: `s${this.scope}.${this.encoding.sources.length + 1}`, source });
    }
  }
  entity(kind: Kind, id: any): any {
    if (typeof id !== "string" || !this.catalog.get(kind)?.has(id)) return id;
    const found = this.encoding.entities.find(e => e.kind === kind && e.id === id);
    if (found) return found.ref;
    const ref = `${prefixes[kind]}${this.scope}.${this.encoding.entities.filter(e => e.kind === kind).length + 1}`;
    this.encoding.entities.push({ ref, kind, id }); return ref;
  }
  sources(refs: RoomSourceRef[]): unknown[] {
    return refs.map(source => this.encoding.sources.find(s => roomSourceKey(s.source) === roomSourceKey(source))?.ref ?? source);
  }
  private inferred(id: any): any {
    const kinds = [...this.catalog].filter(([, ids]) => ids.has(id));
    return kinds.length === 1 ? this.entity(kinds[0][0], id) : id;
  }
  /** Key-directed traversal: free text, URLs, client IDs and hashes stay intact. */
  data(value: any, kind?: Kind): any {
    if (Array.isArray(value)) return value.map(item => this.data(item, kind));
    if (!object(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (key === "schema") return [key, item];
      if (key === "sourceRefs" || key === "conflictsWith") return [key, Array.isArray(item) ? this.sources(item) : item];
      if (key === "id" && kind) return [key, this.entity(kind, item)];
      if (fields[key]) return [key, this.entity(fields[key], item)];
      if (lists[key] && Array.isArray(item)) return [key, item.map(id => this.entity(lists[key], id))];
      if (key === "versionId" && kind === "artifact_version") return [key, this.entity("artifact_version", item)];
      if (key === "decisionId" || key === "entityId" || key === "supersedes") return [key, this.inferred(item)];
      if ((key === "waitingOn" || key === "evidence") && Array.isArray(item)) return [key, item.map(ref => object(ref) ? { ...ref, id: key === "evidence" && ref.kind === "decision" ? this.inferred(ref.id) : this.entity((key === "waitingOn" ? waitingKind : evidenceKind)[ref.kind] as Kind, ref.id) } : ref)];
      return [key, this.data(item, collections[key])];
    }));
  }
  block(ref: string, data: unknown): { ref: string; data: unknown } {
    const [prefix, id, ...rest] = ref.split(":");
    const kind = ({ task: "task", member: "member", message: "message", artifact: "artifact_version", "stale-artifact": "artifact_version", "decision-request": "decision_request", "resolved-decision": "decision_request", decision: "decision", "material-status": "material_request" } as Record<string, Kind>)[prefix];
    return { ref: kind ? [prefix, this.entity(kind, id), ...rest].join(":") : ref, data: this.data(data, kind) };
  }
}

export class RoomReferenceError extends Error {}

/** Decode using only the trusted attempt's persisted snapshot. No fuzzy ID
 * correction, latest-state lookup, or substitution inside ordinary text. */
export function decodeRoomReferences(text: string, encoding?: Encoding): string {
  if (!encoding) return text;
  if (Buffer.byteLength(text) > ROOM_MAX_ENVELOPE_BYTES) throw new Error("envelope bytes exceed limit");
  const root: unknown = JSON.parse(text);
  const entity = (kind: Kind | Kind[] | undefined, id: any): any => {
    if (typeof id !== "string" || !referencePattern.test(id)) return id;
    const found = encoding.entities.find(e => e.ref === id && (Array.isArray(kind) ? kind.includes(e.kind) : e.kind === kind));
    if (!found) throw new RoomReferenceError("未知、跨回合或类型错误的短引用");
    return found.id;
  };
  const sources = (refs: any): any => Array.isArray(refs) ? refs.map(ref => {
    if (typeof ref === "string") {
      const found = encoding.sources.find(s => s.ref === ref);
      if (!found) throw new RoomReferenceError("来源短引用未在本回合实际注入");
      return found.source;
    }
    if (object(ref) && ref.kind === "self_reported") return { ...ref, reportedBy: entity("member", ref.reportedBy) };
    return ref;
  }) : refs;
  if (!object(root)) return text;
  if (Array.isArray(root.waitingOn)) root.waitingOn = root.waitingOn.map(ref => object(ref) ? { ...ref, id: entity(waitingKind[ref.kind], ref.id) } : ref);
  if (Array.isArray(root.actions)) root.actions = root.actions.map(entry => {
    if (!object(entry) || !object(entry.action)) return entry;
    const action = { ...entry.action };
    const keys = ({
      "message.send": ["to", "taskId", "inReplyTo"], "task.propose": ["ownerId"], "task.update": ["taskId"],
      "task.assign": ["taskId", "ownerId", "reviewerId"], "task.dependencies.update": ["taskId"],
      "context.propose": ["taskId"], "material.request": ["taskId"], "artifact.submit": ["taskId", "artifactId", "baseVersion"],
      "review.submit": ["taskId"], "check.request": ["taskId"], "execution.request": ["taskId"],
    } as Record<string, string[]>)[action.type] ?? [];
    for (const key of keys) if (key in action) action[key] = entity(fields[key], action[key]);
    if (["task.propose", "task.dependencies.update"].includes(action.type) && Array.isArray(action.dependsOn)) action.dependsOn = action.dependsOn.map((id: any) => entity("task", id));
    if (action.type === "decision.request" && Array.isArray(action.blockedTaskIds)) action.blockedTaskIds = action.blockedTaskIds.map((id: any) => entity("task", id));
    if (action.type === "goal.propose_completion" && Array.isArray(action.deliveryVersionIds)) action.deliveryVersionIds = action.deliveryVersionIds.map((id: any) => entity("artifact_version", id));
    if (action.type === "decision.record" && "supersedes" in action) action.supersedes = entity("decision", action.supersedes);
    if (action.type === "review.submit" && object(action.target) && action.target.kind === "artifact") action.target = { ...action.target, artifactVersionId: entity("artifact_version", action.target.artifactVersionId) };
    if (action.type === "task.update" && Array.isArray(action.evidence)) action.evidence = action.evidence.map((ref: any) => object(ref) ? { ...ref, id: entity(ref.kind === "decision" ? ["decision", "decision_request"] : evidenceKind[ref.kind], ref.id) } : ref);
    for (const key of ["sourceRefs", "conflictsWith"]) if (key in action) action[key] = sources(action[key]);
    return { ...entry, action };
  });
  return JSON.stringify(root);
}
