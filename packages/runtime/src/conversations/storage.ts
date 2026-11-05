import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, readdirSync, openSync, closeSync, fsyncSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConversationSchema, type Conversation } from "@agentmesh/core";
import { writeFileAtomic } from "../packet/io.js";
import { withRoomTransaction } from "../rooms/transactions.js";

export const CLIENT_DATA_SCHEMA_VERSION = 1 as const;
export type ConversationStorageOptions = { root?: string };
export type ClientManifest = { schemaVersion: 1; clientId: string; createdAt: string; updatedAt: string };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const manifestKeys = new Set(["schemaVersion", "clientId", "createdAt", "updatedAt"]);
function parseManifest(value: unknown): ClientManifest { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid client manifest"); const v = value as Record<string, unknown>; if (v.schemaVersion !== 1 || typeof v.clientId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v.clientId) || typeof v.createdAt !== "string" || Number.isNaN(Date.parse(v.createdAt)) || typeof v.updatedAt !== "string" || Number.isNaN(Date.parse(v.updatedAt)) || Object.keys(v).some(k => !manifestKeys.has(k))) throw new Error("unsupported client manifest"); return v as ClientManifest; }
function secureDir(dir: string): void { const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) throw new Error("client authority permissions or identity are invalid"); }
function secureFile(file: string): void { const st = lstatSync(file); if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) throw new Error("client authority file permissions or identity are invalid"); }
function readSecure(file: string): string { secureFile(file); return readFileSync(file, "utf8"); }
function writeSecure(file: string, body: string): void { writeFileAtomic(file, body); chmodSync(file, 0o600); }
function assertId(value: string, label: string): void { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(value)) throw new Error(`invalid ${label}`); }

async function withSiblingLock<T>(root:string, fn:()=>Promise<T>):Promise<T>{const lock=`${root}.restore.lock`;let owned=false;try{try{mkdirSync(lock,{mode:0o700});owned=true;}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;throw new Error("client authority restore is busy");}return await fn();}finally{if(owned){try{rmSync(lock,{recursive:true,force:true});}catch{}}}}

