// Deterministic provider double: only reads the exact runtime stdin snapshot.
// It never edits room state, supplies user commands, or impersonates a live model.
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('room-research-fixture-v1'); process.exit(0); }
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  const resume = process.argv.includes('--resume'), flag = resume ? '--resume' : '--session-id';
  const flagIndex = process.argv.indexOf(flag), session = process.argv[flagIndex + 1];
  if (flagIndex < 0 || !/^[a-f0-9-]{36}$/.test(session) || process.argv.includes('--no-session-persistence')) throw new Error('persistent session directive required');
  const memoryFile = path.join(process.cwd(), 'fixture-session.json');
  if (resume) {
    if (!fs.existsSync(memoryFile) || JSON.parse(fs.readFileSync(memoryFile, 'utf8')).session !== session) throw new Error('owned native session missing');
  } else {
    if (fs.existsSync(memoryFile)) throw new Error('fresh invocation cannot replace existing session');
    fs.writeFileSync(memoryFile, JSON.stringify({ session }), { mode: 0o600 });
  }
  fs.appendFileSync(path.join(__dirname, 'provider-calls.jsonl'), JSON.stringify({ session, resume, cwd: process.cwd() }) + '\n');
  console.log(JSON.stringify({type:'system',subtype:'init',session_id:session,tools:[],mcp_servers:[],model:'fixture-model',plugins:[],cwd:process.cwd()}));
  if (fs.existsSync(path.join(__dirname, 'hold-provider'))) { setInterval(() => {}, 1000); return; }
  try {
    const blocks = input.trim().split('\n').map(line => JSON.parse(line));
    const data = ref => blocks.find(b => b.ref === ref)?.data;
    const protocol = data('room-protocol'), room = data('room');
    const member = blocks.find(b => b.ref.startsWith('member:')).data.member;
    const goal = blocks.find(b => b.ref.startsWith('goal:'))?.data;
    const task = blocks.find(b => b.ref.startsWith('task:'))?.data;
    const writer = room.members.find(m => m.name === '研究员'), reviewer = room.members.find(m => m.name === '复核员');
    const artifacts = blocks.filter(b => b.ref.startsWith('artifact:')).map(b => b.data);
    const sources = blocks.filter(b => b.ref.startsWith('context:')).flatMap(b => b.sourceRefs);
    const output = {schemaVersion:1,message:'本轮完成',actions:[],nextStep:null,waitingOn:[],disposition:'done'};
    const action = value => output.actions.push({id:'action-'+output.actions.length,action:value});
    if (!goal) output.message = '只回复此消息，未创建新目标。';
    else if (member.role === 'coordinator') {
      const tasks = data('goal-work').tasks;
      if (!tasks.length) {
        action({type:'task.propose',title:'比较方案并撰写 Markdown',criteria:['计算准确','来源可追溯','包含风险与备份'],dependsOn:[]});
        output.disposition='continue';output.nextStep='根据回执配置负责人和复核员';
      } else if (!tasks[0].ownerId) {
        action({type:'task.assign',taskId:tasks[0].id,expectedRevision:tasks[0].revision,ownerId:writer.id,reviewerId:reviewer.id});
      } else if (tasks.every(t => t.state === 'done' && !t.stale)) {
        action({type:'goal.propose_completion',deliveryVersionIds:artifacts.map(a => a.versionId)});
        output.message='两案比较、互问、修订与独立复核完成，请采纳方案。';
      } else throw new Error('unexpected coordinator scheduling');
    } else if (protocol.turn.purpose === 'consult') {
      output.message='请明确云存储费用未知、上线条件及备份责任。';
    } else if (protocol.turn.purpose === 'review') {
      const version = artifacts.find(a => a.versionId === protocol.turn.reviewTargetId);
      const pass = version.body.includes('备份责任');
      action({type:'review.submit',taskId:task.id,target:{kind:'artifact',artifactVersionId:version.versionId},criteriaVersion:goal.criteriaVersion,verdict:pass?'pass':'revise',findings:pass?[]:['补充备份责任和未知成本'],sourceRefs:sources});
      output.message=pass?'独立复核通过。':'需要补充备份责任和未知成本。';
    } else if (protocol.turn.purpose === 'execute') {
      const reply = blocks.some(b => b.ref.startsWith('message:') && b.data.authorId === reviewer.id && b.data.inReplyTo);
      if (!reply && !artifacts.length) {
        // The optional taskId deliberately tests inheritance from the trusted turn.
        action({type:'message.send',to:reviewer.id,body:'请先指出两方案的风险遗漏。'});
        output.disposition='wait';output.waitingOn=[{kind:'member',id:reviewer.id}];output.nextStep='收到风险答复后撰写';
      } else {
        const prior=artifacts[0], revised=!!prior;
        action({type:'artifact.submit',taskId:task.id,...(prior?{artifactId:prior.artifactId,baseVersion:prior.versionId}:{}),title:'知识库选型方案',format:'md',body:'# 知识库选型\n\n合成验收资料，不代表真实厂商。\n\n|方案|月成本|部署|维护|\n|---|---|---|---|\n|云笺|20×5=100 元，外部存储费用未知|1 天|未知|\n|本地册|60 元|3 天|4 小时/月|\n\n建议有条件选择云笺：基础月费满足150元预算，本地册超出2天上线和2小时维护约束。第一天配置，第二天验收；外部费用需≤50元且维护≤2小时。SLA、加密未提供。\n'+(revised?'\n备份责任：指定成员保存每周导出并验证可读性；具体耗时未知。\n':''),sourceRefs:sources});
      }
    } else throw new Error('missing trusted turn purpose');
    console.log(JSON.stringify({type:'result',subtype:'success',session_id:session,is_error:false,result:JSON.stringify(output)}));
  } catch (error) { console.error(String(error)); process.exitCode=1; }
});
