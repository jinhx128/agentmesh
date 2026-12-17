import { writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Fake member CLIs that speak each tool's embedding protocol, as the member worker drives it:
 * Codex `app-server` (JSON-RPC), Claude Code stream-json with SDK control messages, and OpenCode `acp`.
 *
 * Behaviour is steered by files in `root`:
 *   calls.jsonl   one line per prompt: { id, resumed, current, input, cwd, args, seed, shellRoute }
 *   native.json   the session the fake remembers: { id, seed }
 *   missing       resuming fails as "session not found"
 *   wrong-id      the session reported differs from the one opened
 *   no-init       a hanging prompt never reports its session (cancel before the CLI named it)
 *   contents.jsonl  (Claude) the structured message content of each prompt, images included
 *   question      ask one question ("red or blue?") through the tool's own ask feature; answers go to questions.jsonl
 *   approve       ask one command approval (`echo X > b.txt`) before replying; answers go to approvals.jsonl
 *   usage.json    (Codex) token reports to play before the reply: [{ wait?: ms before it, usage: <tokenUsage> }]
 * A prompt whose current request is CANCEL_CURRENT hangs until the call is stopped.
 */
export interface FakeCliOptions {
  /** JS expression for the reply text; in scope: current, input, saved, id, root, fs. */
  reply?: string;
  /** Models the fake OpenCode offers. */
  models?: string[];
  /** Claude only: remember one native session per id (native-<id>.json), so several members can alternate and each resumes its own. */
  perSession?: boolean;
}

const COMMON = (root: string, tool: string, reply: string, perSession = false) => `
const fs=require('node:fs'),crypto=require('node:crypto'),a=process.argv.slice(2),root=${JSON.stringify(root)},tool=${JSON.stringify(tool)};
const has=f=>fs.existsSync(root+'/'+f);
const fileOf=id=>${perSession} ? root+'/native-'+id+'.json' : root+'/native.json';const load=id=>fs.existsSync(fileOf(id))?JSON.parse(fs.readFileSync(fileOf(id),'utf8')):null;
const currentOf=input=>input.split('Current user request:\\n').at(-1).split('\\nAuthorized material payloads')[0];
function record(id,resumed,input){const saved=load(id),current=currentOf(input);
  fs.writeFileSync(fileOf(id),JSON.stringify({id,seed:saved?.seed||current.includes('SEED_MEMORY')}));
  fs.appendFileSync(root+'/calls.jsonl',JSON.stringify({id,resumed,current,input,cwd:process.cwd(),args:a,shellRoute:!!process.env.TEST_AGENTMESH_TERMINAL_ROUTE,seed:saved?.seed||false})+'\\n');
  return {current,saved};}
function replyFor(current,input,saved,id){return (${reply});}
`;

const DEFAULT_REPLY = `JSON.stringify({text:'retained:'+!!saved?.seed,disposition:'done',actions:[]})`;

function codex(root: string, reply: string) {
  return `#!${process.execPath}
${COMMON(root, "codex-cli", reply)}
if(a.includes('--version')){console.log('codex-cli 0.172.0');process.exit(0);}
if(a[0]==='app-server'&&a.includes('--help')){console.log('Commands: generate-ts generate-json-schema\\nOptions: -c, --config <key=value>');process.exit(0);}
if(a[0]==='app-server'&&a[1]==='generate-json-schema'){const out=a[a.indexOf('--out')+1];
  const w=(n,m)=>fs.writeFileSync(out+'/'+n,JSON.stringify({oneOf:m.map(x=>({properties:{method:{enum:[x]}}}))}));
  w('ClientRequest.json',['initialize','thread/start','thread/resume','turn/start','turn/interrupt']);
  w('ServerRequest.json',['item/commandExecution/requestApproval','item/fileChange/requestApproval']);
  w('ServerNotification.json',['item/completed','turn/completed']);process.exit(0);}
if(a[0]!=='app-server')process.exit(2);
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
let thread='',resumed=false,active=null,serial=1000;const waiting=new Map();
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line),p=m.params||{};
  if(m.id!==undefined&&!m.method){const w=waiting.get(m.id);if(w){waiting.delete(m.id);w(m.result);}return;}
  if(m.method==='initialize')return send({id:m.id,result:{userAgent:'fake'}});
  if(m.method==='initialized')return;
  if(m.method==='thread/start'){thread=crypto.randomUUID();return send({id:m.id,result:{thread:{id:has('wrong-id')?'foreign-session-12345678':thread}}});}
  if(m.method==='thread/resume'){const saved=load();if(has('missing')||!saved||saved.id!==p.threadId){process.stderr.write('thread not found\\n');return send({id:m.id,error:{code:-32600,message:'thread not found: '+p.threadId}});}
    thread=p.threadId;resumed=true;return send({id:m.id,result:{thread:{id:has('wrong-id')?'foreign-session-12345678':thread}}});}
  if(m.method==='turn/interrupt'){if(active){send({method:'turn/completed',params:{threadId:thread,turn:{id:active,status:'interrupted'}}});active=null;}return send({id:m.id,result:{}});}
  if(m.method==='turn/start'){const input=(p.input||[]).filter(x=>x.type==='text').map(x=>x.text).join('');const turn=crypto.randomUUID();
    const {current,saved}=record(thread,resumed,input);send({id:m.id,result:{turn:{id:turn,status:'inProgress'}}});active=turn;
    if(current==='CANCEL_CURRENT'){fs.writeFileSync(root+'/active','yes');return;}
    const finish=()=>{send({method:'item/completed',params:{threadId:thread,turnId:turn,item:{id:'msg',type:'agentMessage',text:replyFor(current,input,saved,thread)}}});
      send({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});active=null;};
    if(has('usage.json')){let at=0;for(const s of JSON.parse(fs.readFileSync(root+'/usage.json','utf8'))){at+=s.wait||0;setTimeout(()=>send({method:'thread/tokenUsage/updated',params:{threadId:thread,turnId:turn,tokenUsage:s.usage}}),at);}setTimeout(finish,at+50);return;}
    if(has('question')){const id=++serial;waiting.set(id,r=>{fs.appendFileSync(root+'/questions.jsonl',JSON.stringify(r)+'\\n');finish();});
      send({id,method:'item/tool/requestUserInput',params:{threadId:thread,turnId:turn,itemId:'ask-1',isBlocking:true,autoResolutionMs:null,questions:[{id:'color',header:'颜色',question:'red or blue?',isOther:true,isSecret:false,options:[{label:'red',description:'warm'},{label:'blue',description:'cool'}]},{id:'token',header:'密钥',question:'paste your token',isOther:false,isSecret:true,options:null}]}});return;}
    if(has('approve')){const id=++serial;waiting.set(id,r=>{fs.appendFileSync(root+'/approvals.jsonl',JSON.stringify(r)+'\\n');finish();});
      send({id,method:'item/commandExecution/requestApproval',params:{threadId:thread,turnId:turn,itemId:'cmd-1',startedAtMs:Date.now(),command:'echo X > b.txt',cwd:process.cwd()}});return;}
    return finish();}
  if(m.id!==undefined)send({id:m.id,error:{code:-32601,message:'unsupported'}});
});
`;
}

function claude(root: string, reply: string, perSession = false) {
  return `#!${process.execPath}
${COMMON(root, "claude-code-cli", reply, perSession)}
if(a.includes('--version')){console.log('2.1.332 (Claude Code)');process.exit(0);}
if(a.includes('--help')){console.log('--input-format --output-format --permission-mode --permission-prompts --permission-prompt-tool --session-id --resume --settings --setting-sources --strict-mcp-config --disallowedTools --disable-slash-commands');process.exit(0);}
const opt=n=>{const i=a.findIndex(x=>x===n||x.startsWith(n+'='));return i<0?undefined:a[i].includes('=')?a[i].slice(n.length+1):a[i+1];};
const resumeId=opt('--resume'),saved0=load(resumeId),resumed=resumeId!==undefined;
if(resumed&&(has('missing')||!saved0||saved0.id!==resumeId)){process.stderr.write('No conversation found with session ID: '+resumeId+'\\n');process.exit(1);}
const id=resumed?resumeId:opt('--session-id');const wire=has('wrong-id')?'foreign-session-12345678':id;
const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');let serial=0;const waiting=new Map();
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
  if(m.type==='control_request'){if(m.request?.subtype==='initialize')emit({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{commands:[],agents:[],models:[]}}});
    else emit({type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}});return;}
  if(m.type==='control_response'){const w=waiting.get(m.response?.request_id);if(w){waiting.delete(m.response.request_id);w(m.response.response);}return;}
  if(m.type!=='user')return;
  const content=m.message?.content;const input=typeof content==='string'?content:(content||[]).filter(x=>x.type==='text').map(x=>x.text).join('');
  fs.appendFileSync(root+'/contents.jsonl',JSON.stringify(content)+'\\n');
  const {current,saved}=record(id,resumed,input);
  if(has('early-tool-missing')&&current==='EARLY_TOOL_MISSING'){const rid='early-'+(++serial);waiting.set(rid,()=>{process.stderr.write('No conversation found with session ID: '+resumeId+'\\n');process.exit(1);});emit({type:'control_request',request_id:rid,request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'echo early'},tool_use_id:'tu-early'}});return;}
  if(!(has('no-init')&&current==='CANCEL_CURRENT')&&!(has('late-missing')&&current==='LATE_MISSING'))emit({type:'system',subtype:'init',cwd:process.cwd(),tools:[],mcp_servers:[],session_id:wire});
  if(has('late-missing')&&current==='LATE_MISSING'){emit({type:'assistant',session_id:wire,message:{role:'assistant',content:[{type:'tool_use',id:'tool-1',name:'Read',input:{file_path:'a.txt'}}]}});process.stderr.write('No conversation found with session ID: '+resumeId+'\\n');process.exit(1);}
  if(current==='CANCEL_CURRENT'){fs.writeFileSync(root+'/active','yes');return;}
  const finish=()=>{const text=replyFor(current,input,saved,id);emit({type:'assistant',session_id:wire,message:{role:'assistant',content:[{type:'text',text}]}});
    emit({type:'result',subtype:'success',is_error:false,session_id:wire,result:text});};
  if(has('question')){const rid='ask-'+(++serial);waiting.set(rid,r=>{fs.appendFileSync(root+'/questions.jsonl',JSON.stringify(r)+'\\n');finish();});
    emit({type:'control_request',request_id:rid,request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[{question:'red or blue?',header:'颜色',options:[{label:'red',description:'warm'},{label:'blue',description:'cool'}],multiSelect:false},{question:'which sizes?',header:'尺寸',options:[{label:'S',description:'small'},{label:'M',description:'medium'},{label:'L',description:'large'}],multiSelect:true}]},tool_use_id:'tu-ask'}});return;}
  if(has('approve')){const rid='perm-'+(++serial);waiting.set(rid,r=>{fs.appendFileSync(root+'/approvals.jsonl',JSON.stringify(r)+'\\n');finish();});
    emit({type:'control_request',request_id:rid,request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'echo X > b.txt'},tool_use_id:'tu-1'}});return;}
  finish();
});
`;
}

function opencode(root: string, reply: string, models: string[]) {
  return `#!${process.execPath}
${COMMON(root, "opencode-cli", reply)}
if(a.includes('--version')){console.log('2.4.2');process.exit(0);}
if(a[0]==='acp'&&a.includes('--help')){console.log('Start an Agent Client Protocol server');process.exit(0);}
if(a[0]!=='acp')process.exit(2);
const models=${JSON.stringify(models)};
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
let session='',resumed=false,prompt=null,serial=1000,forms=false;const cur={mode:'build',model:models[0],effort:'default'};const waiting=new Map();
const optionsFile=id=>root+'/options-'+id+'.json';
const loadOptions=id=>fs.existsSync(optionsFile(id))?JSON.parse(fs.readFileSync(optionsFile(id),'utf8')):null;
const saveOptions=()=>{if(session)fs.writeFileSync(optionsFile(session),JSON.stringify(cur));};
const options=()=>[{id:'mode',type:'select',currentValue:cur.mode,options:(has('no-agent')?['build','plan']:['build','plan','agentmesh']).map(value=>({value,name:value}))},
  {id:'model',type:'select',currentValue:cur.model,options:models.map(value=>({value,name:value}))},
  {id:'effort',type:'select',currentValue:cur.effort,options:['default','low','medium','high'].map(value=>({value,name:value}))}];
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line),p=m.params||{};
  if(m.id!==undefined&&!m.method){const w=waiting.get(m.id);if(w){waiting.delete(m.id);w(m.result);}return;}
  if(m.method==='initialize'){forms=!!p.clientCapabilities?.elicitation?.form;return send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'OpenCode',version:'2.4.2'},agentCapabilities:{loadSession:true,promptCapabilities:{image:true}}}});}
  if(m.method==='session/new'){session='ses_'+crypto.randomUUID().replace(/-/g,'');return send({id:m.id,result:{sessionId:has('wrong-id')?'ses_foreignsession12345678':session,configOptions:options()}});}
  if(m.method==='session/load'){const saved=load();if(has('missing')||!saved||saved.id!==p.sessionId){process.stderr.write('Session not found\\n');return send({id:m.id,error:{code:-32602,message:'Session not found'}});}
    session=p.sessionId;resumed=true;const savedOptions=loadOptions(session);if(savedOptions)Object.assign(cur,savedOptions);return send({id:m.id,result:{configOptions:options()}});}
  if(m.method==='session/set_config_option'){cur[p.configId]=p.value;saveOptions();fs.appendFileSync(root+'/config.jsonl',JSON.stringify({sessionId:session,configId:p.configId,value:p.value})+'\\n');return send({id:m.id,result:{configOptions:options()}});}
  if(m.method==='session/cancel'){if(prompt!==null){send({id:prompt,result:{stopReason:'cancelled'}});prompt=null;}return;}
  if(m.method==='session/prompt'){const input=(p.prompt||[]).filter(x=>x.type==='text').map(x=>x.text).join('');
    const {current,saved}=record(session,resumed,input);prompt=m.id;
    if(current==='CANCEL_CURRENT'){fs.writeFileSync(root+'/active','yes');return;}
    const sid=has('wrong-id')?'ses_foreignsession12345678':session;
    const finish=()=>{send({method:'session/update',params:{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:replyFor(current,input,saved,session)}}}});
      send({id:m.id,result:{stopReason:'end_turn'}});prompt=null;};
    if(has('question')){if(!forms){fs.appendFileSync(root+'/questions.jsonl',JSON.stringify({noForms:true})+'\\n');return finish();}
      const id=++serial;waiting.set(id,r=>{fs.appendFileSync(root+'/questions.jsonl',JSON.stringify(r)+'\\n');finish();});
      send({id,method:'elicitation/create',params:{mode:'form',sessionId:sid,toolCallId:'call-ask',message:'Questions',requestedSchema:{type:'object',properties:{
        q0:{type:'string',title:'颜色',description:'red or blue?',oneOf:[{const:'red',title:'red',description:'warm'},{const:'blue',title:'blue',description:'cool'}]},
        q0_custom:{type:'string',title:'颜色 (other)',description:'Type your own answer'}},required:[]}}});return;}
    if(has('approve')){const id=++serial;waiting.set(id,r=>{fs.appendFileSync(root+'/approvals.jsonl',JSON.stringify(r)+'\\n');finish();});
      send({id,method:'session/request_permission',params:{sessionId:sid,toolCall:{toolCallId:'call-1',title:'echo X > b.txt',kind:'execute',rawInput:{command:'echo X > b.txt'}},
        options:[{optionId:'once',kind:'allow_once',name:'Allow'},{optionId:'always',kind:'allow_always',name:'Always'},{optionId:'reject',kind:'reject_once',name:'Reject'}]}});return;}
    return finish();}
  if(m.id!==undefined)send({id:m.id,error:{code:-32601,message:'unsupported'}});
});
`;
}

const NAMES: Record<string, string> = { "codex-cli": "codex", "claude-code-cli": "claude", "opencode-cli": "opencode" };
/** Writes the fake CLI for `tool` into `bin` and returns its path. */
export function installFakeNativeCli(bin: string, tool: "codex-cli" | "claude-code-cli" | "opencode-cli", root: string, options: FakeCliOptions = {}): string {
  const reply = options.reply ?? DEFAULT_REPLY;
  const file = path.join(bin, NAMES[tool]);
  writeFileSync(file, tool === "codex-cli" ? codex(root, reply) : tool === "claude-code-cli" ? claude(root, reply, options.perSession) : opencode(root, reply, options.models ?? ["test", "fixture", "provider/model"]), { mode: 0o700 });
  return file;
}
