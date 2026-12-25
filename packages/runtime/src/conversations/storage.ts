import { createHash, randomUUID } from "node:crypto";
import { constants, chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationSchema, EXECUTION_COORDINATOR_CALL_LIMIT, EXECUTION_MEMBER_CALL_LIMIT, type Conversation } from "@agentmesh/core";
import { storageDirectory, syncStorageDirectory as trySyncRoomDirectory, withStorageTransaction } from "../fs/transactions.js";

import { readDirectoryIdentity, sameDirectoryIdentity, type DirectoryIdentity } from '../workspaces/identity.js';

export const CLIENT_DATA_SCHEMA_VERSION = 1 as const;
export type ConversationStorageOptions = { root?: string };
export type ClientManifest = { schemaVersion: 1; clientId: string; createdAt: string; updatedAt: string };
export type ActivityLink = { kind: "call" | "run"; id: string; workspaceId: string; conversationId: string | null; workItemId: string | null; createdAt: string };
export type ClientWorkspace = DirectoryIdentity & { id: string; path: string; label: string; enabled?: boolean; confirmedLegacyDev?: number };
const ManifestKeys = ["schemaVersion", "clientId", "createdAt", "updatedAt"];
const ActivityIndex = {
  parse(value: unknown): { schemaVersion: 1; entries: ActivityLink[]; workspaces?: ClientWorkspace[] } {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid Call/Run index");
    const v=value as Record<string,unknown>;
    if(v.schemaVersion!==1||!Array.isArray(v.entries)||Object.keys(v).some(k=>!['schemaVersion','entries','workspaces'].includes(k))) throw new Error("unsupported Call/Run index");
    if(v.workspaces!==undefined && (!Array.isArray(v.workspaces)||v.workspaces.some(w=>!w||typeof w!=="object"||typeof w.id!=="string"||typeof w.path!=="string"||!path.isAbsolute(w.path)||typeof w.label!=="string"||!Number.isSafeInteger(w.dev)||!Number.isSafeInteger(w.ino)||(w.enabled!==undefined&&typeof w.enabled!=="boolean")||(w.volumeId!==undefined&&(typeof w.volumeId!=="string"||!/^[0-9A-F-]{36}$/.test(w.volumeId)))||(w.birthtimeMs!==undefined&&(!Number.isFinite(w.birthtimeMs)||w.birthtimeMs<=0))||(w.volumeId===undefined)!==(w.birthtimeMs===undefined)||(w.confirmedLegacyDev!==undefined&&(!Number.isSafeInteger(w.confirmedLegacyDev)||!w.volumeId))||Object.keys(w).some(k=>!["id","path","dev","ino","volumeId","birthtimeMs","confirmedLegacyDev","label","enabled","trustedPackageOrigins"].includes(k)))))throw new Error("invalid client workspaces");
    const workspaces=v.workspaces as ClientWorkspace[]|undefined;
    for (const w of workspaces ?? []) {
      assertId(w.id, "workspace id");
    }
    if(workspaces&&(new Set(workspaces.map(w=>w.id)).size!==workspaces.length||new Set(workspaces.map(w=>w.path)).size!==workspaces.length))throw new Error("duplicate client workspace");
    const entries=v.entries.map(e=>{
      if(!e||typeof e!=="object")throw new Error("invalid Call/Run index entry");
      const x=e as Record<string,unknown>;
      if((x.kind!=="call"&&x.kind!=="run")||typeof x.id!=="string"||typeof x.workspaceId!=="string"||!(x.conversationId===null||typeof x.conversationId==="string")||!(x.workItemId===null||typeof x.workItemId==="string")||typeof x.createdAt!=="string"||Number.isNaN(Date.parse(x.createdAt))||Object.keys(x).some(k=>!['kind','id','workspaceId','conversationId','workItemId','createdAt'].includes(k)))throw new Error("invalid Call/Run index entry");
      assertId(x.id,"activity id");assertId(x.workspaceId,"workspace id");if(x.conversationId!==null)assertId(x.conversationId,"conversation id");if(x.workItemId!==null)assertId(x.workItemId,"work item id");return x as ActivityLink;
    });
    if(new Set(entries.map(e=>`${e.kind}:${e.id}`)).size!==entries.length)throw new Error("duplicate Call/Run index entry");
    return{schemaVersion:1,entries,...(workspaces?{workspaces}:{})};
  }
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
type LegacyContextLevel = "skills" | "lean";
function legacyContextLevel(value: Record<string, unknown>): LegacyContextLevel {
  return value.userExtensions === true ? "skills" : "lean";
}
function isConversationProfile(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && typeof value.toolId === "string" && typeof value.model === "string" && typeof value.reasoningEffort === "string";
}
function normalizeLegacyProfile(value: unknown, level: LegacyContextLevel): unknown {
  if (!isConversationProfile(value) || value.contextLevel !== undefined) return value;
  return { ...value, contextLevel: value.toolId === "antigravity-cli" ? "lean" : level };
}
type HashReplacements = Map<string, Map<string, string>>;
function rememberHashReplacement(hashes: HashReplacements, participantId: string | undefined, previous: unknown, next: unknown): void {
  if (!participantId || typeof previous !== "string" || previous === next || typeof next !== "string") return;
  let replacements = hashes.get(participantId);
  if (!replacements) { replacements = new Map<string, string>(); hashes.set(participantId, replacements); }
  if (!replacements.has(previous)) replacements.set(previous, next);
}
function migratedHash(hashes: HashReplacements, participantId: unknown, previous: unknown): string | undefined {
  return typeof participantId === "string" && typeof previous === "string" ? hashes.get(participantId)?.get(previous) : undefined;
}
function normalizeLegacyProfileSnapshot(value: unknown, level: LegacyContextLevel, hashes: HashReplacements, participantId: string | undefined): unknown {
  if (!isRecord(value) || !isConversationProfile(value.profile)) return value;
  const profile = normalizeLegacyProfile(value.profile, level);
  if (profile === value.profile) return value;
  const next: Record<string, unknown> = { ...value, profile };
  if (typeof next.hash === "string") {
    const nextHash = hash(profile);
    rememberHashReplacement(hashes, participantId, next.hash, nextHash);
    next.hash = nextHash;
  }
  return next;
}
/** Reads the 2.1.3 snapshot shape once; new commands remain strict in ConversationSchema. */
function normalizeLegacySnapshot(value: unknown, pending: boolean, hashes: HashReplacements, inheritedLevel?: LegacyContextLevel, inheritedParticipantId?: string): unknown {
  if (!isRecord(value)) return value;
  const { userExtensions: _userExtensions, ...normalized } = value;
  const level = inheritedLevel ?? legacyContextLevel(value);
  const participantId = inheritedParticipantId ?? (typeof normalized.id === "string" ? normalized.id : typeof normalized.participantId === "string" ? normalized.participantId : undefined);
  if (normalized.profile !== undefined) {
    const profile = normalizeLegacyProfile(normalized.profile, level);
    if (profile !== normalized.profile) {
      normalized.profile = profile;
      const nextHash = hash(profile);
      if (pending && typeof normalized.configHash === "string") {
        rememberHashReplacement(hashes, participantId, normalized.configHash, nextHash);
        normalized.configHash = nextHash;
      } else if (!pending && typeof normalized.profileHash === "string") {
        rememberHashReplacement(hashes, participantId, normalized.profileHash, nextHash);
        normalized.profileHash = nextHash;
      }
    }
  }
  if (pending && isRecord(normalized.pendingConfig) && normalized.pendingConfig.profile !== undefined) {
    const profile = normalizeLegacyProfile(normalized.pendingConfig.profile, level);
    if (profile !== normalized.pendingConfig.profile) {
      const pendingConfig: Record<string, unknown> = { ...normalized.pendingConfig, profile };
      if (typeof pendingConfig.hash === "string") {
        const nextHash = hash(profile);
        rememberHashReplacement(hashes, participantId, pendingConfig.hash, nextHash);
        pendingConfig.hash = nextHash;
      }
      normalized.pendingConfig = pendingConfig;
    }
  }
  return normalized;
}
function normalizeLegacyEvent(value: unknown, levels: Map<string, LegacyContextLevel>, hashes: HashReplacements): unknown {
  if (!isRecord(value) || !isRecord(value.payload)) return value;
  const payload = { ...value.payload };
  const participantId = typeof payload.participantId === "string" ? payload.participantId : undefined;
  const level = participantId ? levels.get(participantId) ?? "lean" : "lean";
  let changed = false;
  if (payload.profile !== undefined) {
    const profile = normalizeLegacyProfile(payload.profile, level);
    if (profile !== payload.profile) {
      payload.profile = profile;
      if (typeof payload.hash === "string") {
        const nextHash = hash(profile);
        rememberHashReplacement(hashes, participantId, payload.hash, nextHash);
        payload.hash = nextHash;
      }
      changed = true;
    }
  }
  for (const key of ["previous", "previousConfig"] as const) {
    const normalized = normalizeLegacyProfileSnapshot(payload[key], level, hashes, participantId);
    if (normalized !== payload[key]) { payload[key] = normalized; changed = true; }
  }
  const profileHash = migratedHash(hashes, participantId, payload.profileHash);
  if (profileHash) { payload.profileHash = profileHash; changed = true; }
  return changed ? { ...value, payload } : value;
}
function legacyExecutionParticipants(execution: Record<string, unknown>, root: Record<string, unknown> | undefined): string[] {
  const ids: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string" && !ids.includes(value)) ids.push(value); };
  add(execution.ownerParticipantId);
  if (isRecord(root?.routing) && root.routing.mode === "coordinated") add(root.routing.coordinatorParticipantId);
  for (const key of ["effectiveParticipantIds", "addressedParticipantIds"] as const) {
    if (Array.isArray(root?.[key])) for (const value of root[key]) add(value);
  }
  if (Array.isArray(execution.delegations)) for (const delegation of execution.delegations) {
    if (!isRecord(delegation)) continue;
    add(delegation.ownerParticipantId); add(delegation.reviewerParticipantId);
  }
  return ids.slice(0, 64);
}
function normalizeLegacyExecution(value: unknown, messages: unknown[]): unknown {
  if (!isRecord(value) || !isRecord(value.budget) || Array.isArray(value.budget.members) || value.budget.coordinator !== undefined) return value;
  const budget = value.budget;
  const calls = budget.calls, requestedMaxCalls = budget.maxCalls;
  if (typeof calls !== "number" || !Number.isSafeInteger(calls) || calls < 0
    || typeof requestedMaxCalls !== "number" || !Number.isSafeInteger(requestedMaxCalls) || requestedMaxCalls <= 0) return value;
  const root = messages.find(message => isRecord(message) && message.id === value.rootMessageId);
  const rootRecord = isRecord(root) ? root : undefined;
  const coordinated = isRecord(rootRecord?.routing) && rootRecord.routing.mode === "coordinated"
    || Array.isArray(value.delegations) && value.delegations.length > 0;
  const memberIds = legacyExecutionParticipants(value, rootRecord);
  if (memberIds.length === 0) return value;
  const maxCalls = Math.max(requestedMaxCalls, calls);
  const members = memberIds.map(participantId => ({ participantId, limit: EXECUTION_MEMBER_CALL_LIMIT, charged: 0, reserved: 0 }));
  if (coordinated) {
    const coordinatorLimit = Math.max(EXECUTION_COORDINATOR_CALL_LIMIT, maxCalls, calls);
    return { ...value, budget: { ...budget, calls, maxCalls, coordinator: { limit: coordinatorLimit, charged: calls, reserved: 0 }, members } };
  }
  const owner = members[0];
  owner.limit = Math.max(owner.limit, maxCalls, calls);
  owner.charged = calls;
  return { ...value, budget: { ...budget, calls, maxCalls, members } };
}
function parseStoredConversation(raw: unknown): Conversation {
  if (!isRecord(raw)) return ConversationSchema.parse(raw);
  const hashes: HashReplacements = new Map();
  const levels = new Map<string, LegacyContextLevel>();
  if (Array.isArray(raw.participants)) {
    for (const participant of raw.participants) {
      if (isRecord(participant) && typeof participant.id === "string") levels.set(participant.id, legacyContextLevel(participant));
    }
  }
  const normalized = { ...raw };
  if (Array.isArray(normalized.participants)) {
    normalized.participants = normalized.participants.map(value => {
      const id = isRecord(value) && typeof value.id === "string" ? value.id : undefined;
      return normalizeLegacySnapshot(value, true, hashes, id === undefined ? undefined : levels.get(id));
    });
  }
  if (Array.isArray(normalized.turns)) normalized.turns = normalized.turns.map(value => {
    const participantId = isRecord(value) && typeof value.participantId === "string" ? value.participantId : undefined;
    return normalizeLegacySnapshot(value, false, hashes, participantId ? levels.get(participantId) : undefined, participantId);
  });
  if (isRecord(normalized.transport) && Array.isArray(normalized.transport.events)) {
    normalized.transport = {
      ...normalized.transport,
      events: normalized.transport.events.map(value => normalizeLegacyEvent(value, levels, hashes)),
    };
  }
  if (Array.isArray(normalized.executions)) {
    const messages = isRecord(normalized.transport) && Array.isArray(normalized.transport.messages) ? normalized.transport.messages : [];
    normalized.executions = normalized.executions.map(value => normalizeLegacyExecution(value, messages));
  }
  if (Array.isArray(normalized.providerSessionBindings)) {
    normalized.providerSessionBindings = normalized.providerSessionBindings.map(binding => {
      if (!isRecord(binding) || typeof binding.profileHash !== "string") return binding;
      const replacement = migratedHash(hashes, binding.participantId, binding.profileHash);
      return replacement ? { ...binding, profileHash: replacement } : binding;
    });
  }
  return ConversationSchema.parse(normalized);
}
function parseManifest(value: unknown): ClientManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid client manifest");
  const v=value as Record<string,unknown>;
  if(v.schemaVersion!==1||typeof v.clientId!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v.clientId)||typeof v.createdAt!=="string"||Number.isNaN(Date.parse(v.createdAt))||typeof v.updatedAt!=="string"||Number.isNaN(Date.parse(v.updatedAt))||Object.keys(v).some(k=>!ManifestKeys.includes(k))) throw new Error("unsupported client manifest");
  return v as ClientManifest;
}
function assertId(value:string,label:string):void{if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value))throw new Error(`invalid ${label}`);}
function pathEntryExists(file:string):boolean{try{lstatSync(file);return true;}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return false;throw error;}}
function resolveFuturePath(file:string):string{let ancestor=path.resolve(file),tail:string[]=[];while(!pathEntryExists(ancestor)){tail.unshift(path.basename(ancestor));const next=path.dirname(ancestor);if(next===ancestor)break;ancestor=next;}return path.resolve(realpathSync(ancestor),...tail);}
function isWithin(candidate:string,parent:string):boolean{return candidate===parent||candidate.startsWith(`${parent}${path.sep}`);}
function assertNoSymlinkPath(target:string):void{const absolute=path.resolve(target),root=path.parse(absolute).root;let current=root;for(const part of absolute.slice(root.length).split(path.sep).filter(Boolean)){current=path.join(current,part);if(lstatSync(current).isSymbolicLink())throw new Error("client authority path must not traverse symlinks");}}
function secureDir(dir:string):void{assertNoSymlinkPath(dir);const st=lstatSync(dir);if(!st.isDirectory()||(st.mode&0o077)!==0||(process.getuid&&st.uid!==process.getuid()))throw new Error("client authority permissions or identity are invalid");}
function secureFile(file:string):void{assertNoSymlinkPath(path.dirname(file));const st=lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0||(process.getuid&&st.uid!==process.getuid()))throw new Error("client authority file permissions or identity are invalid");}
export function syncAuthorityDirectory(directory:string, sync:(directory:string)=>boolean=trySyncRoomDirectory):void{if(!sync(directory))throw new Error("client authority filesystem does not support durable directory synchronization");}
function readSecure(file:string):string{secureFile(file);return readFileSync(file,"utf8");}
function writeSecure(file:string,body:string|Buffer):void {
  const temp=path.join(path.dirname(file),`.${path.basename(file)}.${randomUUID()}.tmp`);
  const fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try {
    try { writeFileSync(fd,body);fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp,file);syncAuthorityDirectory(path.dirname(file));
  } finally { if(pathEntryExists(temp))unlinkSync(temp); }
}
function validatePrivateTree(root:string):number{secureDir(root);let count=0;for(const name of readdirSync(root)){const file=path.join(root,name);const stat=lstatSync(file);if(stat.isDirectory())count+=validatePrivateTree(file);else{secureFile(file);count++;}}return count;}
function copyPrivateTree(source:string,target:string):void{secureDir(source);mkdirSync(target,{mode:0o700});for(const name of readdirSync(source)){const from=path.join(source,name),to=path.join(target,name);if(lstatSync(from).isDirectory())copyPrivateTree(from,to);else{secureFile(from);writeSecure(to,readFileSync(from));}}syncAuthorityDirectory(target);}
function assertActivityQuiescent(root:string):void{if(!existsSync(root))return;secureDir(root);for(const name of readdirSync(root)){const file=path.join(root,name);if(lstatSync(file).isDirectory())assertActivityQuiescent(file);else if(name==="upload.json"){if(lstatSync(file).size>512*1024)throw new Error("attachment backup requires reconciliation");const upload=JSON.parse(readSecure(file));if(upload.schemaVersion!==1||!["ready","cancelled"].includes(upload.state))throw new Error("attachment backup requires completed or cancelled uploads");}else if(path.basename(root)==="requests"&&/^[a-f0-9]{64}\.json$/.test(name)){if(lstatSync(file).size>2*1024*1024)throw new Error("INVALID_REQUEST_JOURNAL: backup requires reconciliation");let request;try{request=JSON.parse(readSecure(file));}catch{throw new Error("INVALID_REQUEST_JOURNAL: backup requires reconciliation");}if(request.schemaVersion!==1||!["completed","not_spawned"].includes(request.state)||request.result?.status==="unknown")throw new Error("activity backup requires reconciliation of prepared or unknown execution");}}}

