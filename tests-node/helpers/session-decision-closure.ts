import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../../packages/runtime/src/conversations/api.js";
import {
  ConversationExecutor,
  type ConversationTurnResult,
  type ConversationTurnRunner,
} from "../../packages/runtime/src/conversations/executor.js";
import { runRuntimeService } from "../../packages/runtime/src/service/server.js";
import { ConversationClient } from "../../packages/sdk/src/client.js";
import { createLegacyConversation } from "./legacy-conversation.js";

const profile = { toolId: "codex-cli", model: "test", reasoningEffort: "none" };
const defaultResult = (text: string): ConversationTurnResult => ({
  state: "succeeded", code: null, text, unspawned: false, startedAt: null, endedAt: null,
});

export interface Setup {
  root: string; api: ReturnType<typeof createConversationApi>; client: ConversationClient; executor: ConversationExecutor;
  workspaceId: string; conversationId: string; ids: string[]; read: () => ReturnType<ReturnType<typeof createConversationApi>["store"]["read"]>;
  drain: (times?: number) => Promise<void>;
  answer: (messageId: string, participantId: string, decision: "replace" | "cancel") => Promise<void>;
  setRun: (run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult>) => void;
}

export type ClosurePredicate = () => boolean | undefined | Promise<boolean | undefined>;

export async function setupClosure(
  round: number,
  names: string[],
  body: (f: Setup) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), `am-session-closure${round}-`)));
  mkdirSync(root + "/workspace");
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  let run: (input: Parameters<ConversationTurnRunner["run"]>[0]) => Promise<ConversationTurnResult> = async () => defaultResult("ok");
  const executor = new ConversationExecutor(api, { run: input => run(input) });
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const created = await createLegacyConversation(api, client, { workspaceId: ws.id, title: `closure${round}`, primaryCoordination: false,
      mode: names.length > 1 ? "team" : "single", primaryParticipantIndex: 0, participants: names.map(name => ({ profileId: "direct", name, profile })) });
    const initial = api.store.read(ws.id, created.conversationId);
    const ids = initial.participants.map(item => item.id);
    const read = () => api.store.read(ws.id, created.conversationId);
    const drain = async (times = 3) => { for (let i = 0; i < times; i++) { await executor.tick(); await executor.idle(); } };
    const answer = async (messageId: string, participantId: string, decision: "replace" | "cancel") => {
      const shown = await client.show(ws.id, created.conversationId);
      const pending = shown.sessionDecisions?.find(item => item.messageId === messageId && item.participantId === participantId);
      if (!pending) throw new Error("SESSION_DECISION_NOT_FOUND");
      const value = read();
      await client.command(ws.id, created.conversationId, { kind: "sessionDecision.answer", participantId, messageId,
        attemptId: pending.attemptId, expectedEpoch: pending.epoch, decision }, randomUUID(), value.revision);
      await drain();
    };
    const context: Setup = { root, api, client, executor, workspaceId: ws.id, conversationId: created.conversationId, ids, read, drain, answer, setRun: next => { run = next; } };
    await body(context);
  } finally { await executor.stop(); await service.close(); rmSync(root, { recursive: true, force: true }); }
}

export async function waitUntil(f: Setup, predicate: ClosurePredicate, rounds: number): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick(); await f.executor.idle();
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the round limit");
}

export async function waitForCondition(f: Setup, predicate: ClosurePredicate, rounds: number): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (await predicate()) return;
    await f.executor.tick();
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (await predicate()) return;
  throw new Error("condition was not met before the wait limit");
}

