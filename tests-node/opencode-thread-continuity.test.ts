import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { ensureOpenCodeThreadContinuity } from "../packages/runtime/src/conversations/opencode-thread-continuity.js";
import { openCode2IsolatedEnvironment } from "../packages/runtime/src/conversations/opencode2.js";
import { boundedProviderLaunch } from "../packages/runtime/src/conversations/native-boundary.js";

const execute = promisify(execFile);
const binary = (process.env.PATH ?? "").split(path.delimiter).map(p => path.join(p, "opencode")).find(p => existsSync(p));

test("OpenCode rejects a non-native ID before accessing either store", async () => {
  await assert.rejects(ensureOpenCodeThreadContinuity({ sessionId: "../other", command: "", cwd: process.cwd(), state: "", sourceEnv: {}, boundedEnv: {}, allowImport: true }), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
});

test("OpenCode 2.2.6 imports the original history and keeps private continuations across standalone restarts", { skip: process.platform !== "darwin" || !binary }, async t => {
  if ((await execute(binary!, ["--version"])).stdout.trim() !== "opencode v2.2.6") return t.skip("requires OpenCode 2.2.6");
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-open-continuity-")));
  const cwd = path.join(root, "cwd"), state = path.join(root, "member"), source = path.join(root, "source");
  for (const dir of [cwd, state, source]) mkdirSync(dir, { mode: 0o700 });
  const requests: Array<Array<{ role: string; content: string }>> = [];
  const server = http.createServer(async (req, res) => {
    let text = ""; for await (const bytes of req) text += bytes;
    const { messages } = JSON.parse(text); requests.push(messages);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "synthetic answer" }, null], [{}, "stop"]]) {
      res.write(`data: ${JSON.stringify({ id: "synthetic", model: "test", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const env = { PATH: "/usr/bin:/bin", ...openCode2IsolatedEnvironment,
      HOME: source, XDG_DATA_HOME: path.join(source, "data"), XDG_STATE_HOME: path.join(source, "state"), XDG_CACHE_HOME: path.join(source, "cache"),
      XDG_CONFIG_HOME: path.join(source, "config"), TMPDIR: source,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...JSON.parse(openCode2IsolatedEnvironment.OPENCODE_CONFIG_CONTENT),
        provider: { synthetic: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "synthetic" }, models: { test: { name: "test" } } } } }),
    };
    const invoke = async (args: string[], bounded = false) => {
      const launch = bounded ? boundedProviderLaunch({ toolId: "opencode-cli", contract: "opencode-instructions-2.2.6-v1", command: binary!, args, cwd, state, env,
        sourceEnv: { OPENCODE_CONFIG: path.join(source, "unused") } }) : { command: binary!, args, env };
      return (await execute(launch.command, launch.args, { cwd, env: launch.env, timeout: 20000, maxBuffer: 1024 * 1024 })).stdout;
    };
    const run = ["run", "--standalone", "--format", "json", "--archived", "--title", "Synthetic", "--agent", "agentmesh", "--model", "synthetic/test"];
    const session = (output: string) => JSON.parse(output.trim().split("\n")[0]).sessionID as string;
    const id = session(await invoke([...run, "synthetic first turn"]));
    const unrelated = session(await invoke([...run, "unrelated synthetic member"]));
    const input = { cwd, state, sessionId: id, command: binary!, sourceEnv: env, boundedEnv: env, allowImport: true };
    const read = async (bounded: boolean) => JSON.parse(await invoke(["session", "export", "--standalone", id], bounded));
    const first = await read(false);
    await assert.rejects(ensureOpenCodeThreadContinuity({ ...input, sessionId: "ses_syntheticabsent" }), { code: "NATIVE_RESUME_CHECK_UNAVAILABLE" });
    await assert.rejects(ensureOpenCodeThreadContinuity({ ...input, cwd: source }), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
    const { DatabaseSync } = await import("node:sqlite");
    const shared = new DatabaseSync(path.join(env.XDG_DATA_HOME, "opencode/opencode.db"));
    let writes = 0;
    const writer = setInterval(() => shared.prepare("UPDATE session_v2 SET title = ? WHERE id = ?").run(`synthetic concurrent ${++writes}`, unrelated), 30);
    try { await ensureOpenCodeThreadContinuity(input); } finally { clearInterval(writer); shared.close(); }
    assert.ok(writes > 0);
    assert.deepEqual((await read(true)).messages, first.messages);
    await assert.rejects(invoke(["api", "--standalone", "GET", `/api/session/${unrelated}`], true), { code: 1 });
    assert.equal(session(await invoke([...run, "--session", id, "synthetic second turn"], true)), id);
    assert.ok(requests.some(req => ["synthetic first turn", "synthetic answer", "synthetic second turn"].every(text => req.some(m => m.content === text))));
    const second = await read(true);
    await ensureOpenCodeThreadContinuity({ ...input, allowImport: false });
    assert.deepEqual((await read(true)).messages, second.messages);
    assert.deepEqual((await read(false)).messages, first.messages);
    const targetDb = path.join(state, "home/.local/share/opencode/opencode.db");
    const damaged = new DatabaseSync(targetDb);
    damaged.prepare("UPDATE session_message SET data = json_set(data, '$.text', 'changed') WHERE id = ?").run(first.messages.find((m: { type: string }) => m.type === "user").id);
    damaged.close();
    await assert.rejects(ensureOpenCodeThreadContinuity(input), { code: "NATIVE_BINDING_IDENTITY_CHANGED" });
    for (const ext of ["", "-wal", "-shm"]) rmSync(targetDb + ext, { force: true });
    await assert.rejects(ensureOpenCodeThreadContinuity(input), { code: "NATIVE_RESUME_CHECK_UNAVAILABLE" });
    await assert.rejects(invoke(["api", "--standalone", "GET", `/api/session/${id}`], true), { code: 1 });
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); }
});