export function syncDirectoryTree(root:string, sync:(directory:string)=>void=syncAuthorityDirectory):void{secureDir(root);for(const name of readdirSync(root)){const child=path.join(root,name),stat=lstatSync(child);if(stat.isSymbolicLink())throw new Error("client authority snapshot contains a symlink");if(stat.isDirectory())syncDirectoryTree(child,sync);else if(!stat.isFile())throw new Error("client authority snapshot contains a non-regular file");}sync(root);}
export function syncDirectoryChain(base:string,createdLeaf:string,sync:(directory:string)=>void=syncAuthorityDirectory):void{const root=path.resolve(base),leaf=path.resolve(createdLeaf),relative=path.relative(root,leaf);if(relative===".."||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))throw new Error("created directory is outside authority parent");let current=leaf;while(true){sync(current);if(current===root)break;const parent=path.dirname(current),parentRelative=path.relative(root,parent);if(parent===current||parentRelative===".."||parentRelative.startsWith(`..${path.sep}`)||path.isAbsolute(parentRelative))throw new Error("created directory chain escaped authority parent");current=parent;}}
function mkdirDurably(directory:string,mode:number):void{let current=path.resolve(directory);const missing:string[]=[];while(!existsSync(current)){missing.unshift(current);const parent=path.dirname(current);if(parent===current)throw new Error("cannot resolve directory parent");current=parent;}for(const target of missing){try{mkdirSync(target,{mode});}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}syncAuthorityDirectory(path.dirname(target));}}

