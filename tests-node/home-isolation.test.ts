import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agentMeshConfigPath, agentMeshDataPath, agentMeshHome } from "../packages/runtime/src/home.js";
import { InvocationResourcePermits } from "../packages/runtime/src/invocations/resource-permits.js";
import { assertNoLegacyWriters } from "../packages/runtime/src/invocations/legacy-writers.js";
import { runtimeDirectory } from "../packages/runtime/src/service/storage.js";
import { workspaceRegistryPath } from "../packages/runtime/src/workspaces/registry.js";

test("AGENTMESH_HOME isolates runtime, registry, permits and legacy-writer scans", async (t) => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-home-isolation-")));
  const previous = process.env.AGENTMESH_HOME, previousRuntime = process.env.AGENTMESH_RUNTIME_DIRECTORY;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTMESH_HOME; else process.env.AGENTMESH_HOME = previous;
    if (previousRuntime === undefined) delete process.env.AGENTMESH_RUNTIME_DIRECTORY; else process.env.AGENTMESH_RUNTIME_DIRECTORY = previousRuntime;
    rmSync(root, { recursive: true, force: true });
  });
  delete process.env.AGENTMESH_RUNTIME_DIRECTORY;
  process.env.AGENTMESH_HOME = root;

  assert.equal(agentMeshHome(), root);
  assert.equal(runtimeDirectory(undefined, true), path.join(root, ".local", "share", "agentmesh", "runtime-v1"));
  assert.equal(workspaceRegistryPath(), agentMeshConfigPath("workspaces.json"));
  assert.deepEqual([agentMeshDataPath("a"), agentMeshConfigPath("b")], [
    path.join(root, ".local", "share", "agentmesh", "a"),
    path.join(root, ".config", "agentmesh", "b"),
  ]);
  const permits = new InvocationResourcePermits();
  assert.equal(permits.directory, path.join(root, ".local", "share", "agentmesh", "invocation-permits"));
  assert.equal(statSync(permits.directory).mode & 0o777, 0o700);
  await assert.doesNotReject(assertNoLegacyWriters({ workspace: root }));
  const explicitRuntime = path.join(root, "explicit-runtime");
  assert.equal(runtimeDirectory(explicitRuntime, true), explicitRuntime);
  delete process.env.AGENTMESH_HOME;
  assert.equal(agentMeshHome(), realpathSync(os.homedir()));
  process.env.AGENTMESH_HOME = "relative-state-home";
  assert.throws(() => agentMeshHome(), /absolute path/);
  process.env.AGENTMESH_HOME = "   ";
  assert.throws(() => agentMeshHome(), /must not be empty/);
});
