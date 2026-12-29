import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as tools from "../packages/runtime/src/conversations/tools.js";
import { validateConversationProfile } from "../packages/runtime/src/conversations/profile-validation.js";
import { memberReasoningEfforts } from "../apps/studio-web/src/features/workspaces/model.js";

function discover(toolId: string, models: string[], output: unknown, status = 0) {
  const read = (tools as any).conversationReasoningEfforts;
  assert.equal(typeof read, "function");
  return read(toolId, "/fixture/tool", models, (args: string[]) => ({ status, stdout: args[0] === "--version" ? "opencode v2.2.6" : typeof output === "string" ? output : JSON.stringify(output) })).modelReasoningEfforts;
}

test("failed OpenCode reasoning metadata is distinguished from a model without variants", () => {
  const read = tools.conversationReasoningEfforts as any;
  const failed = read("opencode-cli", "/fixture/tool", ["p/a"], (args: string[]) => ({ status: args[0] === "--version" ? 0 : 1, stdout: args[0] === "--version" ? "opencode v2.2.6" : "" }));
  assert.match(failed.diagnostic ?? "", /强度.*读取失败.*刷新/);
});

test("Codex reasoning comes from each visible model instead of a fixed tool-wide list", () => {
  const value = discover("codex-cli", ["new", "old", "custom"], { models: [
    { slug: "new", supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }, { effort: "low" }] },
    { slug: "old", supported_reasoning_levels: [{ effort: "high" }] },
    { slug: "custom", visibility: "hide", supported_reasoning_levels: [{ effort: "max" }] },
  ] });
  assert.deepEqual(value, { new: ["none", "low", "ultra"], old: ["none", "high"], custom: ["none"] });
});

test("OpenCode 2 reads enabled provider/model variants and preserves native xhigh", () => {
  const value = discover("opencode-cli", ["p/a", "q/a", "p/b"], { data: [
    { providerID: "p", id: "a", enabled: true, variants: [{ id: "xhigh" }, { id: "max" }, { id: "custom-budget" }, { id: "bad#id" }] },
    { providerID: "q", id: "a", enabled: true, variants: [{ id: "low" }] },
    { providerID: "p", id: "b", enabled: false, variants: [{ id: "high" }] },
  ] });
  assert.deepEqual(value, { "p/a": ["none", "xhigh", "max", "custom-budget"], "q/a": ["none", "low"], "p/b": ["none"] });
});

test("OpenCode activates a transient probe session when a fresh service has no catalog", () => {
  const calls: string[][] = [];
  let reads = 0;
  const value = (tools.conversationReasoningEfforts as any)("opencode-cli", "/fixture/tool", ["p/a"], (args: string[]) => {
    calls.push(args);
    if (args[0] === "--version") return { status: 0, stdout: "opencode v2.4.2" };
    if (args[0] === "api" && args[1] === "GET") {
      reads++;
      return { status: 0, stdout: JSON.stringify(reads === 1 ? { data: [] } : { data: [{ providerID: "p", id: "a", enabled: true, variants: [{ id: "high" }] }] }) };
    }
    if (args[0] === "api" && args[1] === "POST") return { status: 0, stdout: JSON.stringify({ data: { id: "ses_probe" } }) };
    return { status: 0, stdout: "" };
  }).modelReasoningEfforts;
  assert.deepEqual(value, { "p/a": ["none", "high"] });
  assert.deepEqual(calls.filter((call: string[]) => call[0] === "api").map((call: string[]) => call[1]), ["GET", "POST", "GET", "DELETE"]);
  assert.equal(calls.find((call: string[]) => call[1] === "DELETE")?.[2], "/api/session/ses_probe");
});

test("OpenCode probes when the catalog lists models but activates no variants yet", () => {
  const calls: string[][] = [];
  let reads = 0;
  const value = (tools.conversationReasoningEfforts as any)("opencode-cli", "/fixture/tool", ["p/a"], (args: string[]) => {
    calls.push(args);
    if (args[0] === "--version") return { status: 0, stdout: "opencode v2.4.2" };
    if (args[0] === "api" && args[1] === "GET") {
      reads++;
      return { status: 0, stdout: JSON.stringify({ data: reads === 1
        ? [{ providerID: "p", id: "a", enabled: true, variants: [] }]
        : [{ providerID: "p", id: "a", enabled: true, variants: [{ id: "low" }, { id: "high" }] }] }) };
    }
    if (args[0] === "api" && args[1] === "POST") return { status: 0, stdout: JSON.stringify({ data: { id: "ses_probe" } }) };
    return { status: 0, stdout: "" };
  }).modelReasoningEfforts;
  assert.deepEqual(value, { "p/a": ["none", "low", "high"] });
  assert.deepEqual(calls.filter((call: string[]) => call[0] === "api").map((call: string[]) => call[1]), ["GET", "POST", "GET", "DELETE"]);
});

test("OpenCode keeps re-reading after the probe until the provider catalog activates its variants", () => {
  const calls: string[][] = [], sleeps: number[] = [];
  let reads = 0;
  const value = (tools.conversationReasoningEfforts as any)("opencode-cli", "/fixture/tool", ["p/a"], (args: string[]) => {
    calls.push(args);
    if (args[0] === "--version") return { status: 0, stdout: "opencode v2.5.1" };
    if (args[0] === "api" && args[1] === "GET") {
      reads++;
      // Read 1 is the pre-probe read; the provider only activates on read 4.
      return { status: 0, stdout: JSON.stringify({ data: [{ providerID: "p", id: "a", enabled: true, variants: reads < 4 ? [] : [{ id: "low" }, { id: "max" }] }] }) };
    }
    if (args[0] === "api" && args[1] === "POST") return { status: 0, stdout: JSON.stringify({ data: { id: "ses_probe" } }) };
    return { status: 0, stdout: "" };
  }, (ms: number) => { sleeps.push(ms); });
  assert.deepEqual(value.modelReasoningEfforts, { "p/a": ["none", "low", "max"] });
  assert.equal(value.diagnostic, undefined);
  assert.deepEqual(calls.filter((call: string[]) => call[0] === "api").map((call: string[]) => call[1]), ["GET", "POST", "GET", "GET", "GET", "DELETE"]);
  assert.equal(sleeps.length, 2);
});

