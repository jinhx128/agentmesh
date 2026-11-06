import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acceptsIsolationEvidence } from "../packages/runtime/src/conversations/isolation-probe.js";

test("isolation evidence requires private provenance, every named observation and a fresh matching identity", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "am-isolation-evidence-")), file = path.join(root, "proof.json"), now = Date.now();
  const proof = { schemaVersion: 1, identityHash: "a".repeat(64), probedAt: new Date(now).toISOString(), verified: true,
    facts: { continuity: true, independentMember: true, newEpoch: true, automaticMemoryPositiveControl: true, automaticMemoryExcluded: true, toolsDisabled: true, processGroupsGone: true } };
  const save = (value: unknown) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  try {
    save(proof); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), true);
    assert.equal(acceptsIsolationEvidence(file, "b".repeat(64), now), false);
    assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now + 86400001), false);
    save({ ...proof, facts: { a: true, b: true, c: true, d: true, e: true, f: true, g: true } }); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
    save(proof); chmodSync(file, 0o644); assert.equal(acceptsIsolationEvidence(file, proof.identityHash, now), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
