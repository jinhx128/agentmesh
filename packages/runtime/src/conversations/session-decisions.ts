import { withoutConversationProfileEnvironment, type Conversation, type ConversationEvent, type ConversationProfile, type ConversationTransport } from "@agentmesh/core";

export type SessionDecisionCode = "NATIVE_SESSION_UNAVAILABLE" | "NATIVE_PROFILE_SWITCH_UNSUPPORTED" | "NATIVE_BINDING_MISSING";
export const SESSION_DECISION_CODES: readonly SessionDecisionCode[] = ["NATIVE_SESSION_UNAVAILABLE", "NATIVE_PROFILE_SWITCH_UNSUPPORTED", "NATIVE_BINDING_MISSING"];
export interface ConfigurationSnapshot { profile: ConversationProfile; hash: string; revision: number }
export interface SessionDecisionRecord {
  id: string;
  participantId: string;
  messageId: string;
  attemptId: string;
  epoch: number;
  configRevision: number;
  profileHash: string;
  failureCode: SessionDecisionCode;
  channel: "control" | "execution";
  executionEpoch?: number;
  authorityRevision?: number;
  executionId?: string;
  delegationId?: string;
  workItemId?: string;
  taskId?: string | null;
  taskRevision?: number;
  delegationRevision?: number;
  reviewTask?: boolean;
  previousConfig?: ConfigurationSnapshot;
  createdAt: string;
}
export interface SessionDecisionView {
  id: string; participantId: string; messageId: string; attemptId: string; epoch: number; failureCode: SessionDecisionCode;
  executionId?: string; workItemId?: string;
  previousConfig?: ConfigurationSnapshot;
}

const PENDING = "session.decision.pending", RESOLVED = "session.decision.resolved", APPLIED = "member.config.applied", PROVIDER = "session.provider";
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isProfile = (value: unknown): value is ConversationProfile => isRecord(value) && typeof value.toolId === "string" && typeof value.model === "string" && typeof value.reasoningEffort === "string";
const isSnapshot = (value: unknown): value is ConfigurationSnapshot => isRecord(value) && isProfile(value.profile)
  && typeof value.hash === "string" && /^[a-f0-9]{64}$/.test(value.hash) && Number.isSafeInteger(value.revision) && (value.revision as number) >= 0;
const isCode = (value: unknown): value is SessionDecisionCode => typeof value === "string" && (SESSION_DECISION_CODES as readonly string[]).includes(value);

function append(value: Conversation, kind: string, payload: Record<string, unknown>): ConversationEvent {
  const transport = value.transport;
  if (!transport) throw new Error("conversation transport is unavailable");
  const event: ConversationEvent = { sequence: transport.events.length + 1, kind, requestId: null, payload, createdAt: new Date().toISOString(), messageSequence: transport.messages.length };
  transport.events.push(event);
  return event;
}

export function recordAppliedConfiguration(value: Conversation, participantId: string, profile: ConversationProfile, hash: string, revision: number, previous?: ConfigurationSnapshot, rollback = false): void {
  if (!value.transport) return;
  append(value, APPLIED, { schemaVersion: 1, participantId, profile: withoutConversationProfileEnvironment(profile), hash, revision, ...(rollback ? { rollback: true } : {}), ...(previous ? { previous: { ...previous, profile: { ...previous.profile } } } : {}) });
}

export function recordAcceptedProvider(value: Conversation, turn: { participantId: string; channel: "control" | "execution"; epoch: number; executionEpoch?: number; profile: ConversationProfile }): void {
  if (!value.transport || turn.profile.toolId !== "opencode-cli") return;
  const provider = openCodeProvider(turn.profile.model);
  if (!provider) return;
  append(value, PROVIDER, { schemaVersion: 1, participantId: turn.participantId, channel: turn.channel, epoch: turn.epoch,
    ...(turn.channel === "execution" ? { executionEpoch: turn.executionEpoch } : {}), toolId: turn.profile.toolId, provider });
}

export function openCodeProvider(model: string): string {
  const slash = model.indexOf("/");
  return slash >= 0 ? model.slice(0, slash) : model;
}

