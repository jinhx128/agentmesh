import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, cpSync, writeFileSync, readFileSync, existsSync, realpathSync, chmodSync, readdirSync, lstatSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConversationStorage, syncAuthorityDirectory, syncDirectoryChain, syncDirectoryTree } from '../packages/runtime/src/conversations/storage.js';
import { ConversationSchema } from '../packages/core/src/conversations.js';
import { syncStorageDirectory } from '../packages/runtime/src/fs/transactions.js';
function secureTree(dir:string){chmodSync(dir,0o700);for(const name of readdirSync(dir)){const file=path.join(dir,name),st=lstatSync(file);if(st.isDirectory())secureTree(file);else chmodSync(file,0o600);}}
test('directory durability sync visits every nested directory from leaves to root',()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-directory-sync-')),canonical=realpathSync(root),seen:string[]=[];try{mkdirSync(path.join(canonical,'a','b'),{recursive:true,mode:0o700});writeFileSync(path.join(canonical,'a','b','file'),'x');syncDirectoryTree(canonical,dir=>seen.push(path.relative(canonical,dir)||'.'));assert.deepEqual(seen,['a/b','a','.']);}finally{rmSync(root,{recursive:true,force:true});}});
test('new directory durability sync flushes each entry parent up to the authority',()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-chain-sync-')),canonical=realpathSync(root),seen:string[]=[];try{mkdirSync(path.join(canonical,'a','b'),{recursive:true,mode:0o700});syncDirectoryChain(canonical,path.join(canonical,'a','b'),dir=>seen.push(path.relative(canonical,dir)||'.'));assert.deepEqual(seen,['a/b','a','.']);}finally{rmSync(root,{recursive:true,force:true});}});
test('directory sync reports unsupported fsync instead of claiming durability',()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-unsupported-fsync-'));try{const unsupported=Object.assign(new Error('unsupported'),{code:'EINVAL'});assert.equal(syncStorageDirectory(root,()=>{throw unsupported;}),false);}finally{rmSync(root,{recursive:true,force:true});}});
test('client authority refuses durability claims when directory fsync is unsupported',()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-require-fsync-'));try{assert.throws(()=>syncAuthorityDirectory(root,()=>false),/does not support durable directory synchronization/);assert.doesNotThrow(()=>syncAuthorityDirectory(root,()=>true));}finally{rmSync(root,{recursive:true,force:true});}});
const conversation=()=>({schemaVersion:1 as const,id:'c',workspaceId:'ws',title:'task',state:'active' as const,primaryParticipantId:'a',primaryRevision:0,participants:[{id:'a',profileId:'a',name:'A',responsibility:'work',enabled:true,joinedSequence:0,leftSequence:null,sessionEpoch:1,configHash:null}],historyGrants:[],providerSessionBindings:[],executionRootId:null,executionEpoch:1,revision:0});
const legacyExecutionConversation=(coordinated=false)=>{
  const base=conversation();
  const participants=coordinated ? [...base.participants,{...base.participants[0],id:'b',profileId:'b',name:'B'}] : base.participants;
  const root:any=coordinated
    ? {id:'root',sequence:1,text:'compare',addressedParticipantIds:['a','b'],effectiveParticipantIds:['a'],primaryRevision:0,routing:{version:2,mode:'coordinated',coordinatorParticipantId:'a',coordinatorSource:'primary',primaryRevision:0},status:'succeeded'}
    : {id:'root',sequence:1,text:'direct',addressedParticipantIds:['a'],primaryRevision:0,status:'succeeded'};
  return {...base,participants,transport:{queue:{frozen:false,reason:'none',ownerInstanceId:'test'},messages:[root],events:[],receipts:[]},executions:[{id:'x',rootMessageId:'root',ownerParticipantId:'a',revision:0,state:'completed',budget:{calls:coordinated?4:3,maxCalls:8,elapsedMs:10,maxDurationMs:300000},delegations:[],resultMessageId:null,closingMessageId:null}]};
};
test('new client storage initializes a versioned manifest and persists conversation atomically',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-storage-'));try{const store=new ConversationStorage({root});const manifest=await store.initialize();assert.equal(manifest.schemaVersion,1);await store.save(conversation());assert.deepEqual(store.read('ws','c'),conversation());assert.equal(store.list().length,1);assert.throws(()=>store.read('ws','missing'),/not found/);}finally{rmSync(root,{recursive:true,force:true});}});
test('legacy userExtensions snapshots are normalized once when read and can be saved in the new schema',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'conversation-legacy-'));
  try{
    const store=new ConversationStorage({root});await store.initialize();const original=conversation();await store.save(original);
    const profile={toolId:'claude-code-cli',model:'m',reasoningEffort:'high'};
    const oldHash=createHash('sha256').update(JSON.stringify(profile)).digest('hex');
    const skillsHash=createHash('sha256').update(JSON.stringify({...profile,contextLevel:'skills'})).digest('hex');
    const leanHash=createHash('sha256').update(JSON.stringify({...profile,contextLevel:'lean'})).digest('hex');
    const message=(id:string,sequence:number)=>({id,sequence,text:`message ${sequence}`,addressedParticipantIds:['a'],primaryRevision:0,status:'succeeded' as const});
    const participantA={...original.participants[0],profile,userExtensions:true,toolId:'claude-code-cli',configRevision:0,configHash:oldHash,pendingConfig:{profile,revision:1,hash:oldHash,expectedEpoch:1,replaceSession:true}};
    const participantB={...original.participants[0],id:'b',profileId:'b',name:'B',profile,toolId:'claude-code-cli',configRevision:0,configHash:oldHash};
    const binding=(participantId:string)=>({workspaceId:'ws',conversationId:'c',participantId,channel:'control',epoch:1,profileHash:oldHash,cwdPath:'/tmp',cwdDev:1,cwdIno:1,executionRootId:null});
    const legacy:any={...original,providerSessionBindings:[binding('a'),binding('b')],transport:{queue:{frozen:false,reason:'none',ownerInstanceId:'test'},messages:[message('m',1),message('m2',2)],events:[
      {sequence:1,kind:'member.config.applied',requestId:null,payload:{schemaVersion:1,participantId:'a',profile,hash:oldHash,revision:0}},
      {sequence:2,kind:'session.decision.pending',requestId:null,payload:{schemaVersion:1,id:'decision-b',participantId:'b',messageId:'m2',attemptId:'t-b',epoch:1,configRevision:0,profileHash:oldHash,failureCode:'NATIVE_SESSION_UNAVAILABLE',channel:'control',createdAt:new Date().toISOString()}},
    ],receipts:[]},participants:[participantA,participantB],turns:[{id:'t',messageId:'m',participantId:'a',workItemId:null,channel:'control',epoch:1,configRevision:0,profileHash:oldHash,profile,state:'succeeded',userExtensions:true},{id:'t2',messageId:'m2',participantId:'a',workItemId:null,channel:'control',epoch:1,configRevision:0,profileHash:oldHash,profile,state:'succeeded'},{id:'t-b',messageId:'m2',participantId:'b',workItemId:null,channel:'control',epoch:1,configRevision:0,profileHash:oldHash,profile,state:'succeeded',userExtensions:true}]};
    assert.equal(ConversationSchema.safeParse(legacy).success,false,'strict protocol rejects the retired field');
    writeFileSync(store.conversationPath('ws','c'),JSON.stringify(legacy));
    const loaded=store.read('ws','c');
    assert.equal(loaded.participants[0].profile?.contextLevel,'skills');
    assert.equal(loaded.participants[1].profile?.contextLevel,'lean','the same old hash for two members must not collapse their migrated levels');
    assert.equal(loaded.participants[0].pendingConfig?.profile.contextLevel,'skills');
    assert.equal(loaded.participants[0].pendingConfig?.replaceSession,true);
    assert.deepEqual(loaded.turns?.map(turn=>turn.profile.contextLevel),['skills','skills','lean'],'all snapshots for one member use that member current legacy level');
    assert.equal(loaded.participants[0].configHash,skillsHash);
    assert.equal(loaded.participants[1].configHash,leanHash);
    assert.equal(loaded.participants[0].pendingConfig?.hash,skillsHash);
    assert.equal(loaded.turns?.[0].profileHash,skillsHash);
    assert.equal(loaded.providerSessionBindings[0].profileHash,skillsHash);
    assert.equal(loaded.providerSessionBindings[1].profileHash,leanHash);
    assert.equal((loaded.transport?.events[0].payload.profile as any)?.contextLevel,'skills');
    assert.equal(loaded.transport?.events[0].payload.hash,skillsHash);
    assert.equal(loaded.transport?.events[1].payload.profileHash,leanHash);
    assert.equal(JSON.stringify(loaded).includes('userExtensions'),false);
    await store.save({...loaded,revision:1},0);
    assert.equal(readFileSync(store.conversationPath('ws','c'),'utf8').includes('userExtensions'),false);
    assert.equal(store.read('ws','c').participants[0].profile?.contextLevel,'skills');
    const agyProfile={toolId:'antigravity-cli',model:'gemini',reasoningEffort:'high'};
    const agy:any={...legacy,id:'agy',providerSessionBindings:legacy.providerSessionBindings.slice(0,1).map((binding:any)=>({...binding,conversationId:'agy'})),participants:[{...legacy.participants[0],toolId:'antigravity-cli',profile:agyProfile,pendingConfig:{...legacy.participants[0].pendingConfig,profile:agyProfile}}],turns:legacy.turns.filter((turn:any)=>turn.participantId==='a').map((turn:any)=>({...turn,profile:agyProfile}))};
    writeFileSync(store.conversationPath('ws','agy'),JSON.stringify(agy),{mode:0o600});
    const loadedAgy=store.read('ws','agy');
    assert.equal(loadedAgy.participants[0].profile?.contextLevel,'lean','the isolated Antigravity conversation supports only lean');
    assert.equal(loadedAgy.participants[0].pendingConfig?.profile.contextLevel,'lean');
    assert.ok(loadedAgy.turns?.every(turn=>turn.profile.contextLevel==='lean'));
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('legacy direct execution budgets migrate to an owner member bucket when read',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'conversation-legacy-budget-direct-'));
  try {
    const store=new ConversationStorage({root});await store.save(conversation());const legacy:any=legacyExecutionConversation();
    assert.equal(ConversationSchema.safeParse(legacy).success,false,'strict protocol rejects the retired global budget');
    writeFileSync(store.conversationPath('ws','c'),JSON.stringify(legacy),{mode:0o600});
    const loaded=store.read('ws','c'), budget=loaded.executions![0].budget;
    assert.deepEqual(budget.members,[{participantId:'a',limit:8,charged:3,reserved:0}]);
    assert.equal(budget.calls,3);assert.equal(budget.maxCalls,8);assert.equal(budget.coordinator,undefined);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
test('legacy coordinated execution budgets migrate calls to the coordinator and cover routed members',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'conversation-legacy-budget-coordinated-'));
  try {
    const store=new ConversationStorage({root});await store.save(conversation());const legacy:any=legacyExecutionConversation(true);
    writeFileSync(store.conversationPath('ws','c'),JSON.stringify(legacy),{mode:0o600});
    const budget=store.read('ws','c').executions![0].budget;
    assert.deepEqual(budget.coordinator,{limit:8,charged:4,reserved:0});
    assert.deepEqual(budget.members,[{participantId:'a',limit:2,charged:0,reserved:0},{participantId:'b',limit:2,charged:0,reserved:0}]);
    assert.equal(budget.calls,4);assert.equal(budget.maxCalls,8);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
test('backup and restore preserve migrated execution budgets',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'conversation-legacy-budget-backup-')),backup=`${root}-backup`,target=`${root}-restored`;
  try {
    const source=new ConversationStorage({root});await source.save(conversation());const legacy:any=legacyExecutionConversation(true);
    writeFileSync(source.conversationPath('ws','c'),JSON.stringify(legacy),{mode:0o600});
    const backedUp=await source.backup(backup), restored=new ConversationStorage({root:target});
    assert.ok(backedUp.fileCount>=3);
    await restored.restore(backup);
    const budget=restored.read('ws','c').executions![0].budget;
    assert.deepEqual(budget.coordinator,{limit:8,charged:4,reserved:0});
    assert.equal(budget.calls,4);assert.equal(budget.maxCalls,8);
  } finally { rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(target,{recursive:true,force:true}); }
});
test('backup and restore only handle new-format data and reject incompatible manifests',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-storage-')),backup=`${root}-backup`;try{const store=new ConversationStorage({root});await store.save(conversation());await store.linkActivity({kind:'run',id:'run1',workspaceId:'ws',conversationId:'c',workItemId:null});const result=await store.backup(backup);assert.equal(result.fileCount,3);const restored=new ConversationStorage({root:`${root}-new`});assert.equal((await restored.restore(backup)).fileCount,3);assert.deepEqual(restored.read('ws','c'),conversation());assert.deepEqual(restored.listActivity().map(x=>x.id),['run1']);}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(`${root}-new`,{recursive:true,force:true});}});

test('restore refuses to overwrite existing client data',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-storage-')),backup=`${root}-backup`,target=`${root}-target`;try{const source=new ConversationStorage({root});await source.save(conversation());await source.backup(backup);const targetStore=new ConversationStorage({root:target});await targetStore.save({...conversation(),id:'existing'});await assert.rejects(targetStore.restore(backup),/existing data was not changed/);assert.equal(targetStore.read('ws','existing').id,'existing');}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});}});

test('restore refuses an existing empty authority directory without initializing it',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-empty-restore-')),backup=`${root}-backup`,target=`${root}-empty-target`;try{const source=new ConversationStorage({root});await source.save(conversation());await source.backup(backup);mkdirSync(target,{mode:0o700});await assert.rejects(new ConversationStorage({root:target}).restore(backup),/existing data was not changed/);assert.deepEqual(readdirSync(target),[]);}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});}});

test('restore rejects a target inside its source backup without changing the snapshot',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-nested-restore-')),backup=`${root}-backup`,target=path.join(backup,'workspaces','ws','restored');try{const source=new ConversationStorage({root});await source.save(conversation());await source.backup(backup);const before=readdirSync(path.join(backup,'workspaces','ws')).sort();await assert.rejects(new ConversationStorage({root:target}).restore(backup),/inside|overlap|source backup/i);assert.deepEqual(readdirSync(path.join(backup,'workspaces','ws')).sort(),before);await new ConversationStorage({root:`${root}-source-check`}).restore(backup);}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(`${root}-source-check`,{recursive:true,force:true});}});

test('Call/Run links reject empty optional conversation and work item IDs',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-empty-index-'));try{const store=new ConversationStorage({root});await store.initialize();await assert.rejects(store.linkActivity({kind:'run',id:'run1',workspaceId:'ws',conversationId:'',workItemId:''}),/invalid/i);assert.deepEqual(store.listActivity(),[]);}finally{rmSync(root,{recursive:true,force:true});}});

test('restore treats a dangling symlink target as existing and leaves it untouched',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-dangling-restore-')),backup=`${root}-backup`,target=`${root}-target`;try{const source=new ConversationStorage({root});await source.save(conversation());await source.backup(backup);const restored=new ConversationStorage({root:target});symlinkSync(path.join(root,'missing-target'),target);await assert.rejects(restored.restore(backup),/existing data was not changed/);assert.equal(lstatSync(target).isSymbolicLink(),true);assert.equal(existsSync(`${target}.restore-marker`),false);}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(target,{force:true});rmSync(`${target}.restore-marker`,{force:true});for(const name of readdirSync(path.dirname(target)))if(name.startsWith(`${path.basename(target)}.restore-`))rmSync(path.join(path.dirname(target),name),{recursive:true,force:true});}});

test('read and list reject an authority root replaced by a symlink',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-root-symlink-')),outside=`${root}-outside`;try{const store=new ConversationStorage({root});await store.save({...conversation(),title:'inside'});const foreign=new ConversationStorage({root:outside});await foreign.save({...conversation(),title:'outside'});rmSync(root,{recursive:true,force:true});symlinkSync(outside,root);assert.throws(()=>store.read('ws','c'),/symlink|path|authority/i);assert.throws(()=>store.list(),/symlink|path|authority/i);}finally{rmSync(root,{recursive:true,force:true});rmSync(outside,{recursive:true,force:true});}});

test('conversation saves require the latest expected revision',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-revision-cas-'));try{const store=new ConversationStorage({root});await store.save(conversation());await store.save({...conversation(),revision:1,title:'newer'},0);await assert.rejects(store.save({...conversation(),revision:1,title:'stale-writer'},0),/stale|revision|conflict/i);assert.equal(store.read('ws','c').title,'newer');}finally{rmSync(root,{recursive:true,force:true});}});

test('initialize recovers a complete sibling snapshot after interruption before restore rename',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-recovery-')),backup=`${root}-backup`,requestedTarget=`${root}-authority`,restored=new ConversationStorage({root:requestedTarget}),target=restored.root,temp=path.join(path.dirname(target),`${path.basename(target)}.restore-fixture`),markerFile=`${target}.restore-marker`;try{const source=new ConversationStorage({root});await source.save(conversation());await source.backup(backup);cpSync(backup,temp,{recursive:true});secureTree(temp);const manifest=JSON.parse(readFileSync(path.join(temp,'manifest.json'),'utf8'));manifest.updatedAt=new Date().toISOString();writeFileSync(path.join(temp,'manifest.json'),JSON.stringify(manifest),{mode:0o600});const marker={schemaVersion:1,temp,manifestHash:createHash('sha256').update(JSON.stringify(manifest)).digest('hex')};writeFileSync(markerFile,JSON.stringify(marker),{mode:0o600});await restored.initialize();assert.equal(restored.read('ws','c').id,'c');assert.equal(existsSync(markerFile),false);}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});rmSync(temp,{recursive:true,force:true});rmSync(markerFile,{force:true});}});
test('initialize finalizes a completed directory swap when only restore marker cleanup was interrupted',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-recovery-')),backup=`${root}-backup`,requestedTarget=`${root}-authority`,target=new ConversationStorage({root:requestedTarget}).root,unused=`${target}.restore-${randomUUID()}`,markerFile=`${target}.restore-marker`;try{const source=new ConversationStorage({root});await source.save(conversation());await source.backup(backup);cpSync(backup,target,{recursive:true});secureTree(target);const manifest=JSON.parse(readFileSync(path.join(target,'manifest.json'),'utf8'));manifest.updatedAt=new Date().toISOString();writeFileSync(path.join(target,'manifest.json'),JSON.stringify(manifest),{mode:0o600});writeFileSync(markerFile,JSON.stringify({schemaVersion:1,temp:unused,manifestHash:createHash('sha256').update(JSON.stringify(manifest)).digest('hex')}),{mode:0o600});const restored=new ConversationStorage({root:target});await restored.initialize();assert.equal(restored.read('ws','c').id,'c');assert.equal(existsSync(markerFile),false);}finally{rmSync(root,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});rmSync(markerFile,{force:true});}});

test('initialize completes an interrupted first bootstrap but refuses unrelated partial authority files',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-init-recovery-'));try{const index=path.join(root,'call-run-index.json');writeFileSync(index,JSON.stringify({schemaVersion:1,entries:[]}),{mode:0o600});const store=new ConversationStorage({root});assert.equal((await store.initialize()).schemaVersion,1);assert.equal(store.listActivity().length,0);const unknown=mkdtempSync(path.join(tmpdir(),'conversation-init-unknown-'));try{writeFileSync(path.join(unknown,'foreign.json'),'{}',{mode:0o600});await assert.rejects(new ConversationStorage({root:unknown}).initialize(),/unknown data/);}finally{rmSync(unknown,{recursive:true,force:true});}}finally{rmSync(root,{recursive:true,force:true});}});

test('concurrent client initialization shares one manifest identity',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-init-race-'));try{const stores=Array.from({length:8},()=>new ConversationStorage({root}));const manifests=await Promise.all(stores.map(s=>s.initialize()));assert.equal(new Set(manifests.map(m=>m.clientId)).size,1);assert.equal(stores[0].listActivity().length,0);}finally{rmSync(root,{recursive:true,force:true});}});
test('failed backup leaves no partially valid destination snapshot',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-backup-fault-')),target=`${root}-backup`;try{const store=new ConversationStorage({root});await store.save(conversation());writeFileSync(store.conversationPath('ws','c'),'{}',{mode:0o600});await assert.rejects(store.backup(target));assert.equal(existsSync(target),false);}finally{rmSync(root,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});}});

test('backup rejects unrecognized authority entries instead of omitting them',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-backup-unknown-')),target=`${root}-backup`;try{const store=new ConversationStorage({root});await store.save(conversation());writeFileSync(path.join(root,'unexpected.json'),'{}',{mode:0o600});await assert.rejects(store.backup(target),/unknown|unexpected|layout/i);assert.equal(existsSync(target),false);}finally{rmSync(root,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});}});

test('storage rejects unknown workspace entries and dangling authority symlinks',async()=>{const workspaceRoot=mkdtempSync(path.join(tmpdir(),'conversation-workspace-unknown-')),symlinkRoot=mkdtempSync(path.join(tmpdir(),'conversation-dangling-link-'));try{const workspaceStore=new ConversationStorage({root:workspaceRoot});await workspaceStore.save(conversation());writeFileSync(path.join(workspaceRoot,'workspaces','ws','foreign.json'),'{}',{mode:0o600});await assert.rejects(workspaceStore.initialize(),/unknown workspace authority entry/);const symlinkStore=new ConversationStorage({root:symlinkRoot});await symlinkStore.initialize();symlinkSync(path.join(symlinkRoot,'missing-target'),path.join(symlinkRoot,'workspaces'));await assert.rejects(symlinkStore.initialize(),/permissions or identity|symlink/i);}finally{rmSync(workspaceRoot,{recursive:true,force:true});rmSync(symlinkRoot,{recursive:true,force:true});}});

test('read and list reject a workspace conversation directory replaced by a symlink',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-workspace-symlink-')),outside=`${root}-outside`;try{const store=new ConversationStorage({root});await store.save({...conversation(),title:'inside'});const foreign=new ConversationStorage({root:outside});await foreign.save({...conversation(),title:'outside'});const workspaceDir=store.workspacePath('ws'),actualWorkspace=path.join(workspaceDir,'conversations');rmSync(workspaceDir,{recursive:true,force:true});mkdirSync(workspaceDir,{mode:0o700});symlinkSync(path.join(foreign.workspacePath('ws'),'conversations'),actualWorkspace);assert.throws(()=>store.read('ws','c'),/symlink|path|authority/i);assert.throws(()=>store.list(),/symlink|path|authority/i);}finally{rmSync(root,{recursive:true,force:true});rmSync(outside,{recursive:true,force:true});}});

test('restore resolves an older pending marker before considering a new restore',async()=>{const root=mkdtempSync(path.join(tmpdir(),'conversation-restore-marker-')),newBackup=`${root}-new-backup`,requestedTarget=`${root}-authority`,targetStore=new ConversationStorage({root:requestedTarget}),target=targetStore.root,oldTemp=`${target}.restore-fixture`,markerFile=`${target}.restore-marker`;try{const oldSource=new ConversationStorage({root});await oldSource.save({...conversation(),id:'old'});await oldSource.backup(oldTemp);const replacementSource=new ConversationStorage({root:`${root}-replacement`});await replacementSource.save({...conversation(),id:'new'});await replacementSource.backup(newBackup);const restoredManifest=JSON.parse(readFileSync(path.join(oldTemp,'manifest.json'),'utf8'));restoredManifest.updatedAt=new Date().toISOString();writeFileSync(path.join(oldTemp,'manifest.json'),JSON.stringify(restoredManifest),{mode:0o600});const marker={schemaVersion:1,temp:oldTemp,manifestHash:createHash('sha256').update(JSON.stringify(restoredManifest)).digest('hex')};writeFileSync(markerFile,JSON.stringify(marker),{mode:0o600});await assert.rejects(targetStore.restore(newBackup),/existing client authority|existing authority|new client authority/i);assert.equal(targetStore.read('ws','old').id,'old');assert.equal(existsSync(markerFile),false);assert.equal(existsSync(oldTemp),false);}finally{rmSync(root,{recursive:true,force:true});rmSync(newBackup,{recursive:true,force:true});rmSync(`${root}-replacement`,{recursive:true,force:true});rmSync(target,{recursive:true,force:true});rmSync(oldTemp,{recursive:true,force:true});rmSync(markerFile,{force:true});}});

test('initialize recovers uncommitted write temps without losing committed conversations',async()=>{
 const root=mkdtempSync(path.join(tmpdir(),'conversation-orphan-write-'));
 try {
 const store=new ConversationStorage({root});await store.save(conversation());
 const orphan=path.join(path.dirname(store.conversationPath('ws','c')),'.c.json.'+randomUUID()+'.tmp');
 writeFileSync(orphan,'{"partial":',{mode:0o600});
 await store.initialize();assert.equal(existsSync(orphan),false);assert.deepEqual(store.read('ws','c'),conversation());
 }finally{rmSync(root,{recursive:true,force:true});}
});
