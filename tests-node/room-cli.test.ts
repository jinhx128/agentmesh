import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("every removed rooms operation exits 2 without reading, migrating or changing old data", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "removed-rooms-"));
  const directory = path.join(root, ".agentmesh", "rooms"); mkdirSync(directory, { recursive: true });
  const old = path.join(directory, "old.json"); writeFileSync(old, "old private marker\n");
  try {
    for (const operation of ["list", "show", "history", "command", "member-command"]) {
      const result = spawnSync(process.execPath, [path.resolve("dist-node/packages/cli/src/cli.js"), "rooms", operation, "--token", "PRIVATE_MARKER"], {
        cwd: root, env: { ...process.env, AGENTMESH_ROOM_URL: "http://127.0.0.1:1", AGENTMESH_ROOM_TOKEN: "PRIVATE_MARKER" }, encoding: "utf8",
      });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /REMOVED_COMMAND.*agentmesh conversations/);
      assert.equal((result.stdout + result.stderr).includes("PRIVATE_MARKER"), false);
      assert.equal(readFileSync(old, "utf8"), "old private marker\n");
      assert.deepEqual(readdirSync(directory), ["old.json"]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