/** The provider that last successfully handled this exact member binding. */
export function acceptedOpenCodeProvider(value: Conversation, target: { participantId: string; channel: "control" | "execution"; epoch: number; executionEpoch?: number; excludeTurnId?: string }): string | undefined {
  for (let i = (value.transport?.events ?? []).length - 1; i >= 0; i--) {
    const event = value.transport!.events[i];
    if (event.kind !== PROVIDER) continue;
    const payload = event.payload;
    if (payload.participantId !== target.participantId || payload.channel !== target.channel || payload.epoch !== target.epoch
      || (target.channel === "execution" && payload.executionEpoch !== target.executionEpoch) || payload.toolId !== "opencode-cli" || typeof payload.provider !== "string") continue;
    return payload.provider;
  }
  const matches = (turn: NonNullable<Conversation["turns"]>[number]) => turn.profile.toolId === "opencode-cli"
    && turn.participantId === target.participantId && turn.channel === target.channel && turn.epoch === target.epoch
    && (target.channel !== "execution" || turn.executionEpoch === target.executionEpoch);
  for (let i = (value.turns ?? []).length - 1; i >= 0; i--) {
    const turn = value.turns![i];
    if (turn.id === target.excludeTurnId || turn.state !== "succeeded" || !matches(turn)) continue;
    return openCodeProvider(turn.profile.model);
  }
  // Older conversations recorded no provider event. A turn whose reply failed validation or was
  // cancelled with a reusable session still proves the provider that accepted this native session.
  for (let i = (value.turns ?? []).length - 1; i >= 0; i--) {
    const turn = value.turns![i];
    if (turn.id === target.excludeTurnId || !matches(turn) || (turn.state !== "failed" && turn.state !== "cancelled")) continue;
    const message = value.transport?.messages.find(item => item.id === turn.messageId);
    const attempt = message?.attempts?.find(item => item.id === turn.id);
    if (attempt && (attempt.code === "PROVIDER_RESPONSE_INVALID" || attempt.code === "CANCELLED_SESSION_REUSABLE"
      && (turn.state === "failed" || turn.state === "cancelled"))) return openCodeProvider(turn.profile.model);
  }
  // Recover the original route from configuration history at the bound config hash. The binding's
  // profileHash follows configuration saves, so walk revision-qualified applied snapshots back to
  // the first profile. Duplicate hashes across revisions and loops must not fabricate a provider.
  const binding = value.providerSessionBindings.find(item => item.participantId === target.participantId && item.channel === target.channel
    && item.epoch === target.epoch && (target.channel !== "execution" || item.executionEpoch === target.executionEpoch));
  if (binding?.profileHash && /^[a-f0-9]{64}$/.test(binding.profileHash)) {
    const historyKey = (hash: string, revision: number) => `${hash}:${revision}`;
    const nodes = new Map<string, { snapshot: ConfigurationSnapshot; previous?: ConfigurationSnapshot }>();
    const conflicts = new Set<string>();
    const remember = (key: string, snapshot: ConfigurationSnapshot, previous?: ConfigurationSnapshot) => {
      const existing = nodes.get(key);
      if (existing) {
        if (JSON.stringify(existing.snapshot.profile) !== JSON.stringify(snapshot.profile)
          || (existing.previous && previous && historyKey(existing.previous.hash, existing.previous.revision) !== historyKey(previous.hash, previous.revision))) conflicts.add(key);
        if (previous && !existing.previous) existing.previous = previous;
        return;
      }
      nodes.set(key, { snapshot, ...(previous ? { previous } : {}) });
    };
    for (const event of value.transport?.events ?? []) {
      if (event.kind !== APPLIED || event.payload.participantId !== target.participantId) continue;
      const p = event.payload;
      if (typeof p.hash !== "string" || !/^[a-f0-9]{64}$/.test(p.hash) || !Number.isSafeInteger(p.revision) || !isProfile(p.profile)) continue;
      const current: ConfigurationSnapshot = { profile: p.profile, hash: p.hash, revision: p.revision as number };
      const previous = isSnapshot(p.previous) ? p.previous : undefined;
      remember(historyKey(current.hash, current.revision), current, previous);
      if (previous) remember(historyKey(previous.hash, previous.revision), previous);
    }
    const member = value.participants.find(item => item.id === target.participantId);
    let startKey: string | undefined;
    if (member?.configHash === binding.profileHash && Number.isSafeInteger(member.configRevision)) {
      const candidate = historyKey(binding.profileHash, member.configRevision as number);
      if (nodes.has(candidate)) startKey = candidate;
    }
    if (!startKey) {
      const candidates = [...nodes.entries()].filter(([, node]) => node.snapshot.hash === binding.profileHash);
      if (candidates.length === 1) startKey = candidates[0][0];
      else if (candidates.length > 1) {
        // A hash-only legacy binding cannot identify its revision; a conflicting history is unprovable.
        if (candidates.some(([key]) => conflicts.has(key))) return undefined;
        candidates.sort((left, right) => right[1].snapshot.revision - left[1].snapshot.revision);
        startKey = candidates[0][0];
      }
    }
    if (startKey) {
      const visited = new Set<string>();
      let key: string | undefined = startKey, provider: string | undefined;
      for (let steps = 0; key; steps++) {
        if (visited.has(key) || conflicts.has(key) || steps >= 64) return undefined;
        const node = nodes.get(key);
        if (!node) return undefined;
        visited.add(key);
        if (node.snapshot.profile.toolId === "opencode-cli") provider = openCodeProvider(node.snapshot.profile.model);
        if (!node.previous) break;
        key = historyKey(node.previous.hash, node.previous.revision);
      }
      if (provider) return provider;
    }
  }
  return undefined;
}

