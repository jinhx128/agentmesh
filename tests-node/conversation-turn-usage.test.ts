import { createLegacyConversation } from "./helpers/legacy-conversation.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { ConversationExecutor } from "../packages/runtime/src/conversations/executor.js";
import { NativeConversationRunner } from "../packages/runtime/src/conversations/native-runner.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";
import { ConversationClient } from "../packages/sdk/src/client.js";
import { allowFixtureWrites } from "../packages/runtime/src/conversations/native/boundary.js";
import { installFakeNativeCli } from "./fixtures/fake-native-cli.js";
allowFixtureWrites(os.tmpdir());

const report = (last: number, total: number) => ({ last: { inputTokens: last, cachedInputTokens: 0, outputTokens: 5 }, total: { inputTokens: total, outputTokens: total / 10 }, modelContextWindow: 258400 });

/** `evidence` makes the step after the provider exits throw; `release` makes releasing the call's resource permit reject. */
async function turnWith(reports: { wait?: number; usage: unknown }[], breakFinalization: false | "evidence" | "release") {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-turn-usage-"))), oldPath = process.env.PATH;
  mkdirSync(root + "/bin"); mkdirSync(root + "/workspace");
  installFakeNativeCli(root + "/bin", "codex-cli", root);
  writeFileSync(root + "/usage.json", JSON.stringify(reports));
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  const api = createConversationApi({ root: root + "/client-v1", validateProfile: async p => p });
  const service = await runRuntimeService({ directory: root + "/runtime", handler: api.handle, onStart: api.start, onStop: api.stop });
  const executor = new ConversationExecutor(api, new NativeConversationRunner(api));
  try {
    const client = new ConversationClient(service.endpoint), ws = await client.openWorkspace(root + "/workspace");
    const c = (await createLegacyConversation(api, client, { workspaceId: ws.id, title: "usage", mode: "single", primaryParticipantIndex: 0,
      participants: [{ profileId: "direct", name: "A", profile: { toolId: "codex-cli", model: "test", reasoningEffort: "none" } }] })).conversationId;
    await client.send(ws.id, c, "go");
    await executor.tick();
    const turn = () => api.store.read(ws.id, c).turns!.at(-1)!;
    const deadline = Date.now() + 8000;
    // The running turn has stored its spend before anything withdraws it.
    while (turn().usage?.spentInputTokens === undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    const stored = turn().usage;
    // A file where the runner writes this turn's evidence makes the step after the provider exits throw, and leaves the rest of the store sound. The provider is still running here.
    if (breakFinalization === "evidence") {
      const evidence = root + "/client-v1/activity/" + ws.id + "/conversation-invocations";
      mkdirSync(evidence, { recursive: true, mode: 0o700 });
      writeFileSync(evidence + "/" + turn().id + ".json", "in the way", { mode: 0o600 });
    }
    // The permit registry is checked again before the call's permit is released: with its claims directory gone, releasing rejects instead of answering false.
    if (breakFinalization === "release") renameSync(root + "/client-v1/activity/control-permits/claims", root + "/client-v1/activity/control-permits/claims-moved");
    await executor.idle();
    return { stored, turn: turn() };
  } finally {
    // A turn that ended unknown is exactly what stop() refuses to call settled; the test still has to release everything it opened.
    try { await executor.stop(); } catch (error) { if (!(error instanceof Error) || error.message !== "WAITING_RECONCILE") throw error; }
    finally { await service.close(); process.env.PATH = oldPath; rmSync(root, { recursive: true, force: true }); }
  }
}

test("a spend stored while the turn ran is withdrawn from the final state, also when finishing the call fails", async () => {
  // 100 tokens spent and stored by the 1.2 s timer, then the thread total falls: the spend stops being measurable.
  const reports = [{ usage: report(100, 100) }, { wait: 1800, usage: report(90, 90) }];
  const normal = await turnWith(reports, false);
  assert.equal(normal.stored?.spentInputTokens, 100, "the running turn showed its spend");
  assert.equal(normal.turn.state, "succeeded");
  assert.equal(normal.turn.usage?.spentInputTokens, undefined);
  assert.equal(normal.turn.usage?.spentOutputTokens, undefined);
  assert.ok((normal.turn.usage?.inputTokens ?? 0) > 0, "the context it held is kept");

  const broken = await turnWith(reports, "evidence");
  assert.equal(broken.stored?.spentInputTokens, 100, "the running turn showed its spend");
  assert.equal(broken.turn.state, "unknown", "finishing the call failed");
  assert.equal(broken.turn.usage?.spentInputTokens, undefined, "the spend stored while it ran is gone");
  assert.equal(broken.turn.usage?.spentOutputTokens, undefined);
  assert.ok((broken.turn.usage?.inputTokens ?? 0) > 0, "the context it held is kept");
});

test("a spend stored while the turn ran is withdrawn when releasing the call's permit rejects", async () => {
  const released = await turnWith([{ usage: report(100, 100) }, { wait: 1800, usage: report(90, 90) }], "release");
  assert.equal(released.stored?.spentInputTokens, 100, "the running turn showed its spend");
  assert.equal(released.turn.state, "unknown", "the permit could not be released");
  assert.equal(released.turn.usage?.spentInputTokens, undefined, "the spend stored while it ran is gone");
  assert.equal(released.turn.usage?.spentOutputTokens, undefined);
  assert.ok((released.turn.usage?.inputTokens ?? 0) > 0, "the context it held is kept");
});
