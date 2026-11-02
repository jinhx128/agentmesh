import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("Studio boundary recognizes type-only contracts after other imports and rejects runtime package access", t => {
  const root = mkdtempSync(path.join(tmpdir(), "studio-boundary-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "packages")); mkdirSync(path.join(root, "apps/studio-web/src"), { recursive: true });
  const file = path.join(root, "apps/studio-web/src/example.ts"), script = path.resolve("scripts/check-boundaries.mjs");
  const run = (source: string) => { writeFileSync(file, source); return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" }); };
  const core = ["@agentmesh", "core"].join("/"), runtime = ["@agentmesh", "runtime"].join("/");
  const allowed = run(`import { Text } from "@mantine/core";\nimport type { RoomState } from "${core}";`);
  assert.equal(allowed.status, 0, allowed.stderr);
  for (const source of [`import { RoomStateSchema } from "${core}";`, `import type { RoomStore } from "${runtime}";`, `const runtime = import("${runtime}");`]) {
    assert.equal(run(source).status, 1, source);
  }
});