export function openCodeSwitchUnsupported(value: Conversation, target: { participantId: string; channel: "control" | "execution"; epoch: number; executionEpoch?: number; excludeTurnId?: string; profile: ConversationProfile }, priorBinding: boolean): boolean {
  if (!priorBinding || target.profile.toolId !== "opencode-cli") return false;
  const accepted = acceptedOpenCodeProvider(value, target);
  // When legacy state does not prove which provider owns the binding, refuse a cross-provider
  // continuation instead of silently reusing the session.
  return !accepted || accepted !== openCodeProvider(target.profile.model);
}

function parseDecision(event: ConversationEvent): SessionDecisionRecord | undefined {
  const p = event.payload;
  if (!isRecord(p) || p.schemaVersion !== 1 || typeof p.id !== "string" || typeof p.participantId !== "string" || typeof p.messageId !== "string"
    || typeof p.attemptId !== "string" || !Number.isSafeInteger(p.epoch) || !Number.isSafeInteger(p.configRevision) || typeof p.profileHash !== "string"
    || !/^[a-f0-9]{64}$/.test(p.profileHash) || !isCode(p.failureCode) || (p.channel !== "control" && p.channel !== "execution") || typeof p.createdAt !== "string") return undefined;
  return { id: p.id, participantId: p.participantId, messageId: p.messageId, attemptId: p.attemptId, epoch: p.epoch as number, configRevision: p.configRevision as number,
    profileHash: p.profileHash, failureCode: p.failureCode, channel: p.channel, createdAt: p.createdAt,
    ...(Number.isSafeInteger(p.executionEpoch) ? { executionEpoch: p.executionEpoch as number } : {}),
    ...(Number.isSafeInteger(p.authorityRevision) ? { authorityRevision: p.authorityRevision as number } : {}),
    ...(typeof p.executionId === "string" ? { executionId: p.executionId } : {}), ...(typeof p.delegationId === "string" ? { delegationId: p.delegationId } : {}),
    ...(typeof p.workItemId === "string" ? { workItemId: p.workItemId } : {}), ...(typeof p.taskId === "string" || p.taskId === null ? { taskId: p.taskId as string | null } : {}),
    ...(Number.isSafeInteger(p.taskRevision) ? { taskRevision: p.taskRevision as number } : {}), ...(Number.isSafeInteger(p.delegationRevision) ? { delegationRevision: p.delegationRevision as number } : {}),
    ...(p.reviewTask === true ? { reviewTask: true } : {}), ...(isSnapshot(p.previousConfig) ? { previousConfig: { ...p.previousConfig, profile: { ...p.previousConfig.profile } } } : {}) };
}

export function recordSessionDecision(value: Conversation, record: SessionDecisionRecord): void {
  append(value, PENDING, { schemaVersion: 1, ...record, previousConfig: record.previousConfig ? { ...record.previousConfig, profile: { ...record.previousConfig.profile } } : undefined });
  // Persist no explicit undefined property through JSON; event payload is serialized later, this keeps in-memory checks tidy.
  if (!record.previousConfig) delete value.transport!.events.at(-1)!.payload.previousConfig;
}

export function resolveSessionDecision(value: Conversation, decisionId: string, state: string, decision?: "replace" | "cancel"): void {
  if (!value.transport) return;
  append(value, RESOLVED, { schemaVersion: 1, decisionId, state, ...(decision ? { decision } : {}) });
}