export function preassignedReviewAdmissionBody(
  mode: "queued" | "in_review",
  helpers: { timedSuccess: (text: string, actions?: any[]) => ConversationTurnResult; reviewPass: () => ConversationTurnResult },
  readyRounds: number,
): (f: Setup) => Promise<void> {
  return async f => {
    const [a, b, c, d] = f.ids;
    const taskIds = ["t1", "t2", "t3", "t4", "t5"];
    let aCalls = 0, cCalls = 0, dCalls = 0;
    f.setRun(async ({ turn }) => {
      if (turn.participantId === a) {
        aCalls++;
        if (aCalls === 1) return helpers.timedSuccess("delegate", taskIds.map(id => ({ kind: "task.delegate", id, ownerParticipantId: b, ...(id === "t5" ? { reviewerParticipantId: d } : {}), title: id, request: `do ${id}`, dependsOn: [] })));
        return helpers.timedSuccess("summary");
      }
      if (turn.participantId === b) return helpers.timedSuccess(`done ${turn.taskId}`);
      if (turn.participantId === c) { cCalls++; return helpers.reviewPass(); }
      dCalls++; return helpers.reviewPass();
    });
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a], requireAcceptance: true }, randomUUID(), f.read().revision);
    await waitUntil(f, () => {
      const work = f.read().work![0];
      if (mode === "in_review") {
        return work.tasks.find(task => task.id === "t5")?.state === "in_review" && work.goal.budget.chargedCalls === 6;
      }
      const t5Message = f.read().transport!.messages.find(message => message.taskId === "t5");
      return work.tasks.find(task => task.id === "t4")?.state === "done" && !!t5Message && t5Message.status === "queued" && work.goal.budget.chargedCalls === 5;
    }, 50);
    let value = f.read();
    const t1 = value.work![0].tasks.find(task => task.id === "t1")!;
    await assert.rejects(f.client.command(f.workspaceId, f.conversationId, { kind: "work.review", workItemId: value.work![0].goal.id, taskId: "t1",
      expectedTaskRevision: t1.revision, reviewerParticipantId: c }, randomUUID(), value.revision), /WORK_BUDGET_EXHAUSTED/);
    assert.equal(cCalls, 0);
    await waitUntil(f, () => dCalls === 1 && f.read().work![0].goal.state === "ready_for_user", readyRounds);
    value = f.read();
    assert.equal(value.work![0].goal.budget.chargedCalls, 8);
    assert.equal(value.work![0].tasks.find(task => task.id === "t5")!.state, "done");
  };
}

export function workPauseSurvivesConversationCycle(
  order: "work-first" | "conversation-first",
  helpers: { timedSuccess: (text: string, actions?: any[]) => ConversationTurnResult },
): (f: Setup) => Promise<void> {
  return async f => {
    const [a, b] = f.ids;
    let aCalls = 0, bCalls = 0;
    f.setRun(async ({ turn }) => {
      if (turn.participantId === a) {
        aCalls++;
        if (aCalls === 1) return helpers.timedSuccess("delegate", [
          { kind: "task.delegate", id: "t1", ownerParticipantId: b, title: "T1", request: "do t1", dependsOn: [] },
          { kind: "task.delegate", id: "t2", ownerParticipantId: b, title: "T2", request: "do t2", dependsOn: [] }]);
        return helpers.timedSuccess("summary");
      }
      bCalls++; return helpers.timedSuccess(`done ${turn.taskId}`);
    });
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.create", text: "do it", participantIds: [a] }, randomUUID(), f.read().revision);
    await waitUntil(f, () => {
      const work = f.read().work![0];
      return aCalls === 1 && ["t1", "t2"].every(id => work.tasks.find(task => task.id === id)?.state === "ready");
    }, 25);
    let value = f.read();
    const pauseWork = () => f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "pause",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    if (order === "work-first") {
      await pauseWork();
      value = f.read();
      assert.equal(value.work![0].goal.state, "paused");
      assert.equal(value.work![0].workSuspendedState, "active");
      await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
      value = f.read();
    } else {
      await f.client.command(f.workspaceId, f.conversationId, { kind: "pause" }, randomUUID(), value.revision);
      value = f.read();
      await pauseWork();
      value = f.read();
      assert.equal(value.work![0].goal.state, "paused");
      assert.equal(value.work![0].workSuspendedState, "active");
      assert.equal(value.work![0].conversationSuspendedState, undefined);
    }
    await f.client.command(f.workspaceId, f.conversationId, { kind: "resume" }, randomUUID(), value.revision);
    await f.drain(3);
    value = f.read();
    assert.equal(value.work![0].goal.state, "paused");
    assert.equal(value.work![0].goal.budget.chargedCalls, 1);
    assert.equal(bCalls, 0);
    await f.client.command(f.workspaceId, f.conversationId, { kind: "work.control", workItemId: value.work![0].goal.id, action: "resume",
      expectedWorkRevision: value.work![0].goal.revision, expectedAuthorityRevision: value.work![0].authority.authorityRevision }, randomUUID(), value.revision);
    await waitUntil(f, () => f.read().work![0].goal.state === "completed" && bCalls === 2, 40);
  };
}
