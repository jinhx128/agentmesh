import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RoomMemberSessionStore } from "../packages/runtime/src/rooms/member-session.js";
import { readDirectoryIdentity } from "../packages/runtime/src/workspaces/identity.js";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import type { Conversation } from "@agentmesh/core";
import { attachOwnedCodexRollout, hasOrdinaryCodexHistory, ownedCodexRollout, verifyOriginalCodex } from "../packages/runtime/src/conversations/codex-thread-continuity.js";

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

test("a rejected reply retains the original Codex history only for the verified attempt", () => {
  const first = { id: "first", messageId: "seed", participantId: "member", channel: "control", epoch: 1,
    profileHash: "same", profile: { toolId: "codex-cli", model: "fixture", reasoningEffort: "none" },
    configRevision: 1, workItemId: null, state: "failed" } as const;
  const next = { ...first, id: "next", messageId: "follow-up", permissionMode: "read-only", state: "starting" } as const;
  const recognizes = (attemptId: string, code: string) => {
    const value = { participants: [{ id: first.participantId }], turns: [first, next],
      transport: { messages: [{ id: first.messageId, attempts: [{ id: attemptId, code }] }] } } as Conversation;
    return hasOrdinaryCodexHistory(value, next);
  };
  assert.equal(recognizes(first.id, "PROVIDER_PROTOCOL_INVALID"), false);
  assert.equal(recognizes("different-attempt", "PROVIDER_RESPONSE_INVALID"), false);
  assert.equal(recognizes(first.id, "PROVIDER_RESPONSE_INVALID"), true);
});

test("a legacy Codex rollout with a configured but missing credential cannot authorize a storage switch", async t => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "codex-legacy-route-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"), home = path.join(root, "home"), records = path.join(root, "records");
  for (const dir of [bin, home, records]) mkdirSync(dir, { mode: 0o700 });
  const store = new RoomMemberSessionStore(root, { directory: records });
  const binding = await store.open("room", "member.control.1", "codex-cli", false);
  const { cwd, sessionId } = binding;
  const day = path.join(home, "sessions", "2026", "01", "02"), rollout = path.join(day, `rollout-2026-01-02T01-02-03-${sessionId}.jsonl`);
  mkdirSync(day, { recursive: true });
  writeFileSync(rollout, JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } }) + "\n", { mode: 0o600 });
  writeFileSync(path.join(bin, "codex"), `#!${process.execPath}
if (process.argv.includes('--version')) console.log('codex-cli 0.167.0');
else if (process.argv.includes('--help')) console.log('app-server exec resume --json --sandbox --skip-git-repo-check --ephemeral --ignore-rules');
else require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method}=JSON.parse(line); if (!id) return;
  const result=method==='initialize'?{}:method==='thread/read'?{thread:{id:${JSON.stringify(sessionId)},cwd:process.cwd(),modelProvider:'local',path:${JSON.stringify(rollout)}}}:
    {config:{model_provider:'local',model_providers:{local:{base_url:'http://localhost:8000/v1',requires_openai_auth:false,env_key:'AM_TEST_MISSING_CREDENTIAL'}}}};
  console.log(JSON.stringify({id,result}));
});`, { mode: 0o700 });
  const env = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME, AM_TEST_MISSING_CREDENTIAL: process.env.AM_TEST_MISSING_CREDENTIAL };
  t.after(() => { for (const [key, val] of Object.entries(env)) { if (val === undefined) delete process.env[key]; else process.env[key] = val; } });
  process.env.PATH = bin + path.delimiter + env.PATH;
  process.env.CODEX_HOME = home;
  delete process.env.AM_TEST_MISSING_CREDENTIAL;
  const profile = { toolId: "codex-cli", model: "fixture", reasoningEffort: "none" }, provider = await prepareConversationProvider(profile);
  const claim = await store.claim(binding, "first", provider.identityHash);
  await store.settle(claim, "ready");
  const identity = readDirectoryIdentity(cwd), turn = { participantId: "member", epoch: 1, profileHash: "profile", messageId: "next" } as NonNullable<Conversation["turns"]>[number];
  const conversation = { id: "room", providerSessionBindings: [{ participantId: "member", epoch: 1, channel: "control", profileHash: "profile",
    cwdPath: cwd, cwdDev: identity.dev, cwdIno: identity.ino, cwdVolumeId: identity.volumeId, cwdBirthtimeMs: identity.birthtimeMs }] } as Conversation;
  const verify = () => verifyOriginalCodex(store, conversation, turn, "member.control.1", profile, "b".repeat(64), "read-only");
  await assert.rejects(verify(), { code: "NATIVE_BINDING_CONFIG_CHANGED" });
  process.env.AM_TEST_MISSING_CREDENTIAL = "[REDACTED]";
  await assert.rejects(verify(), { code: "NATIVE_BINDING_CONFIG_CHANGED" });
  process.env.AM_TEST_MISSING_CREDENTIAL = "fixture-only";
  const restored = await verify();
  assert.equal(restored.sessionId, sessionId);
  assert.ok(restored.native.proof);
});