test("OpenCode polling after the probe is bounded and always removes the probe session", () => {
  const calls: string[][] = [];
  let sleeps = 0;
  const value = (tools.conversationReasoningEfforts as any)("opencode-cli", "/fixture/tool", ["p/a"], (args: string[]) => {
    calls.push(args);
    if (args[0] === "--version") return { status: 0, stdout: "opencode v2.5.1" };
    if (args[0] === "api" && args[1] === "GET") return { status: 0, stdout: JSON.stringify({ data: [{ providerID: "p", id: "a", enabled: true, variants: [] }] }) };
    if (args[0] === "api" && args[1] === "POST") return { status: 0, stdout: JSON.stringify({ data: { id: "ses_probe" } }) };
    return { status: 0, stdout: "" };
  }, () => { sleeps++; }).modelReasoningEfforts;
  assert.deepEqual(value, { "p/a": ["none"] });
  const api = calls.filter((call: string[]) => call[0] === "api").map((call: string[]) => call[1]);
  assert.equal(api.filter((method: string) => method === "GET").length, 11);
  assert.equal(api.at(-1), "DELETE");
  assert.equal(sleeps, 9);
});

test("OpenCode production probe uses a private server and never starts serve --service", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-probe-"));
  const script = path.join(root, "opencode");
  const marker = path.join(root, "leak"), pidFile = path.join(root, "server.pid");
  writeFileSync(script, `#!/usr/bin/env node
const http = require("node:http"), fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--service")) { fs.writeFileSync(${JSON.stringify(marker)}, "service"); process.exit(1); }
if (args[0] === "--version") { console.log("opencode v2.5.1"); process.exit(0); }
if (args[0] === "api") { fs.writeFileSync(${JSON.stringify(marker)}, "api"); process.exit(1); }
if (args[0] !== "serve") process.exit(2);
let session = false;
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const auth = req.headers.authorization || "";
    if (!auth.startsWith("Basic ")) { res.writeHead(401); res.end(); return; }
    if (req.method === "GET" && req.url === "/api/model") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: session ? [{ providerID: "p", id: "a", enabled: true, variants: [{ id: "high" }] }] : [] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/session") {
      session = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { id: "ses_probe" } }));
      return;
    }
    if (req.method === "DELETE" && req.url === "/api/session/ses_probe") {
      session = false; res.writeHead(204); res.end(); return;
    }
    res.writeHead(404); res.end();
  });
});
server.listen(0, "127.0.0.1", () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  console.log("server listening on http://127.0.0.1:" + server.address().port);
  console.log("server password test-secret");
});
process.on("SIGTERM", () => process.exit(0));
`);
  chmodSync(script, 0o755);
  try {
    const result = (tools.conversationReasoningEfforts as any)("opencode-cli", script, ["p/a"]);
    assert.deepEqual(result.modelReasoningEfforts, { "p/a": ["none", "high"] });
    assert.equal(existsSync(marker), false, "probe must not start the OpenCode background service");
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), /ESRCH/, "private OpenCode server must be terminated after probing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reasoning discovery falls back to tool default on failed or malformed catalogs", () => {
  for (const tool of ["codex-cli", "opencode-cli"]) {
    assert.deepEqual(discover(tool, ["a"], "invalid"), { a: ["none"] });
    assert.deepEqual(discover(tool, ["a"], {}, 1), { a: ["none"] });
  }
  assert.deepEqual(discover("claude-code-cli", ["a"], "--effort <level> Reasoning (low, medium, high, xhigh, max)"), { a: ["none", "low", "medium", "high", "xhigh", "max"] });
});

test("profile validation rejects another model's effort before provider preparation", async () => {
  let prepared = false;
  const catalog = async () => ({ models: ["a", "b"], reasoningEfforts: ["none", "high", "ultra"], modelReasoningEfforts: { a: ["none", "high"], b: ["none", "ultra"] } });
  await assert.rejects(validateConversationProfile({ toolId: "codex-cli", model: "a", reasoningEffort: "ultra" }, catalog, async () => { prepared = true; }), /UNSUPPORTED_PROFILE/);
  assert.equal(prepared, false);
  const profile = { toolId: "codex-cli", model: "b", reasoningEffort: "ultra" };
  assert.deepEqual(await validateConversationProfile(profile, catalog, async () => {}), profile);
});

test("member selector uses the selected model and keeps old tool-wide catalogs compatible", () => {
  const catalog = { toolId: "codex-cli", models: ["a", "b"], reasoningEfforts: ["none", "high", "ultra"], modelReasoningEfforts: { a: ["none", "high"], b: ["none", "ultra"] } };
  assert.deepEqual(memberReasoningEfforts(catalog, "a"), ["none", "high"]);
  assert.deepEqual(memberReasoningEfforts(catalog, "b"), ["none", "ultra"]);
  assert.deepEqual(memberReasoningEfforts(catalog, "unknown"), ["none"]);
  assert.deepEqual(memberReasoningEfforts(catalog, ""), ["none"]);
  assert.deepEqual(memberReasoningEfforts(undefined, "a"), ["none"]);
  assert.deepEqual(memberReasoningEfforts({ toolId: "legacy", models: ["a"], reasoningEfforts: ["none", "low"] }, "a"), ["none", "low"]);
});
