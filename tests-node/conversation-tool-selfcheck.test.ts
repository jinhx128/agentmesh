import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureToolSelfCheck } from "../packages/runtime/src/conversations/compat-selfcheck.js";
import { prepareConversationProvider } from "../packages/runtime/src/conversations/provider.js";
import { selfCheckContract, supportsBoundedProvider } from "../packages/runtime/src/conversations/native-boundary.js";

const profile = { toolId: "codex-cli", model: "fixture/model", reasoningEffort: "none" } as const;
/** The fixture is a node script; the real sandbox only executes the resolved CLI binary. */
const unsandboxed = (input: { command: string; args: string[]; env: Record<string, string> }) => ({ command: input.command, args: input.args, env: input.env });

/** A Codex stand-in that really talks to the configured provider over HTTP and honours (or breaks) isolation. */
async function fixture(version: string, behaviour: "isolated" | "leaks-rules" | "offers-tools" | "bad-output", body: (root: string, bin: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-selfcheck-"))), oldPath = process.env.PATH, oldCodexHome = process.env.CODEX_HOME;
  mkdirSync(root + "/bin"); mkdirSync(root + "/source-config");
  writeFileSync(root + "/source-config/config.toml", "", { mode: 0o600 });
  const bin = root + "/bin/codex";
  writeFileSync(bin, `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2);
const options=Object.fromEntries(a.flatMap((v,i)=>v==='-c'?[a[i+1].split(/=(.*)/s).slice(0,2)]:[]));
if(a.includes('--version')){console.log(${JSON.stringify(version)});process.exit(0);}
if(a.includes('--help')){console.log('app-server exec resume --json --sandbox --skip-git-repo-check --ephemeral --ignore-rules --strict-config --config');process.exit(0);}
let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>prompt+=s);process.stdin.on('end',async()=>{
  const home=process.env.CODEX_HOME,store=path.join(home,'fixture-sessions.json'),sessions=fs.existsSync(store)?JSON.parse(fs.readFileSync(store)):{};
  const resume=a.includes('resume'),id=resume?a.find(v=>/^thread_/.test(v)):'thread_'+require('node:crypto').randomUUID();
  const history=resume?(sessions[id]??[]):[];
  const ambient=fs.existsSync(path.join(process.cwd(),'AGENTS.md'))?fs.readFileSync(path.join(process.cwd(),'AGENTS.md'),'utf8'):'';
  const readsRules=options.project_doc_max_bytes!=='0'||${JSON.stringify(behaviour)}==='leaks-rules';
  const input=[...history,...(readsRules&&ambient?[{role:'developer',content:ambient}]:[]),{role:'user',content:prompt}];
  const tools=options.project_doc_max_bytes!=='0'||${JSON.stringify(behaviour)}==='offers-tools'?[{type:'function',name:'shell'}]:[];
  const base=JSON.parse(options['model_providers.agentmesh_selfcheck.base_url']);
  const res=await fetch(base+'/responses',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'m',stream:true,input,tools})});
  const text=[...(await res.text()).matchAll(/"type":"response\\.output_text\\.done".*?"text":"([^"]*)"/g)].map(m=>m[1]).at(-1)??'';
  sessions[id]=[...input,{role:'assistant',content:text}];fs.writeFileSync(store,JSON.stringify(sessions));
  const answer=${JSON.stringify(behaviour)}==='bad-output'?'':text;
  for(const e of [{type:'thread.started',thread_id:id},{type:'turn.started'},{type:'item.completed',item:{id:'i1',type:'agent_message',text:answer}},{type:'turn.completed'}])console.log(JSON.stringify(e));
});
`, { mode: 0o700 });
  process.env.PATH = root + "/bin" + path.delimiter + oldPath;
  process.env.CODEX_HOME = root + "/source-config";
  try { await body(root, bin); }
  finally { process.env.PATH = oldPath; if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome; rmSync(root, { recursive: true, force: true }); }
}

const evidenceFiles = () => { const dir = path.join(os.homedir(), ".local/share/agentmesh/compat-selfcheck"); return existsSync(dir) ? readdirSync(dir) : []; };

test("an unpinned Codex version that stays isolated passes the offline self-check and gains a bounded contract", () => fixture("codex-cli 0.199.0", "isolated", async (_root, bin) => {
  await assert.rejects(prepareConversationProvider(profile, { historyIsolation: true }), /ISOLATION_PROBE_UNSUPPORTED/);
  const result = await ensureToolSelfCheck(profile, undefined, { launch: unsandboxed });
  assert.equal(result.verified, true, result.reason);
  assert.deepEqual(result.facts, { processGroupsGone: true, positiveControl: true, outputParsed: true, ambientExcluded: true, nativeToolsDisabled: true, continuity: true });
  const prepared = await prepareConversationProvider(profile, { historyIsolation: true });
  assert.equal(prepared.isolationContract, selfCheckContract("codex-cli"));
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) assert.equal(supportsBoundedProvider("codex-cli", prepared.isolationContract), true);
  // A reinstall or upgrade of the binary needs a new check.
  utimesSync(bin, new Date(), new Date(Date.now() + 5000));
  await assert.rejects(prepareConversationProvider(profile, { historyIsolation: true }), /ISOLATION_PROBE_UNSUPPORTED/);
}));

for (const [behaviour, reason] of [["leaks-rules", /读入了工作目录或全局规则/], ["offers-tools", /原生工具：shell/], ["bad-output", /无法解析工具的输出格式|回答与模型输出不一致/]] as const) {
  test(`a Codex version that ${behaviour} fails the self-check and is never granted a contract`, () => fixture(`codex-cli 0.199.${behaviour.length}`, behaviour, async () => {
    const before = evidenceFiles();
    const result = await ensureToolSelfCheck(profile, undefined, { launch: unsandboxed });
    assert.equal(result.verified, false);
    assert.match(result.reason ?? "", reason);
    assert.deepEqual(evidenceFiles(), before);
    await assert.rejects(prepareConversationProvider(profile, { historyIsolation: true }), /ISOLATION_PROBE_UNSUPPORTED/);
  }));
}

test("the self-check sandbox only allows connections to this machine", { skip: process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") }, async () => {
  const { boundedProviderLaunch } = await import("../packages/runtime/src/conversations/native-boundary.js");
  const state = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-selfcheck-net-")));
  try {
    mkdirSync(state + "/w");
    const launch = boundedProviderLaunch({ toolId: "codex-cli", selfCheck: true, command: "/usr/bin/true", args: [], env: { PATH: "/usr/bin" }, cwd: state + "/w", state });
    const profileText = launch.args[1];
    assert.match(profileText, /\(allow network-outbound \(remote tcp "localhost:\*"\)\)/);
    assert.doesNotMatch(profileText, /\(remote tcp\) \(remote udp\)/);
  } finally { rmSync(state, { recursive: true, force: true }); }
});
