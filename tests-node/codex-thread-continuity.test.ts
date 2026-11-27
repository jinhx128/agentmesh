import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { attachOwnedCodexRollout, ownedCodexRollout } from "../packages/runtime/src/conversations/codex-thread-continuity.js";

test("only the member's verified rollout is attached, and conflicting files are preserved", t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-continuity-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "source"), member = path.join(root, "member"), other = path.join(root, "other");
  const day = path.join("sessions", "2026", "01", "02");
  mkdirSync(path.join(home, day), { recursive: true }); mkdirSync(member); mkdirSync(other);
  const id = randomUUID(), name = `rollout-2026-01-02T01-02-03-${id}.jsonl`, file = path.join(home, day, name);
  const header = JSON.stringify({ type: "session_meta", payload: { id, cwd: member } }) + "\n";
  writeFileSync(file, header, { mode: 0o600 });
  assert.throws(() => ownedCodexRollout(home, file, randomUUID(), member), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
  assert.throws(() => ownedCodexRollout(home, file, id, other), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
  const verified = ownedCodexRollout(home, file, id, member);
  attachOwnedCodexRollout(member, verified); attachOwnedCodexRollout(member, verified);
  assert.throws(() => attachOwnedCodexRollout(other, verified), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
  const conflict = path.join(other, "codex-home", day, name);
  writeFileSync(conflict, "independent");
  assert.throws(() => attachOwnedCodexRollout(other, verified), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
  assert.equal(readFileSync(conflict, "utf8"), "independent"); assert.equal(readFileSync(file, "utf8"), header);
});
