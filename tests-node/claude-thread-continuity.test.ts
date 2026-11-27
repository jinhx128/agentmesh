import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ROOM_CLAUDE_ARGS } from "../packages/runtime/src/adapters/room-capabilities.js";
import { boundedProviderLaunch } from "../packages/runtime/src/conversations/native-boundary.js";
import { attachOriginalClaudeSession } from "../packages/runtime/src/conversations/claude-thread-continuity.js";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "claude-continuity-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "member.cwd"), state = path.join(root, "state"), home = path.join(root, "home");
  const project = path.join("projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const config = path.join(home, ".claude"), sourceDir = path.join(config, project), boundedDir = path.join(state, "claude", project);
  for (const dir of [cwd, state, sourceDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = randomUUID(), name = `${id}.jsonl`, source = path.join(sourceDir, name), destination = path.join(boundedDir, name);
  const row = (extra = {}) => JSON.stringify({ type: "user", cwd, sessionId: id, uuid: randomUUID(), message: { role: "user", content: "hello" }, ...extra }) + "\n";
  const original = JSON.stringify({ type: "queue-operation", sessionId: id }) + "\n" + row();
  writeFileSync(source, original, { mode: 0o600 });
  const attach = () => attachOriginalClaudeSession(state, { HOME: home }, cwd, id);
  return { cwd, state, sourceDir, boundedDir, source, destination, original, row, attach, config, id, name };
}

const mismatch = { code: "NATIVE_BINDING_IDENTITY_CHANGED" };

test("only the bound Claude transcript enters the member's store and its newer turns survive repeat attachment", t => {
  const f = fixture(t);
  writeFileSync(path.join(f.sourceDir, `${randomUUID()}.jsonl`), "another session");
  mkdirSync(path.join(f.sourceDir, "memory"));
  writeFileSync(path.join(f.sourceDir, "memory", "MEMORY.md"), "another memory");
  f.attach();
  assert.deepEqual(readdirSync(f.boundedDir), [f.name]);
  assert.equal(readFileSync(f.destination, "utf8"), f.original);
  const newer = f.row(); appendFileSync(f.destination, newer);
  f.attach();
  assert.equal(readFileSync(f.destination, "utf8"), f.original + newer);
  assert.equal(readFileSync(f.source, "utf8"), f.original);
  appendFileSync(f.source, f.row());
  assert.throws(f.attach, mismatch);
  assert.equal(readFileSync(f.destination, "utf8"), f.original + newer);
});

test("a misleading project filename, wrong ID later in JSONL, or unfinished transcript cannot prove ownership", t => {
  const f = fixture(t);
  for (const invalid of [f.row({ cwd: f.cwd.replace(".", "-") }), f.original + f.row({ sessionId: randomUUID() }),
    JSON.stringify({ type: "queue-operation", sessionId: f.id }) + "\n", f.original + "{", f.original + f.row({ isSidechain: true })]) {
    writeFileSync(f.source, invalid);
    assert.throws(f.attach, mismatch);
    assert.equal(existsSync(f.destination), false);
  }
});

test("oversized Claude transcripts fail before they can be imported", t => {
  const f = fixture(t);
  truncateSync(f.source, 32 * 1024 * 1024 + 1);
  assert.throws(f.attach, { code: "NATIVE_RESUME_CHECK_UNAVAILABLE" });
  assert.equal(existsSync(f.destination), false);
});

test("linked or conflicting histories are never attached or replaced", t => {
  const f = fixture(t), elsewhere = path.join(f.state, "elsewhere");
  writeFileSync(elsewhere, f.original, { mode: 0o600 }); unlinkSync(f.source);
  symlinkSync(elsewhere, f.source); assert.throws(f.attach, mismatch); unlinkSync(f.source);
  linkSync(elsewhere, f.source); assert.throws(f.attach, mismatch); unlinkSync(f.source);
  writeFileSync(f.source, f.original, { mode: 0o600 });
  mkdirSync(f.boundedDir, { recursive: true, mode: 0o700 });
  writeFileSync(f.destination, f.row(), { mode: 0o600 }); const conflict = readFileSync(f.destination);
  assert.throws(f.attach, mismatch); assert.deepEqual(readFileSync(f.destination), conflict);
  unlinkSync(f.destination); symlinkSync(elsewhere, f.destination);
  assert.throws(f.attach, mismatch); assert.equal(readFileSync(elsewhere, "utf8"), f.original);
});

test("an already bounded transcript can resume without the ordinary config", t => {
  const f = fixture(t); f.attach(); rmSync(f.config, { recursive: true }); f.attach();
  attachOriginalClaudeSession(f.state, { CLAUDE_CONFIG_DIR: path.join(f.state, "claude") }, f.cwd, f.id);
  assert.equal(readFileSync(f.destination, "utf8"), f.original);
});

// Opt in with the installed 2.1.319 binary. All three invocations use synthetic credentials and a loopback model.
const nativeCli = process.env.AGENTMESH_CLAUDE_CONTINUITY_CLI;
test("real bounded Claude replays the original turn to the model using the same ID", { skip: !nativeCli || process.platform !== "darwin", timeout: 90_000 }, async t => {
  const f = fixture(t);
  const cwd = path.join(f.cwd, "long.project_".repeat(15));
  mkdirSync(cwd);
  const secret = randomUUID(), question = "What was my code?";
  const requests: Array<{ priorCode: boolean; currentQuestion: boolean; turns: number }> = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}'); return;
    }
    const { messages } = JSON.parse(body);
    const currentQuestion = JSON.stringify(messages.at(-1)).includes(question);
    const priorCode = JSON.stringify(messages.slice(0, -1)).includes(secret);
    requests.push({ priorCode, currentQuestion, turns: messages.length });
    const message = { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 60, output_tokens: 0 } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = (type: string, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event("message_start", { message });
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: currentQuestion ? (priorCode ? secret : "UNKNOWN") : "ACK" } });
    event("content_block_stop", { index: 0 }); event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } });
    event("message_stop"); res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = server.address(); assert.ok(endpoint && typeof endpoint === "object");
  const command = realpathSync(nativeCli!);
  const env = { HOME: path.dirname(f.config), PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: f.config, ANTHROPIC_API_KEY: "synthetic-local-only",
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${endpoint.port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1" };
  const run = (resume: boolean, prompt: string) => {
    const args: string[] = ROOM_CLAUDE_ARGS.filter(a => a !== "--no-session-persistence");
    args.push("--model", "claude-sonnet-4-6", resume ? "--resume" : "--session-id", f.id, prompt);
    const launch = resume ? boundedProviderLaunch({ toolId: "claude-code-cli", contract: "claude-safe-mode-2.1.319-v1", command, args, cwd, state: f.state, env }) : { command, args, env };
    return new Promise<{ exit: number | string; stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(launch.command, launch.args, { env: launch.env, cwd, timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") reject(err);
        else resolve({ exit: err?.code ?? 0, stdout, stderr });
      });
      child.stdin?.end();
    });
  };
  const result = (stdout: string) => stdout.trim().split("\n").map(line => JSON.parse(line)).find(row => row.type === "result");
  const first = await run(false, `Remember this code: ${secret}`);
  assert.equal(first.exit, 0, first.stderr); assert.equal(result(first.stdout).session_id, f.id);
  const missing = await run(true, question);
  assert.notEqual(missing.exit, 0); assert.match(missing.stderr, /No conversation found/);
  assert.equal(requests.length, 1);
  attachOriginalClaudeSession(f.state, env, cwd, f.id);
  const next = await run(true, question);
  assert.equal(next.exit, 0, next.stderr); assert.equal(result(next.stdout).session_id, f.id); assert.equal(result(next.stdout).result, secret);
  assert.deepEqual(requests.at(-1), { priorCode: true, currentQuestion: true, turns: 3 });
  attachOriginalClaudeSession(f.state, env, cwd, f.id);
});
