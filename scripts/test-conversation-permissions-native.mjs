/** Offline smoke test. Point at the installed Claude and Codex executables, plus
 * OpenCode if available. Only a loopback fixture receives synthetic requests. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const fixtureText = 'SYNTHETIC_LOCAL_ACK';

const firstPrompt = 'Synthetic local first message.';
const followUp = 'Synthetic local follow-up message.';
const resumedText = 'SYNTHETIC_LOCAL_RESUMED';

async function chatCompletion(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const messages = body.messages ?? [];
  const contains = (role, text) => messages.some(message => message.role === role && JSON.stringify(message.content).includes(text));
  const resumed = contains('user', followUp);
  if (body.model !== 'synthetic' || !contains('user', firstPrompt) || resumed && !contains('assistant', fixtureText)) {
    response.writeHead(400).end('Missing synthetic conversation history');
    return;
  }
  const receipt = {id: 'chatcmpl-local', model: body.model, object: 'chat.completion.chunk', created: 1};
  response.writeHead(200, {'content-type': 'text/event-stream'});
  for (const choice of [{delta: {role: 'assistant', content: resumed ? resumedText : fixtureText}, finish_reason: null}, {delta: {}, finish_reason: 'stop'}]) {
    response.write('data: ' + JSON.stringify({...receipt, choices: [{index: 0, ...choice}]}) + '\n\n');
  }
  response.end('data: [DONE]\n\n');
}

function respond(request, response) {
  if (request.url === '/v1/chat/completions') {
    void chatCompletion(request, response).catch(() => response.destroy());
    return;
  }
  if (!['/v1/messages', '/responses'].includes(request.url?.split('?')[0])) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, body) => response.write(`event: ${type}\ndata: ${JSON.stringify({type, ...body})}\n\n`);
  if (request.url.startsWith('/v1/messages')) {
    event('message_start', { message: {type:'message', id:'msg_local', role:'assistant', model:'claude-sonnet-4-6', content:[], usage:{input_tokens:1,output_tokens:0}} });
    event('content_block_start', {index:0,content_block:{type:'text',text:''}});
    event('content_block_delta', {index:0,delta:{type:'text_delta',text:fixtureText}});
    event('content_block_stop', {index:0});
    event('message_delta', {delta:{stop_reason:'end_turn'},usage:{output_tokens:1}});
    event('message_stop', {});
  } else {
    event('response.created', {response:{id:'resp_local',status:'in_progress',output:[]}});
    event('response.output_item.done', {output_index:0,item:{type:'message',id:'msg_local',role:'assistant',status:'completed',content:[{type:'output_text',text:fixtureText,annotations:[]}]}});
    event('response.completed', {response:{id:'resp_local',status:'completed',output:[]}});
  }
  response.end();
}

async function worker([build, root, toolId]) {
  const load = file => import(pathToFileURL(path.join(build,'packages/runtime/src',file)).href);
  const {prepareConversationProvider} = await load('conversations/provider.js');
  const {boundedProviderLaunch} = await load('conversations/native-boundary.js');
  const {readRoomProviderFinal} = await load('adapters/room-capabilities.js');
  const cwd = path.join(root,'cwd'), state = path.join(root,'state');
  const provider = await prepareConversationProvider({toolId,model:toolId === 'claude-code-cli' ? 'claude-sonnet-4-6' : toolId === 'opencode-cli' ? 'fixture/synthetic' : 'synthetic',reasoningEffort:'none'}, {historyIsolation:true,bounded:true});
  const launch = async (command,args,env,stdin) => {
    const bounded = boundedProviderLaunch({toolId,contract:provider.isolationContract,command,args,env,cwd,state,sourceEnv:provider.execution.env});
    return new Promise((resolve,reject)=>{
      const child = execFile(bounded.command,bounded.args,{cwd,env:bounded.env,timeout:15000,maxBuffer:512*1024},(error,stdout,stderr)=>{
        if(error) reject(Error(`${toolId} failed (${error.code}): ${stderr.slice(0,900)}`)); else resolve(stdout);
      });
      child.stdin.end(stdin);
    });
  };
  let sessionId = randomUUID();
  for (const mode of ['fresh','resume']) {
    const session = {mode, sessionId};
    if (mode === 'resume') {
      const check = provider.sessionCheck(cwd, session);
      if (check) assert.equal(check.acceptsOutput(await launch(check.command[0], check.command.slice(1), provider.execution.env)), true);
    }
    const invocation = provider.invocation(mode === 'fresh' ? firstPrompt : followUp, cwd, session, state);
    const stdout = await launch(provider.execution.resolvedCommand,invocation.command.slice(1),{...provider.execution.env,...invocation.env},invocation.stdin);
    const parsed = readRoomProviderFinal(toolId,{exitCode:0,stdout,stderr:""},{cwd,...(mode === 'resume' && {expectedSessionId:sessionId})});
    assert.equal(parsed.finalText, toolId === 'opencode-cli' && mode === 'resume' ? resumedText : fixtureText);
    if (mode === 'fresh') sessionId = parsed.sessionId;
  }
  console.log(`${toolId} completed fresh and same-ID resume using the production adapter and private store.`);
}

async function run() {
  const [buildArg,claude,codex,opencode] = process.argv.slice(2);
  assert.ok(buildArg && claude && codex, 'Usage: node scripts/test-conversation-permissions-native.mjs <compiled tree> <claude path> <codex path> [opencode path]');
  const build = realpathSync(buildArg);
  const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(),'am-synthetic-transport-')));
  const server = createServer(respond);
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const route = `http://127.0.0.1:${server.address().port}`;
    for (const [toolId, executable, name] of [['claude-code-cli',claude,'claude'],['codex-cli',codex,'codex'],['opencode-cli',opencode,'opencode']]) {
      if (!executable) continue;
      const root = path.join(parent,name), home = path.join(root,'home'), bin = path.join(root,'bin'), codexHome = path.join(home,'.codex');
      for(const dir of [root,home,bin,codexHome,path.join(root,'cwd'),path.join(root,'state'),path.join(root,'tmp')]) mkdirSync(dir,{mode:0o700});
      symlinkSync(realpathSync(executable),path.join(bin,name));
      const openCodeConfig = path.join(home, 'opencode.json');
      if (toolId === 'opencode-cli') writeFileSync(openCodeConfig, JSON.stringify({
        enabled_providers: ['fixture'], provider: {fixture: {name: 'Loopback', npm: '@ai-sdk/openai-compatible',
          options: {baseURL: route + '/v1', apiKey: 'synthetic'}, models: {synthetic: {name: 'Synthetic'}}}},
      }));
      writeFileSync(path.join(codexHome,'config.toml'),`model_provider = "local"\n[model_providers.local]\nname = "local"\nbase_url = "${route}"\nwire_api = "responses"\nenv_key = "LOCAL_TEST_KEY"\n`);
      // A new process also resets os.homedir(). Never import the caller's env,
      // real credentials or provider settings into the subprocess or prompt.
      const {stdout} = await exec(process.execPath,[script,'--worker',build,root,toolId],{timeout:45000,cwd:root,env:{
        HOME:home,PATH:`${bin}:/usr/bin:/bin`,TMPDIR:path.join(root,'tmp'),CODEX_HOME:codexHome,
        ...(toolId === 'opencode-cli' && {OPENCODE_CONFIG: openCodeConfig}),
        LOCAL_TEST_KEY:'test',ANTHROPIC_API_KEY:'test',ANTHROPIC_BASE_URL:route,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
        HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',
      }});
      process.stdout.write(stdout);
    }
  } finally {server.closeAllConnections();server.close();rmSync(parent,{force:true,recursive:true});}
}

if(process.argv[2]==='--worker') await worker(process.argv.slice(3)); else await run();
