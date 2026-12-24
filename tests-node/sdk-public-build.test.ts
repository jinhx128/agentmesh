import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("standalone SDK declarations do not depend on the private core package", () => {
  const out = mkdtempSync(path.join(os.tmpdir(), "agentmesh-sdk-public-"));
  test.after(() => rmSync(out, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [path.join(process.cwd(), "scripts/build-sdk.mjs"), "--out", out], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  for (const file of ["public.d.ts", "client.d.ts", "discovery.d.ts"]) {
    const declaration = readFileSync(path.join(out, "dist", file), "utf8");
    assert.doesNotMatch(declaration, /@agentmesh\/core/, file);
  }
});
