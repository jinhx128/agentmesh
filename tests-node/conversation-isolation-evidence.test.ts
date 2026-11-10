import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acceptsIsolationEvidence } from "../packages/runtime/src/conversations/isolation-probe.js";

test("isolation evidence requires private provenance, every named observation and a fresh matching identity", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "am-isolation-evidence-")), file = path.join(root, "proof.json"), now = Date.now();
  const proof = { schemaVersion: 2, identityHash: "a".repeat(64), probedAt: new Date(now).toISOString(), verified: true,
    facts: { continuity: true, independentMember: true, newEpoch: true, automaticRulesExcluded: true, automaticMemoryPositiveControl: true, automaticMemoryExcluded: true, toolsDisabled: true, processGroupsGone: true } };
  const save = (value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  try {
    save(proof); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), true);
    save({ ...proof, schemaVersion: 1 }); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
    save(proof);
    assert.equal(acceptsIsolationEvidence(file, "b".repeat(64), now), false);
    assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now + 86400001), false);
    save({ ...proof, facts: { a: true, b: true, c: true, d: true, e: true, f: true, g: true } }); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
    save(proof); chmodSync(file, 0o644); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("positive memory control keeps hook execution disabled while retaining a reference to auth settings", async () => {
  const { positiveIsolationArguments } = await import("../packages/runtime/src/conversations/isolation-probe.js") as any;
  const { readlinkSync } = await import("node:fs");
  const root = mkdtempSync(path.join(os.tmpdir(), "am-positive-control-"));
  try {
    const authSettings = path.join(root, "auth.json"), config = path.join(root, "config");
    const { mkdirSync } = await import("node:fs"); mkdirSync(config); writeFileSync(authSettings, "{}");
    const args = positiveIsolationArguments(["-p", "--bare", "--safe-mode", "--tools", "", "--settings", authSettings], config);
    assert.equal(args.includes("--bare"), false); assert.equal(args.includes("--safe-mode"), false);
    assert.equal(readlinkSync(path.join(config, "settings.json")), authSettings);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
    assert.equal(settings.disableAllHooks, true); assert.equal(settings.autoMemoryEnabled, true);
    assert.equal(args.includes("--disable-slash-commands"), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("OpenCode evidence requires its own positive control and every scoped observation", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "am-opencode-evidence-")), file = path.join(root, "proof.json"), now = Date.now();
  const proof = { schemaVersion: 3, kind: "opencode2-instructions-v1", identityHash: "c".repeat(64), probedAt: new Date(now).toISOString(), verified: true,
    facts: { continuity: true, independentMember: true, newEpoch: true, ambientInstructionsPositiveControl: true, ambientInstructionsExcluded: true, nativeToolsDisabled: true, processGroupsGone: true } };
  const save = (value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  try {
    save(proof); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), true);
    for (const fact of Object.keys(proof.facts)) {
      save({ ...proof, facts: { ...proof.facts, [fact]: false } }); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false, fact);
    }
    for (const invalid of [{ ...proof, kind: "claude" }, { ...proof, facts: { ...proof.facts, unknown: true } }, { ...proof, verified: false }]) {
      save(invalid); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
    }
    save(proof); assert.equal(acceptsIsolationEvidence(file, "d".repeat(64), now), false);
    assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now + 86400001), false);
    assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now - 1), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Codex evidence requires its own positive control and every scoped observation", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "am-codex-evidence-")), file = path.join(root, "proof.json"), now = Date.now();
  const proof = { schemaVersion: 4, kind: "codex-context-v1", identityHash: "c".repeat(64), probedAt: new Date(now).toISOString(), verified: true,
    facts: { continuity: true, independentMember: true, newEpoch: true, ambientInstructionsPositiveControl: true, ambientInstructionsExcluded: true, nativeToolsDisabled: true, processGroupsGone: true } };
  const save = (value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  try {
    save(proof); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), true);
    for (const fact of Object.keys(proof.facts)) {
      save({ ...proof, facts: { ...proof.facts, [fact]: false } }); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false, fact);
    }
    for (const invalid of [{ ...proof, kind: "claude" }, { ...proof, facts: { ...proof.facts, unknown: true } }, { ...proof, verified: false }]) {
      save(invalid); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
    }
    save(proof); assert.equal(acceptsIsolationEvidence(file, "d".repeat(64), now), false);
    assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now + 86400001), false);
    assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now - 1), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