type RestoreMarker={schemaVersion:1;temp:string;manifestHash:string};
export class ConversationStorage {
  readonly root:string;readonly manifestPath:string;
  constructor(options:ConversationStorageOptions={}){const requested=path.resolve(options.root??path.join(os.homedir(),".local","share","agentmesh","client-v1"));if(pathEntryExists(requested)&&lstatSync(requested).isSymbolicLink())throw new Error("client authority root must not be a symlink");this.root=resolveFuturePath(requested);this.manifestPath=path.join(this.root,"manifest.json");}
  private get parent(){return path.dirname(this.root);}
  private async locked<T>(fn:()=>T|Promise<T>):Promise<T>{mkdirDurably(this.parent,0o700);return withStorageTransaction(this.parent,fn);}
  private indexPath(root=this.root){return path.join(root,"call-run-index.json");}
  private parseIndex(root=this.root){return ActivityIndex.parse(JSON.parse(readSecure(this.indexPath(root))));}
  private readManifestAt(root=this.root):ClientManifest{return parseManifest(JSON.parse(readSecure(path.join(root,"manifest.json"))));}
  private validateRoot(root:string):{manifest:ClientManifest;index:{schemaVersion:1;entries:ActivityLink[]};count:number}{
    secureDir(root);const rootEntries=new Set(readdirSync(root));for(const name of rootEntries)if(!["manifest.json","call-run-index.json","workspaces","activity"].includes(name))throw new Error("unknown client authority entry");const manifest=this.readManifestAt(root),index=this.parseIndex(root);let count=2;const workspaces=path.join(root,"workspaces");
    if(rootEntries.has("activity"))count+=validatePrivateTree(path.join(root,"activity"));
    if(rootEntries.has("workspaces")){secureDir(workspaces);for(const ws of readdirSync(workspaces)){assertId(ws,"workspace id");const wsdir=path.join(workspaces,ws);secureDir(wsdir);const workspaceEntries=new Set(readdirSync(wsdir));for(const name of workspaceEntries)if(name!=="conversations")throw new Error("unknown workspace authority entry");const dir=path.join(wsdir,"conversations");if(!workspaceEntries.has("conversations"))continue;secureDir(dir);for(const name of readdirSync(dir)){if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(name))throw new Error("invalid conversation file name");const value=parseStoredConversation(JSON.parse(readSecure(path.join(dir,name))));if(value.id!==name.slice(0,-5)||value.workspaceId!==ws)throw new Error("conversation workspace scope mismatch");count++;}}}
    for(const entry of index.entries)if(entry.conversationId!==null&&!this.conversationExists(root,entry.workspaceId,entry.conversationId))throw new Error("Call/Run index references a missing conversation");return{manifest,index,count};
  }
  private conversationExists(root:string,workspace:string,id:string):boolean{assertId(workspace,"workspace id");assertId(id,"conversation id");const wsroot=path.join(root,"workspaces"),ws=path.join(wsroot,workspace),dir=path.join(ws,"conversations");if(!existsSync(wsroot)||!existsSync(ws)||!existsSync(dir))return false;secureDir(wsroot);secureDir(ws);secureDir(dir);const file=path.join(dir,`${id}.json`);if(!existsSync(file))return false;secureFile(file);const value=parseStoredConversation(JSON.parse(readSecure(file)));return value.workspaceId===workspace&&value.id===id;}
  private recoverRestoreMarker():void{
    const markerFile=`${this.root}.restore-marker`;if(!pathEntryExists(markerFile))return;secureFile(markerFile);const marker=JSON.parse(readSecure(markerFile)) as RestoreMarker;if(marker.schemaVersion!==1||path.dirname(path.resolve(marker.temp))!==this.parent||!path.basename(marker.temp).startsWith(`${path.basename(this.root)}.restore-`))throw new Error("invalid restore marker; authority requires manual recovery");
    if(pathEntryExists(this.root)){const current=this.validateRoot(this.root);if(hash(current.manifest)!==marker.manifestHash)throw new Error("restore marker does not match active authority; refusing recovery");if(pathEntryExists(marker.temp))rmSync(marker.temp,{recursive:true,force:true});rmSync(markerFile);syncAuthorityDirectory(this.parent);return;}
    if(!pathEntryExists(marker.temp))throw new Error("restore interrupted without a recoverable complete snapshot; refusing to create authority");const candidate=this.validateRoot(marker.temp);if(hash(candidate.manifest)!==marker.manifestHash)throw new Error("restore snapshot integrity mismatch");renameSync(marker.temp,this.root);syncAuthorityDirectory(this.parent);rmSync(markerFile);syncAuthorityDirectory(this.parent);
  }
  /** All writers share the parent transaction lock; matching temps cannot be live here. */
  private recoverWriteTemps():void {
    if(!pathEntryExists(this.root))return;
    secureDir(this.root);
    const clean=(directory:string,allowed:(target:string)=>boolean)=>{
      secureDir(directory);
      for(const name of readdirSync(directory)){
        const match=/^\.(.+)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.tmp$/.exec(name);
        if(!match||!allowed(match[1]))continue;
        const file=path.join(directory,name);secureFile(file);unlinkSync(file);syncAuthorityDirectory(directory);
      }
    };
    clean(this.root,name=>name==='manifest.json'||name==='call-run-index.json');
    const workspaces=path.join(this.root,'workspaces');if(!pathEntryExists(workspaces))return;secureDir(workspaces);
    for(const ws of readdirSync(workspaces)){
      assertId(ws,'workspace id');const workspace=path.join(workspaces,ws);secureDir(workspace);
      const conversations=path.join(workspace,'conversations');if(!pathEntryExists(conversations))continue;
      clean(conversations,name=>/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(name));
    }
  }
  async initialize():Promise<ClientManifest>{
    return this.locked(()=>{this.recoverRestoreMarker();this.recoverWriteTemps();mkdirDurably(this.root,0o700);secureDir(this.root);if(existsSync(this.manifestPath)){this.validateRoot(this.root);return this.readManifestAt();}const entries=readdirSync(this.root);if(entries.some(name=>name!=="call-run-index.json"))throw new Error("uninitialized client authority contains unknown data; refusing overwrite");if(existsSync(this.indexPath()))this.parseIndex();else writeSecure(this.indexPath(),JSON.stringify({schemaVersion:1,entries:[]}));const manifest:ClientManifest={schemaVersion:1,clientId:randomUUID(),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};syncAuthorityDirectory(this.root);writeSecure(this.manifestPath,JSON.stringify(manifest));syncAuthorityDirectory(this.root);return manifest;});
  }
  readManifest():ClientManifest{if(pathEntryExists(`${this.root}.restore-marker`))throw new Error("restore recovery required; initialize authority before reading");secureDir(this.root);if(!pathEntryExists(this.manifestPath))throw new Error("client authority manifest not initialized");const manifest=this.readManifestAt();this.parseIndex();return manifest;}
  workspacePath(workspaceId:string):string{assertId(workspaceId,"workspace id");return path.join(this.root,"workspaces",workspaceId);}
  conversationPath(workspaceId:string,id:string):string{assertId(id,"conversation id");return path.join(this.workspacePath(workspaceId),"conversations",`${id}.json`);}
  async save(conversation:Conversation,expectedRevision:number|null=null):Promise<void>{const value=ConversationSchema.parse(conversation);if(expectedRevision!==null&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<0))throw new Error("invalid expected conversation revision");await this.initialize();await this.locked(()=>{this.validateRoot(this.root);const dir=this.workspacePath(value.workspaceId),conversations=path.join(dir,"conversations");mkdirDurably(conversations,0o700);secureDir(path.join(this.root,"workspaces"));secureDir(dir);secureDir(conversations);syncDirectoryChain(this.root,conversations);const file=this.conversationPath(value.workspaceId,value.id);if(pathEntryExists(file)){if(expectedRevision===null)throw new Error("conversation revision conflict: expected revision is required");const current=this.read(value.workspaceId,value.id);if(current.revision!==expectedRevision)throw new Error("stale conversation revision");if(value.revision!==expectedRevision+1)throw new Error("conversation revision must advance exactly once");}else if(expectedRevision!==null||value.revision!==0)throw new Error("conversation revision conflict: new conversations start at revision zero");writeSecure(file,JSON.stringify(value));this.parseIndex();syncAuthorityDirectory(conversations);syncAuthorityDirectory(this.root);});}
  async removeConversation(workspaceId:string,id:string):Promise<void>{
    assertId(workspaceId,"workspace id");assertId(id,"conversation id");await this.initialize();
    await this.locked(()=>{this.validateRoot(this.root);const file=this.conversationPath(workspaceId,id);if(!pathEntryExists(file))return;secureFile(file);const index=this.parseIndex(),entries=index.entries.filter(entry=>!(entry.workspaceId===workspaceId&&entry.conversationId===id));if(entries.length!==index.entries.length){writeSecure(this.indexPath(),JSON.stringify({...index,entries}));}unlinkSync(file);syncAuthorityDirectory(path.dirname(file));syncAuthorityDirectory(path.dirname(path.dirname(file)));});
  }
  private listWorkspaceIds(root=this.root):string[]{const dir=path.join(root,"workspaces");if(!pathEntryExists(dir))return[];secureDir(dir);const ids=readdirSync(dir);for(const id of ids){assertId(id,"workspace id");const workspace=path.join(dir,id);secureDir(workspace);for(const name of readdirSync(workspace))if(name!=="conversations")throw new Error("unknown workspace authority entry");}return ids;}
  read(workspaceId:string,id:string):Conversation{this.readManifest();const workspace=this.workspacePath(workspaceId),workspaces=path.join(this.root,"workspaces"),conversations=path.join(workspace,"conversations");if(!pathEntryExists(workspaces)||!pathEntryExists(workspace)||!pathEntryExists(conversations))throw new Error("conversation not found");secureDir(workspaces);secureDir(workspace);secureDir(conversations);const file=this.conversationPath(workspaceId,id);if(!pathEntryExists(file))throw new Error("conversation not found");this.assertConversationFile(file);const value=parseStoredConversation(JSON.parse(readSecure(file)));if(value.workspaceId!==workspaceId||value.id!==id)throw new Error("conversation workspace scope mismatch");return value;}
  list():Conversation[]{this.readManifest();const result:Conversation[]=[];for(const workspace of this.listWorkspaceIds()){const workspaceDir=this.workspacePath(workspace),dir=path.join(workspaceDir,"conversations");secureDir(workspaceDir);if(!pathEntryExists(dir))continue;secureDir(dir);for(const name of readdirSync(dir)){if(!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(name))throw new Error("invalid conversation file name");result.push(this.read(workspace,name.slice(0,-5)));}}return result;}
  private assertConversationFile(file:string):void{secureFile(file);}
  async linkActivity(link:Omit<ActivityLink,"createdAt">):Promise<void>{assertId(link.workspaceId,"workspace id");assertId(link.id,"activity id");if(link.conversationId!==null)assertId(link.conversationId,"conversation id");if(link.workItemId!==null)assertId(link.workItemId,"work item id");await this.initialize();await this.locked(()=>{const index=this.parseIndex(),prior=index.entries.find(e=>e.kind===link.kind&&e.id===link.id);if(prior){if(prior.workspaceId!==link.workspaceId||prior.conversationId!==link.conversationId||prior.workItemId!==link.workItemId)throw new Error("Call/Run identity already linked differently");return;}if(link.conversationId!==null&&!this.conversationExists(this.root,link.workspaceId,link.conversationId))throw new Error("linked conversation not found");index.entries.push({...link,createdAt:new Date().toISOString()});writeSecure(this.indexPath(),JSON.stringify(index));syncAuthorityDirectory(this.root);});}
  async unlinkActivity(kind:string,id:string):Promise<void>{assertId(kind,"activity kind");assertId(id,"activity id");await this.initialize();await this.locked(()=>{const index=this.parseIndex(),entries=index.entries.filter(entry=>!(entry.kind===kind&&entry.id===id));if(entries.length!==index.entries.length){writeSecure(this.indexPath(),JSON.stringify({...index,entries}));syncAuthorityDirectory(this.root);}});}
  listActivity():ActivityLink[]{this.readManifest();return this.parseIndex().entries;}
  listClientWorkspaces():ClientWorkspace[]{this.readManifest();return this.parseIndex().workspaces??[];}
  async updateClientWorkspace(id:string,patch:{enabled?:boolean;label?:string}):Promise<ClientWorkspace>{assertId(id,"workspace id");if(patch.label!==undefined&&(!patch.label.trim()||patch.label.length>160))throw new Error("invalid workspace label");await this.initialize();return this.locked(()=>{const index=this.parseIndex(),workspace=index.workspaces?.find(w=>w.id===id);if(!workspace)throw new Error("workspace not found");if(patch.enabled!==undefined)workspace.enabled=patch.enabled;if(patch.label!==undefined)workspace.label=patch.label.trim();writeSecure(this.indexPath(),JSON.stringify(index));return workspace;});}
  /** Removes the workspace from the sidebar list. The workspace directory and its conversations stay on disk. */
  async removeClientWorkspace(id:string):Promise<void>{assertId(id,"workspace id");await this.initialize();return this.locked(()=>{const index=this.parseIndex(),wsIdx=index.workspaces?.findIndex(w=>w.id===id)??-1;if(wsIdx<0)return;index.workspaces!.splice(wsIdx,1);writeSecure(this.indexPath(),JSON.stringify(index));syncAuthorityDirectory(this.root);});}

  async activityRoot(workspaceId:string):Promise<string>{assertId(workspaceId,"workspace id");await this.initialize();return this.locked(()=>{const directory=path.join(this.root,"activity",workspaceId);mkdirDurably(directory,0o700);secureDir(path.dirname(directory));secureDir(directory);syncDirectoryChain(this.root,directory);return directory;});}
  async openWorkspace(directory:string, confirmLegacyWorkspaceId?: string):Promise<ClientWorkspace>{
    await this.initialize();return this.locked(()=>{
      const canonical=realpathSync(directory),identity=readDirectoryIdentity(canonical);
      if(isWithin(this.root,canonical)||isWithin(canonical,this.root))throw new Error("workspace cannot overlap client authority");
      const index=this.parseIndex(),workspaces=index.workspaces??[],existing=workspaces.find(w=>w.path===canonical);
      if (confirmLegacyWorkspaceId !== undefined && (existing?.id !== confirmLegacyWorkspaceId || directory !== canonical)) throw Error("WORKSPACE_RECONFIRM_MISMATCH");
      if (existing) {
        const matches = sameDirectoryIdentity(existing, identity);
        if (!matches) {
          if (!confirmLegacyWorkspaceId) throw Error("WORKSPACE_IDENTITY_CHANGED");
          if (existing.volumeId || existing.birthtimeMs !== undefined || existing.ino !== identity.ino || !identity.volumeId || !identity.birthtimeMs) throw Error("WORKSPACE_RECONFIRM_MISMATCH");
          existing.confirmedLegacyDev = existing.dev;
        }
        if (!matches || existing.enabled === false || !existing.volumeId && identity.volumeId) {
          Object.assign(existing, identity);
          if (existing.enabled === false) existing.enabled = true;
          writeSecure(this.indexPath(), JSON.stringify(index));
        }
        return existing;
      }
      const entry:ClientWorkspace={id:randomUUID(),path:canonical,...identity,label:path.basename(canonical)};
      workspaces.push(entry);writeSecure(this.indexPath(),JSON.stringify({...index,workspaces}));return entry;
    });
  }
  async backup(destination:string):Promise<{path:string;manifestHash:string;fileCount:number}>{
    await this.initialize();const unresolved=path.resolve(destination),rootReal=realpathSync(this.root);let ancestor=unresolved,tail:string[]=[];
    while(!existsSync(ancestor)){tail.unshift(path.basename(ancestor));const next=path.dirname(ancestor);if(next===ancestor)break;ancestor=next;}
    const target=path.resolve(realpathSync(ancestor),...tail);
    if(target===rootReal||target.startsWith(`${rootReal}${path.sep}`))throw new Error("backup destination cannot be inside client authority");
    if(pathEntryExists(target))throw new Error("backup destination must not already exist");
    mkdirDurably(path.dirname(target),0o700);syncDirectoryChain(realpathSync(ancestor),path.dirname(target));const temp=`${target}.backup-${randomUUID()}`;mkdirSync(temp,{mode:0o700});
    try{return await this.locked(()=>{
      this.validateRoot(this.root);assertActivityQuiescent(path.join(this.root,"activity"));const manifest=this.readManifestAt();writeSecure(path.join(temp,"call-run-index.json"),JSON.stringify(this.parseIndex()));
      for(const value of this.list())if(value.turns?.some(turn=>["starting","running","unknown"].includes(turn.state))||value.transport?.messages.some(message=>message.intentStatus==="classifying"||["running","unknown"].includes(message.status)))throw new Error("conversation backup requires reconciliation of active or unknown execution");
      const out=path.join(temp,"workspaces");mkdirSync(out,{mode:0o700});let count=2;
      for(const ws of this.listWorkspaceIds()){const source=path.join(this.workspacePath(ws),"conversations");if(!existsSync(source))continue;secureDir(source);const to=path.join(out,ws,"conversations");mkdirSync(to,{recursive:true,mode:0o700});secureDir(path.dirname(to));secureDir(to);for(const name of readdirSync(source)){const value=this.read(ws,name.slice(0,-5));writeSecure(path.join(to,name),JSON.stringify(value));count++;}}
      const activity=path.join(this.root,"activity");if(existsSync(activity))copyPrivateTree(activity,path.join(temp,"activity"));
      writeSecure(path.join(temp,"manifest.json"),JSON.stringify(manifest));count=this.validateRoot(temp).count;syncDirectoryTree(temp);renameSync(temp,target);syncAuthorityDirectory(path.dirname(target));return{path:target,manifestHash:hash(manifest),fileCount:count};
    });}catch(error){if(existsSync(temp))rmSync(temp,{recursive:true,force:true});throw error;}
  }
  async restore(source:string):Promise<{manifestHash:string;fileCount:number}>{const markerFile=`${this.root}.restore-marker`;if(pathEntryExists(markerFile))await this.initialize();if(pathEntryExists(this.root))throw new Error("restore requires a new client authority path; existing data was not changed");const sourceRoot=realpathSync(path.resolve(source));secureDir(sourceRoot);const targetRoot=resolveFuturePath(this.root);if(isWithin(targetRoot,sourceRoot)||isWithin(sourceRoot,targetRoot))throw new Error("restore target cannot overlap its source backup");const snapshot=this.validateRoot(sourceRoot);mkdirDurably(this.parent,0o700);const temp=path.join(this.parent,`${path.basename(this.root)}.restore-${randomUUID()}`);mkdirSync(temp,{mode:0o700});const restoredManifest={...snapshot.manifest,updatedAt:new Date().toISOString()};let markerPublished=false;try{writeSecure(path.join(temp,"manifest.json"),JSON.stringify(restoredManifest));writeSecure(path.join(temp,"call-run-index.json"),JSON.stringify(snapshot.index));const workspaces=path.join(temp,"workspaces");mkdirSync(workspaces,{mode:0o700});for(const ws of this.listWorkspaceIds(sourceRoot)){const from=path.join(sourceRoot,"workspaces",ws,"conversations");if(!existsSync(from))continue;const to=path.join(workspaces,ws,"conversations");mkdirSync(to,{recursive:true,mode:0o700});for(const item of readdirSync(from)){const conversation=this.readFrom(sourceRoot,ws,item.slice(0,-5));writeSecure(path.join(to,item),JSON.stringify(conversation));}}if(existsSync(path.join(sourceRoot,"activity")))copyPrivateTree(path.join(sourceRoot,"activity"),path.join(temp,"activity"));this.validateRoot(temp);syncDirectoryTree(temp);await this.locked(()=>{if(pathEntryExists(this.root))throw new Error("restore requires a new client authority path; existing data was not changed");if(pathEntryExists(markerFile))throw new Error("restore already has a pending recovery marker");writeSecure(markerFile,JSON.stringify({schemaVersion:1,temp,manifestHash:hash(restoredManifest)}));markerPublished=true;syncAuthorityDirectory(this.parent);renameSync(temp,this.root);syncAuthorityDirectory(this.parent);rmSync(markerFile);syncAuthorityDirectory(this.parent);});return{manifestHash:hash(snapshot.manifest),fileCount:snapshot.count};}catch(error){if(existsSync(temp)){let markerOwnsTemp=markerPublished;try{if(pathEntryExists(markerFile)){const pending=JSON.parse(readSecure(markerFile)) as RestoreMarker;markerOwnsTemp ||= pending.temp===temp;}}catch{markerOwnsTemp=true;}if(!markerOwnsTemp)rmSync(temp,{recursive:true,force:true});}throw error;}}
  private readFrom(root:string,workspace:string,id:string):Conversation{assertId(id,"conversation id");const file=path.join(root,"workspaces",workspace,"conversations",`${id}.json`);this.assertConversationFile(file);const value=parseStoredConversation(JSON.parse(readSecure(file)));if(value.id!==id||value.workspaceId!==workspace)throw new Error("conversation workspace scope mismatch");return value;}
}
