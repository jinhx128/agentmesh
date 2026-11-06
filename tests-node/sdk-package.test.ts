import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createConversationApi } from "../packages/runtime/src/conversations/api.js";
import { runRuntimeService } from "../packages/runtime/src/service/server.js";

test("SDK tarball installs alone with JS/types, private discovery and real HTTP/SSE", async () => {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-sdk-pack-")));
  const project = path.join(root, "consumer"), workspace = path.join(root, "workspace"), directory = path.join(root, "runtime");
  mkdirSync(project); mkdirSync(workspace);
  let service: Awaited<ReturnType<typeof runRuntimeService>> | undefined;
  try {
    const build = spawnSync(process.execPath, ["scripts/build-sdk.mjs", "--out", path.join(root, "sdk")], { cwd: process.cwd(), encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    const manifest = JSON.parse(readFileSync(path.join(root, "sdk/package.json"), "utf8"));
    assert.equal(manifest.name, "@jinhx128/agentmesh-sdk"); assert.equal(manifest.private, undefined);
    assert.deepEqual(manifest.dependencies ?? {}, {});
    const pack = spawnSync("npm", ["pack", "--json", "--pack-destination", root], { cwd: path.join(root, "sdk"), encoding: "utf8" });
    assert.equal(pack.status, 0, pack.stderr);
    const tarball = JSON.parse(pack.stdout)[0].filename;
    writeFileSync(path.join(project, "package.json"), '{"type":"module","private":true}');
    const install = spawnSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", path.join(root, tarball)], { cwd: project, encoding: "utf8" });
    assert.equal(install.status, 0, install.stderr);
    const module = await import(pathToFileURL(path.join(project, "node_modules/@jinhx128/agentmesh-sdk/dist/public.js")).href);
    await assert.rejects(module.discoverService({ directory }), /SERVICE_NOT_RUNNING/);
    const api = createConversationApi({ root: path.join(root, "client-v1") });
    service = await runRuntimeService({ directory, handler: api.handle, onStop: api.stop });
    const client = await module.discoverService({ directory, scope: "service" });
    const w = await client.openWorkspace(workspace);
    const c = await client.create({ workspaceId: w.id, title: "SDK", mode: "single", primaryParticipantIndex: 0, participants: [{ profileId: "claude", name: "A", responsibility: "执行" }] });
    await client.send(w.id, c.conversationId, "tarball message", "tarball-send");
    const stream = client.streamEvents(w.id, c.conversationId, 1);
    assert.equal((await stream.next()).value.kind, "message.accepted"); await stream.return();
    const reader = await module.discoverService({ directory });
    await assert.rejects(reader.send(w.id, c.conversationId, "read cannot write"), /403/);
    writeFileSync(path.join(project, "index.ts"), 'import { ConversationClient, type Receipt } from "@jinhx128/agentmesh-sdk";\ndeclare const c: ConversationClient;\nconst receipt: Promise<Receipt> = c.send("workspace", "conversation", "text", "request");\nvoid receipt;\n');
    const types = spawnSync(process.execPath, [path.join(process.cwd(), "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--module", "nodenext", "--target", "es2022", "--skipLibCheck", "index.ts"], { cwd: project, encoding: "utf8" });
    assert.equal(types.status, 0, types.stdout + types.stderr);
  } finally { await service?.close(); rmSync(root, { recursive: true, force: true }); }
});