export class ConversationStorage {
  readonly root: string; readonly manifestPath: string;
  constructor(options: ConversationStorageOptions = {}) { this.root = path.resolve(options.root ?? path.join(os.homedir(), ".local", "share", "agentmesh", "client-v1")); this.manifestPath = path.join(this.root, "manifest.json"); }
  private ensureRoot(): void { mkdirSync(this.root, { recursive: true, mode: 0o700 }); secureDir(this.root); }
  initialize(): ClientManifest {
    this.ensureRoot(); if (existsSync(this.manifestPath)) { if (!existsSync(path.join(this.root,"call-run-index.json"))) writeSecure(path.join(this.root,"call-run-index.json"),JSON.stringify({schemaVersion:1,entries:[]})); return this.readManifest(); }
    const lock = path.join(this.root, ".init.lock"); let fd: number | undefined; let owner = false;
    try { try { fd = openSync(lock, "wx", 0o600); owner = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; for (let i = 0; i < 100 && !existsSync(this.manifestPath); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); if (existsSync(this.manifestPath)) return this.readManifest(); throw new Error("client authority initialization is busy"); } const again = existsSync(this.manifestPath) ? this.readManifest() : null; if (again) return again; const manifest: ClientManifest = { schemaVersion: 1, clientId: randomUUID(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }; writeSecure(this.manifestPath, JSON.stringify(manifest)); writeSecure(path.join(this.root,"call-run-index.json"),JSON.stringify({schemaVersion:1,entries:[]})); return manifest; }
    finally { if (fd !== undefined) closeSync(fd); if (owner) { try { if (existsSync(lock)) rmSync(lock); } catch {} } }
  }
  readManifest(): ClientManifest { this.ensureRoot(); if (!existsSync(this.manifestPath)) throw new Error("client authority manifest not initialized"); return parseManifest(JSON.parse(readSecure(this.manifestPath))); }
  workspacePath(workspaceId: string): string { assertId(workspaceId, "workspace id"); return path.join(this.root, "workspaces", workspaceId); }
  conversationPath(workspaceId: string, id: string): string { assertId(id, "conversation id"); return path.join(this.workspacePath(workspaceId), "conversations", `${id}.json`); }
  private assertConversationFile(file: string): void { secureFile(file); }
  async save(conversation: Conversation): Promise<void> {
    const value = ConversationSchema.parse(conversation); this.initialize(); await withRoomTransaction(this.root, () => { const dir = this.workspacePath(value.workspaceId), conversations = path.join(dir, "conversations"); mkdirSync(conversations, { recursive: true, mode: 0o700 }); secureDir(dir); secureDir(conversations); writeSecure(this.conversationPath(value.workspaceId, value.id), JSON.stringify(value)); const index = path.join(this.root, "call-run-index.json"); if (!existsSync(index)) writeSecure(index, JSON.stringify({ schemaVersion: 1, entries: [] })); const manifest = this.readManifest(); writeSecure(this.manifestPath, JSON.stringify({ ...manifest, updatedAt: new Date().toISOString() })); });
  }
  private listWorkspaceIds(): string[] { const dir = path.join(this.root, "workspaces"); if (!existsSync(dir)) return []; secureDir(dir); return readdirSync(dir).filter(name => /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(name)); }
  read(id: string): Conversation { this.readManifest(); for (const workspace of this.listWorkspaceIds()) { const file = this.conversationPath(workspace, id); if (existsSync(file)) { this.assertConversationFile(file); return ConversationSchema.parse(JSON.parse(readSecure(file))); } } throw new Error("conversation not found"); }
  list(): Conversation[] { this.readManifest(); const result: Conversation[] = []; for (const workspace of this.listWorkspaceIds()) { const dir = path.join(this.workspacePath(workspace), "conversations"); if (!existsSync(dir)) continue; secureDir(dir); for (const name of readdirSync(dir)) { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(name)) throw new Error("invalid conversation file name"); const value=ConversationSchema.parse(JSON.parse(readSecure(path.join(dir, name)))); if(value.id!==name.slice(0,-5)||value.workspaceId!==workspace) throw new Error("conversation workspace scope mismatch"); result.push(value); } } return result; }
  async backup(destination: string): Promise<{ path: string; manifestHash: string; fileCount: number }> {
    this.readManifest(); const target = path.resolve(destination), rootReal = path.resolve(this.root); if (target === rootReal || target.startsWith(`${rootReal}${path.sep}`)) throw new Error("backup destination cannot be inside client authority");
    if (existsSync(target)) { secureDir(target); if (readdirSync(target).length) throw new Error("backup destination must be empty"); } else mkdirSync(target, { recursive: true, mode: 0o700 });
    await withRoomTransaction(this.root, () => { const manifest = this.readManifest(); writeSecure(path.join(target, "manifest.json"), JSON.stringify(manifest)); if (existsSync(path.join(this.root,"call-run-index.json"))) writeSecure(path.join(target,"call-run-index.json"),readSecure(path.join(this.root,"call-run-index.json"))); const outRoot = path.join(target, "workspaces"); mkdirSync(outRoot, { recursive: true, mode: 0o700 }); secureDir(outRoot); let count = 1; for (const workspace of this.listWorkspaceIds()) { const source = path.join(this.workspacePath(workspace), "conversations"); if (!existsSync(source)) continue; secureDir(source); const out = path.join(outRoot, workspace, "conversations"); mkdirSync(out, { recursive: true, mode: 0o700 }); secureDir(path.dirname(out)); secureDir(out); for (const item of readdirSync(source)) { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(item)) throw new Error("invalid conversation backup file"); const file = path.join(source, item); this.assertConversationFile(file); const value = ConversationSchema.parse(JSON.parse(readSecure(file))); if (value.id !== item.slice(0, -5) || value.workspaceId !== workspace) throw new Error("conversation backup scope mismatch"); writeSecure(path.join(out, item), JSON.stringify(value)); count++; } } }); return { path: target, manifestHash: hash(this.readManifest()), fileCount: 1 + (existsSync(path.join(target,"call-run-index.json")) ? 1 : 0) + readdirSync(path.join(target,"workspaces")).flatMap(workspace=>{const dir=path.join(target,"workspaces",workspace,"conversations");return existsSync(dir)?readdirSync(dir):[]}).length };
  }
  async restore(source: string): Promise<{ manifestHash: string; fileCount: number }> {
    const sourceRoot = path.resolve(source); secureDir(sourceRoot); const sourceManifest = path.join(sourceRoot, "manifest.json"); if (!existsSync(sourceManifest)) throw new Error("backup manifest not found");
    const manifest = parseManifest(JSON.parse(readSecure(sourceManifest))); const temp = `${this.root}.restore-${randomUUID()}`; mkdirSync(temp, { recursive: true, mode: 0o700 });
    try {
      writeSecure(path.join(temp, "manifest.json"), JSON.stringify({ ...manifest, updatedAt: new Date().toISOString() }));
      if (existsSync(path.join(sourceRoot,"call-run-index.json"))) writeSecure(path.join(temp,"call-run-index.json"),readSecure(path.join(sourceRoot,"call-run-index.json")));
      const sourceWorkspaces = path.join(sourceRoot, "workspaces"); let count = 1 + (existsSync(path.join(sourceRoot,"call-run-index.json")) ? 1 : 0); const ids = new Set<string>();
      if (existsSync(sourceWorkspaces)) { secureDir(sourceWorkspaces); for (const workspace of readdirSync(sourceWorkspaces)) { assertId(workspace, "workspace id"); const from = path.join(sourceWorkspaces, workspace, "conversations"); if (!existsSync(from)) continue; secureDir(from); const to = path.join(temp, "workspaces", workspace, "conversations"); mkdirSync(to, { recursive: true, mode: 0o700 }); secureDir(path.dirname(to)); secureDir(to); for (const item of readdirSync(from)) { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}\.json$/.test(item)) throw new Error("invalid backup file name"); const file = path.join(from, item); this.assertConversationFile(file); const value = ConversationSchema.parse(JSON.parse(readSecure(file))); if (value.id !== item.slice(0, -5) || value.workspaceId !== workspace || ids.has(value.id)) throw new Error("duplicate or out-of-scope backup conversation"); ids.add(value.id); writeSecure(path.join(to, item), JSON.stringify(value)); count++; } } }
      return await withSiblingLock(this.root, async () => {
        this.ensureRoot(); const business = readdirSync(this.root).filter(name => !name.startsWith(".") && name !== "locks"); if (business.length) throw new Error("restore requires an empty stopped client authority; existing data was not changed");
        const marker = `${this.root}.restore-marker`; writeSecure(marker, JSON.stringify({ schemaVersion: 1, temp, createdAt: new Date().toISOString() })); const quarantine = `${this.root}.old-${randomUUID()}`;
        renameSync(this.root, quarantine); renameSync(temp, this.root); rmSync(quarantine, { recursive: true, force: true }); rmSync(marker, { force: true }); return { manifestHash: hash(manifest), fileCount: count };
      });
    } catch (error) { if (existsSync(temp)) rmSync(temp, { recursive: true, force: true }); throw error; }
  }
}