function refreshMessageStatus(message: NonNullable<ConversationTransport["messages"]>[number]): void {
  const deliveries = message.deliveries ?? [];
  if (deliveries.some(item => item.state === "unknown")) message.status = "unknown";
  else if (deliveries.some(item => item.state === "starting" || item.state === "running")) message.status = "running";
  else {
    const recipients = message.effectiveParticipantIds ?? message.addressedParticipantIds;
    if (recipients.some(id => !deliveries.some(item => item.participantId === id))) message.status = "queued";
    else if (deliveries.some(item => item.state === "failed")) message.status = "failed";
    else message.status = deliveries.every(item => item.state === "succeeded") ? "succeeded" : "cancelled";
  }
}

/** Cancels the failed delivery of a choice without touching work/execution ownership. */
export function cancelSessionDecisionDelivery(value: Conversation, record: SessionDecisionRecord): void {
  const message = value.transport?.messages.find(item => item.id === record.messageId);
  const turn = value.turns?.find(item => item.id === record.attemptId);
  const attempt = message?.attempts?.find(item => item.id === record.attemptId);
  const delivery = message?.deliveries?.find(item => item.participantId === record.participantId && item.turnId === record.attemptId);
  if (turn && turn.state === "failed") turn.state = "cancelled";
  if (attempt && attempt.state === "failed") attempt.state = "cancelled";
  if (delivery && delivery.state === "failed") delivery.state = "cancelled";
  if (message) refreshMessageStatus(message);
}

/** Cancels failed deliveries on a stale internal message even when no session decision was recorded. */
export function cancelFailedMessageDelivery(value: Conversation, message: NonNullable<ConversationTransport["messages"]>[number]): void {
  for (const delivery of message.deliveries ?? []) if (delivery.state === "failed") {
    delivery.state = "cancelled";
    const turn = value.turns?.find(item => item.id === delivery.turnId);
    if (turn?.state === "failed") turn.state = "cancelled";
    const attempt = message.attempts?.find(item => item.id === delivery.turnId);
    if (attempt?.state === "failed") attempt.state = "cancelled";
  }
  refreshMessageStatus(message);
}

/** Every unresolved decision event, including ones already invalidated by later state. */
export function unresolvedSessionDecisions(value: Conversation): SessionDecisionRecord[] {
  const events = value.transport?.events ?? [];
  const resolved = new Set<string>();
  for (const event of events) if (event.kind === RESOLVED && typeof event.payload.decisionId === "string") resolved.add(event.payload.decisionId);
  const out: SessionDecisionRecord[] = [];
  for (const event of events) {
    if (event.kind !== PENDING) continue;
    const record = parseDecision(event);
    if (record && !resolved.has(record.id)) out.push(record);
  }
  return [...new Map(out.map(record => [record.attemptId, record])).values()];
}

export function resolvePendingSessionDecisions(value: Conversation, participantId: string, state: string): void {
  for (const record of unresolvedSessionDecisions(value)) if (record.participantId === participantId) resolveSessionDecision(value, record.id, state);
}

/** Latest applied configuration snapshot for this identity, before a replacement epoch or another save. */
export function previousConfigurationForTurn(value: Conversation, turn: Pick<NonNullable<Conversation["turns"]>[number], "participantId" | "configRevision" | "profileHash" | "epoch" | "profile">): ConfigurationSnapshot | undefined {
  const events = value.transport?.events ?? [];
  let snapshot: ConfigurationSnapshot | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind !== APPLIED) continue;
    const p = event.payload;
    if (p.participantId !== turn.participantId || p.hash !== turn.profileHash || p.revision !== turn.configRevision) continue;
    if (p.rollback !== true && isSnapshot(p.previous)) snapshot = { ...p.previous, profile: { ...p.previous.profile } };
    break;
  }
  if (!snapshot) return undefined;
  // Once the applied configuration has completed a real turn, it has proven usable; a later
  // unrelated session loss must not offer rolling back to an older configuration.
  const proven = (value.turns ?? []).some(item => item.participantId === turn.participantId && item.id !== (turn as { id?: string }).id
    && item.state === "succeeded" && item.epoch <= turn.epoch && item.profileHash === turn.profileHash && item.configRevision === turn.configRevision);
  return proven ? undefined : snapshot;
}

export function pendingSessionDecisions(value: Conversation): SessionDecisionRecord[] {
  return unresolvedSessionDecisions(value).filter(record => isDecisionCurrent(value, record));
}

