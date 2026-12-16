import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RoomMemberSessionStore } from "../packages/runtime/src/member-sessions/member-session.js";
import { deliveryReceiptBinding } from "../packages/runtime/src/member-sessions/delivery-receipt.js";

const short = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const file = "/s/settings.json";

/** A route with one settings file whose routing keys are detailed, and a file-level hash that
 * changes on every rewrite (as a real change of key order or values would). */
function route(options: { token?: string; base?: string; model?: string; file?: string; tool?: string } = {}) {
  const token = options.token ?? "t1", base = options.base ?? "https://a", model = options.model ?? "m";
  const details = { [`file:${file}#env.ANTHROPIC_AUTH_TOKEN`]: short(token), [`file:${file}#env.ANTHROPIC_BASE_URL`]: short(base) };
  const parts = Object.fromEntries(Object.entries({ tool: short(options.tool ?? "claude-code-cli"), model: short(model),
    [`file:${file}`]: short(options.file ?? [base, token]) }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { hash: createHash("sha256").update(JSON.stringify({ schema: "route-v1", parts })).digest("hex"), parts, details };
}

test("credentials and key order continue the session; a new address needs the conversation's switch", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-route-continuation-"))), workspace = path.join(root, "workspace");
  mkdirSync(workspace); mkdirSync(path.join(root, "sessions"), { mode: 0o700 });
  const store = new RoomMemberSessionStore(workspace, { directory: path.join(root, "sessions") });
  try {
    let binding = await store.open("c", "a.control.1", "claude-code-cli", false);
    const first = route();
    let claim = await store.claim(binding, "turn1", first);
    assert.equal(claim.rebound, undefined);
    await store.settle(claim, "ready");
    const receipt = { schemaVersion: 4, bindingHash: deliveryReceiptBinding({ key: binding.key, epoch: 1, sessionId: binding.sessionId, configHash: first.hash }),
      messageIds: ["m1"], materialHashes: [], lastTurnId: "turn1" };
    const receiptFile = path.join(binding.directory, "context-delivery.json");
    writeFileSync(receiptFile, JSON.stringify(receipt));

    // A rotated token at the same address keeps the session and its delivery receipt.
    binding = await store.open("c", "a.control.1", "claude-code-cli", true);
    const rotated = route({ token: "t2" });
    claim = await store.claim(binding, "turn2", rotated);
    assert.equal(claim.mode, "resume");
    assert.equal(claim.rebound, true);
    assert.deepEqual(claim.changed, [`配置文件 settings.json · env.ANTHROPIC_AUTH_TOKEN`]);
    assert.equal(JSON.parse(readFileSync(receiptFile, "utf8")).bindingHash,
      deliveryReceiptBinding({ key: binding.key, epoch: 1, sessionId: binding.sessionId, configHash: rotated.hash }));
    await store.settle(claim, "ready");

    // Key order only: the file-level hash differs, every routing key is identical.
    binding = await store.open("c", "a.control.1", "claude-code-cli", true);
    const reordered = route({ token: "t2", file: "reordered" });
    claim = await store.claim(binding, "turn3", reordered);
    assert.equal(claim.rebound, true);
    assert.deepEqual(claim.changed, []);
    await store.settle(claim, "ready");

    // A different service address is refused until the conversation chooses to continue.
    binding = await store.open("c", "a.control.1", "claude-code-cli", true);
    const moved = route({ token: "t2", base: "https://b" });
    await assert.rejects(store.claim(binding, "turn4", moved), (error: any) => {
      assert.equal(error.code, "NATIVE_BINDING_CONFIG_CHANGED");
      assert.ok(error.bindingChanges.includes("配置文件 settings.json · env.ANTHROPIC_BASE_URL"));
      return true;
    });
    assert.equal(store.inspectConfig("c", "a.control.1", "claude-code-cli", moved, "safe").accepted, false);
    assert.equal(store.inspectConfig("c", "a.control.1", "claude-code-cli", moved, "all").accepted, true);
    claim = await store.claim(binding, "turn4", moved, "all");
    assert.equal(claim.rebound, true);
    await store.settle(claim, "ready");

    // A bound record without per-key details falls back to the file-level part: no safe continuation.
    binding = await store.open("c", "a.control.1", "claude-code-cli", true);
    unlinkSync(path.join(binding.directory, "route-detail.json"));
    await assert.rejects(store.claim(binding, "turn5", route({ token: "t3", base: "https://b" })), { code: "NATIVE_BINDING_CONFIG_CHANGED" });
    // Even with the switch on, the tool itself may never change under a resumed session.
    await assert.rejects(store.claim(binding, "turn5", route({ token: "t2", base: "https://b", tool: "codex-cli" }), "all"), { code: "NATIVE_BINDING_CONFIG_CHANGED" });
    await store.settle(await store.claim(binding, "turn5", route({ token: "t2", base: "https://b" })), "ready");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
