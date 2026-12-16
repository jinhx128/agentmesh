import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { createReadStream } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { storageDirectory, readStorageFile, writeStorageFile, replaceStorageFile, withStorageTransaction, syncStorageDirectory } from "../fs/transactions.js";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const UploadInput = z.strictObject({ requestId: Id, name: z.string().min(1).max(255).refine(value => !value.includes("\0")), mimeType: z.string().min(1).max(160).refine(value => !/[\r\n\0]/.test(value)), size: z.number().int().nonnegative().max(128 * 1024 * 1024), contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const Metadata = z.strictObject({ schemaVersion: z.literal(1), id: Id, workspaceId: Id, conversationId: Id, input: UploadInput, digest: z.string(), offset: z.number().int().nonnegative(), state: z.enum(["open", "ready", "cancelled"]), contentHash: z.string().nullable(), chunks: z.array(z.strictObject({ offset: z.number(), size: z.number(), hash: z.string() })).max(1024) });
type Meta = z.infer<typeof Metadata>;
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export class ConversationAttachmentStore {
    constructor(private readonly root: string) { }
    private directory(workspaceId: string, conversationId: string, id?: string, create = false) { Id.parse(workspaceId); Id.parse(conversationId); if (id)
        Id.parse(id); try {
        return storageDirectory(this.root, ["activity", "attachments", workspaceId, conversationId, ...(id ? [id] : [])], create);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            throw new Error("UPLOAD_NOT_FOUND");
        throw error;
    } }
    private locked<T>(operation: () => T): Promise<T> { return withStorageTransaction(path.dirname(this.root), operation); }
    private metadata(directory: string): Meta { try {
        const file = path.join(directory, "upload.json");
        this.assertFile(file);
        if (lstatSync(file).size > 512 * 1024)
            throw new Error("UPLOAD_METADATA_TOO_LARGE");
        return Metadata.parse(JSON.parse(readStorageFile(file).toString("utf8")));
    }
    catch (error) {
        if (!existsSync(path.join(directory, "upload.json")))
            throw new Error("UPLOAD_NOT_FOUND");
        throw error;
    } }
    private save(directory: string, meta: Meta) { const temp = path.join(directory, `.upload-${randomUUID()}.tmp`); writeStorageFile(temp, JSON.stringify(meta)); replaceStorageFile(temp, path.join(directory, "upload.json")); }
    async begin(workspaceId: string, conversationId: string, input: z.infer<typeof UploadInput>) {
        const parsed = UploadInput.parse(input), digest = hash(JSON.stringify(parsed)), id = `att-${hash(JSON.stringify([workspaceId, conversationId, parsed.requestId])).slice(0, 40)}`;
        return this.locked(() => {
            const parent = this.directory(workspaceId, conversationId, undefined, true), dir = path.join(parent, id), file = path.join(dir, "upload.json");
            if (existsSync(file)) {
                const old = this.metadata(dir);
                if (old.digest !== digest)
                    throw new Error("UPLOAD_REQUEST_CONFLICT");
                return { id, offset: old.offset, state: old.state };
            }
            const folders = readdirSync(parent).filter(name => name.startsWith("att-") && name !== id);
            if (folders.length >= 128)
                throw new Error("ATTACHMENT_QUOTA_EXCEEDED");
            const entries = folders.filter(name => existsSync(path.join(parent, name, "upload.json"))).map(name => this.metadata(path.join(parent, name)));
            if (entries.length >= 128 || entries.filter(meta => meta.state !== "cancelled").reduce((sum, meta) => sum + meta.input.size, 0) + parsed.size > 512 * 1024 * 1024)
                throw new Error("ATTACHMENT_QUOTA_EXCEEDED");
            this.directory(workspaceId, conversationId, id, true);
            const part = path.join(dir, "bytes.part");
            let fd: number;
            try { fd = openSync(part, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
                // Only an empty private file can precede metadata creation. Unknown bytes are evidence.
                this.assertFile(part);
                fd = openSync(part, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0 || readdirSync(dir).some(name => name !== "bytes.part")) {
                    closeSync(fd); throw new Error("UPLOAD_INITIALIZATION_UNKNOWN");
                }
            }
            fsyncSync(fd);
            closeSync(fd);
            const meta: Meta = { schemaVersion: 1, id, workspaceId, conversationId, input: parsed, digest, offset: 0, state: "open", contentHash: null, chunks: [] };
            writeStorageFile(file, JSON.stringify(meta));
            return { id, offset: 0, state: "open" };
        });
    }
    async status(workspaceId: string, conversationId: string, id: string) { return this.locked(() => { const meta = this.metadata(this.directory(workspaceId, conversationId, id)); return { id, offset: meta.offset, size: meta.input.size, state: meta.state }; }); }
    async chunk(workspaceId: string, conversationId: string, id: string, offset: number, bytes: Buffer) {
        if (!Number.isSafeInteger(offset) || offset < 0 || !bytes.length || bytes.length > 128 * 1024)
            throw new Error("UPLOAD_CHUNK_INVALID");
        return this.locked(() => {
            const dir = this.directory(workspaceId, conversationId, id), meta = this.metadata(dir);
            if (meta.state === "cancelled")
                throw new Error("UPLOAD_CANCELLED");
            if (meta.state !== "open")
                throw new Error("UPLOAD_NOT_OPEN");
            const digest = hash(bytes), old = meta.chunks.find(chunk => chunk.offset === offset);
            if (old) {
                if (old.size !== bytes.length || old.hash !== digest)
                    throw new Error("UPLOAD_CHUNK_CONFLICT");
                return { id, offset: meta.offset };
            }
            if (meta.chunks.length >= 1024)
                throw new Error("UPLOAD_CHUNK_LIMIT");
            if (offset !== meta.offset || offset + bytes.length > meta.input.size)
                throw new Error("UPLOAD_OFFSET_CONFLICT");
            const fd = openSync(path.join(dir, "bytes.part"), constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1 || stat.size < meta.offset)
                    throw new Error("UPLOAD_FILE_IDENTITY");
                if (stat.size > meta.offset)
                    ftruncateSync(fd, meta.offset);
                let written = 0;
                while (written < bytes.length)
                    written += writeSync(fd, bytes, written, bytes.length - written, offset + written);
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            meta.offset += bytes.length;
            meta.chunks.push({ offset, size: bytes.length, hash: digest });
            this.save(dir, meta);
            return { id, offset: meta.offset };
        });
    }
    async complete(workspaceId: string, conversationId: string, id: string) {
        const prepared = await this.locked(() => {
            const dir = this.directory(workspaceId, conversationId, id), meta = this.metadata(dir);
            if (meta.state === "cancelled")
                throw new Error("UPLOAD_CANCELLED");
            if (meta.offset !== meta.input.size)
                throw new Error("UPLOAD_INCOMPLETE");
            const source = path.join(dir, existsSync(path.join(dir, "blob")) ? "blob" : "bytes.part");
            this.assertFile(source);
            const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK), stat = fstatSync(fd);
            if (stat.size !== meta.input.size) {
                closeSync(fd);
                throw new Error("UPLOAD_INCOMPLETE");
            }
            return { dir, meta, fd, identity: { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs } };
        });
        const digest = createHash("sha256");
        for await (const chunk of createReadStream("", { fd: prepared.fd, autoClose: true }))
            digest.update(chunk);
        const contentHash = digest.digest("hex");
        return this.locked(() => {
            const meta = this.metadata(prepared.dir);
            if (meta.input.contentHash && meta.input.contentHash !== contentHash) throw new Error("UPLOAD_HASH_MISMATCH");
            if (meta.state === "cancelled")
                throw new Error("UPLOAD_CANCELLED");
            const part = path.join(prepared.dir, "bytes.part"), blob = path.join(prepared.dir, "blob"), source = existsSync(blob) ? blob : part;
            this.assertFile(source);
            const stat = lstatSync(source);
            if (stat.dev !== prepared.identity.dev || stat.ino !== prepared.identity.ino || stat.size !== prepared.identity.size || stat.mtimeMs !== prepared.identity.mtimeMs || meta.digest !== prepared.meta.digest)
                throw new Error("ATTACHMENT_CONTENT_CHANGED");
            if (meta.contentHash && meta.contentHash !== contentHash)
                throw new Error("ATTACHMENT_CONTENT_CHANGED");
            if (source === part) {
                renameSync(part, blob);
                if (!syncStorageDirectory(prepared.dir))
                    throw new Error("UPLOAD_SYNC_FAILED");
            }
            meta.state = "ready";
            meta.contentHash = contentHash;
            this.save(prepared.dir, meta);
            return { id, name: meta.input.name, mimeType: meta.input.mimeType, size: meta.input.size, contentHash };
        });
    }
    async cancel(workspaceId: string, conversationId: string, id: string) { return this.locked(() => { const dir = this.directory(workspaceId, conversationId, id), meta = this.metadata(dir); if (meta.state === "ready")
        throw new Error("UPLOAD_ALREADY_READY"); meta.state = "cancelled"; this.save(dir, meta); const part = path.join(dir, "bytes.part"); if (existsSync(part)) {
        this.assertFile(part);
        unlinkSync(part);
        syncStorageDirectory(dir);
    } return { id, state: "cancelled" }; }); }
    async remove(workspaceId: string, conversationId: string, id: string): Promise<void> { await this.locked(() => {
        let dir: string;
        try { dir = this.directory(workspaceId, conversationId, id); }
        catch (error) { if ((error as Error).message === "UPLOAD_NOT_FOUND") return; throw error; }
        if (!existsSync(dir)) return;
        const stat = lstatSync(dir); if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(dir) !== path.resolve(dir)) throw new Error("ATTACHMENT_DIRECTORY_UNSAFE");
        rmSync(dir, { recursive: true, force: false });
    }); }
    async removeConversationArtifacts(workspaceId: string, conversationId: string): Promise<void> { await this.locked(() => {
        let root: string;
        try { root = this.directory(workspaceId, conversationId); }
        catch (error) { if ((error as Error).message === "UPLOAD_NOT_FOUND") return; throw error; }
        const stat = lstatSync(root); if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(root) !== path.resolve(root)) throw new Error("ATTACHMENT_DIRECTORY_UNSAFE");
        rmSync(root, { recursive: true, force: false });
    }); }
    async read(workspaceId: string, conversationId: string, id: string): Promise<Buffer> { return this.locked(() => { const dir = this.directory(workspaceId, conversationId, id), meta = this.metadata(dir); if (meta.state !== "ready")
        throw new Error("ATTACHMENT_NOT_READY"); const blob = path.join(dir, "blob"); this.assertFile(blob); if (lstatSync(blob).size !== meta.input.size)
        throw new Error("ATTACHMENT_CONTENT_CHANGED"); const fd = openSync(blob, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); try {
        const bytes = readFileSync(fd);
        if (hash(bytes) !== meta.contentHash)
            throw new Error("ATTACHMENT_CONTENT_CHANGED");
        return bytes;
    }
    finally {
        closeSync(fd);
    } }); }
    private assertFile(file: string) { const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || process.getuid && stat.uid !== process.getuid())
        throw new Error("ATTACHMENT_FILE_IDENTITY"); }
}