function isDecisionCurrent(value: Conversation, record: SessionDecisionRecord): boolean {
  const message = value.transport?.messages.find(item => item.id === record.messageId);
  const turn = value.turns?.find(item => item.id === record.attemptId);
  const member = value.participants.find(item => item.id === record.participantId && item.enabled);
  if (!message || !turn || !member) return false;
  if (member.sessionEpoch !== record.epoch || member.configRevision !== record.configRevision || member.configHash !== record.profileHash || member.pendingConfig) return false;
  if (turn.messageId !== message.id || turn.participantId !== member.id || turn.state !== "failed" || turn.epoch !== record.epoch || turn.profileHash !== record.profileHash || turn.configRevision !== record.configRevision) return false;
  if ((turn.channel ?? "control") !== record.channel || (record.channel === "execution" && turn.executionEpoch !== record.executionEpoch)) return false;
  const attempt = message.attempts?.find(item => item.id === record.attemptId), delivery = message.deliveries?.find(item => item.participantId === member.id && item.turnId === record.attemptId);
  if (!attempt || !delivery || attempt.state !== "failed" || delivery.state !== "failed" || attempt.code !== record.failureCode || attempt.epoch !== record.epoch) return false;
  if (record.executionId) {
    const execution = value.executions?.find(item => item.id === record.executionId);
    if (!execution || ["completed", "failed", "cancelled"].includes(execution.state)) return false;
    if (turn.executionId !== record.executionId) return false;
    if (record.delegationId) {
      const edge = execution.delegations.find(item => item.id === record.delegationId);
      if (!edge || ["done", "failed", "cancelled"].includes(edge.state)) return false;
    }
  }
  if (record.workItemId) {
    const work = value.work?.find(item => item.goal.id === record.workItemId);
    if (!work || ["completed", "failed", "cancelled"].includes(work.goal.state)) return false;
    const authority = record.authorityRevision ?? turn.authorityRevision;
    if (authority !== undefined && work.authority.authorityRevision !== authority) return false;
    if (record.taskId) {
      const task = work.tasks.find(item => item.id === record.taskId);
      if (!task || (turn.reviewTask ? task.reviewerId : task.ownerId) !== turn.participantId) return false;
      if (record.taskRevision !== undefined && task.revision !== record.taskRevision) return false;
      if (["done", "failed", "cancelled"].includes(task.state)) return false;
    } else if (work.authority.coordinatorParticipantId !== turn.participantId) return false;
  }
  return true;
}

export function pendingSessionDecisionForAttempt(value: Conversation, attemptId: string): SessionDecisionRecord | undefined {
  return pendingSessionDecisions(value).find(record => record.attemptId === attemptId);
}

export function pendingSessionDecisionsForParticipant(value: Conversation, participantId: string): SessionDecisionRecord[] {
  return pendingSessionDecisions(value).filter(record => record.participantId === participantId);
}

export function pendingSessionDecisionForMessage(value: Conversation, messageId: string | null | undefined): SessionDecisionRecord | undefined {
  return messageId ? pendingSessionDecisions(value).find(record => record.messageId === messageId) : undefined;
}
/** True when the user accepted a replacement retry for this exact message. */
export function messageHadSessionDecisionReplace(value: Conversation, messageId: string): boolean {
  const events = value.transport?.events ?? [];
  const pendingIds = new Set(events.filter(event => event.kind === PENDING && event.payload.messageId === messageId
    && typeof event.payload.decisionId === "string").map(event => event.payload.decisionId as string));
  if (!pendingIds.size) return false;
  return events.some(event => event.kind === RESOLVED && typeof event.payload.decisionId === "string"
    && pendingIds.has(event.payload.decisionId) && event.payload.decision === "replace");
}

export function pendingSessionDecisionsForExecution(value: Conversation, executionId: string): SessionDecisionRecord[] {
  return pendingSessionDecisions(value).filter(record => record.executionId === executionId);
}

export function hasPendingSessionDecisionForExecution(value: Conversation, executionId: string): boolean {
  return pendingSessionDecisionsForExecution(value, executionId).length > 0;
}

export function sessionDecisionViews(value: Conversation): SessionDecisionView[] {
  return pendingSessionDecisions(value).map(record => ({ id: record.id, participantId: record.participantId, messageId: record.messageId,
    attemptId: record.attemptId, epoch: record.epoch, failureCode: record.failureCode, ...(record.executionId ? { executionId: record.executionId } : {}),
    ...(record.workItemId ? { workItemId: record.workItemId } : {}),
    ...(record.previousConfig ? { previousConfig: record.previousConfig } : {}) }));
}

// Expose transport for tests that build synthetic event payloads.
export type { ConversationTransport };
