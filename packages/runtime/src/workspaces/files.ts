import type { ConversationPermissionMode } from '@agentmesh/core';
import { ordinaryTarget } from './ordinary-files.js';
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, opendirSync, realpathSync, renameSync, writeFileSync, openSync, closeSync, fsyncSync, readSync, fstatSync, unlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClientWorkspace } from "../conversations/storage.js";
import { assertDirectoryIdentity } from './identity.js';
import { documentKind, MAX_DOCUMENT_INPUT, readFileContent } from '../file-content/content.js';
const MAX_PREVIEW = 256 * 1024, MAX_EDIT = 4 * 1024 * 1024;
const privateNames = new Set([".agentmesh", ".git", ".claude", ".codex", ".agents", ".ssh", ".gnupg"]);
export const fileDigest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const identity = (s: Stats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
export type WorkspaceFileEntry = {
    path: string;
    name: string;
    kind: "file" | "directory";
    size: number;
    modifiedAt: string;
};
export type WorkspaceFilePreview = {
    path: string;
    size: number;
    hash: string;
    version: string;
    mimeType: string;
    text: string | null;
    data?: string;
    truncated: boolean;
    binary: boolean;
};
export class WorkspaceFileService {
    constructor(private readonly resolveWorkspace: (id: string) => ClientWorkspace | undefined, private readonly protectedPaths: string[] = [], private readonly permissionMode?: ConversationPermissionMode) { }
    root(id: string): ClientWorkspace {
        const w = this.resolveWorkspace(id);
        if (!w || w.enabled === false)
            throw new Error("WORKSPACE_NOT_FOUND");
        assertDirectoryIdentity(w.path, w);
        const blocked = [os.homedir(), ...this.protectedPaths];
        for (const p of blocked)
            if (p === w.path || p === os.homedir() && p.startsWith(w.path + path.sep) || this.protectedPaths.includes(p) && (p.startsWith(w.path + path.sep) || w.path.startsWith(p + path.sep)))
                throw new Error("FILE_AUTHORITY_OVERLAP");
        return w;
    }
    target(id: string, relative: string, allowMissing = false, write = false): string {
        const w = this.root(id);
        if (this.permissionMode) return ordinaryTarget(w.path, relative, this.permissionMode, this.protectedPaths, write, allowMissing);
        if (typeof relative !== "string" || relative.length > 4096 || relative.includes("\\") || relative.includes("\0") || relative.includes("\uFFFD") || path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || relative && relative.split("/").some(p => !p || p === "." || p === ".." || privateNames.has(p.toLowerCase())))
            throw new Error("FILE_PATH_DENIED");
        let current = w.path;
        for (const part of relative.split("/").filter(Boolean)) {
            current = path.join(current, part);
            const s = lstatSync(current, { throwIfNoEntry: false });
            if (!s) {
                if (allowMissing && current === path.join(w.path, relative))
                    break;
                throw new Error("FILE_NOT_FOUND");
            }
            if (s.isSymbolicLink())
                throw new Error("FILE_SYMLINK_DENIED");
            if (realpathSync(current) !== current || !s.isFile() && !s.isDirectory())
                throw new Error("FILE_PATH_DENIED");
        }
        for (const p of this.protectedPaths)
            if (current === p || current.startsWith(p + path.sep))
                throw new Error("FILE_PATH_DENIED");
        return current;
    }
    list(id: string, relative = "", limit = 500): WorkspaceFileEntry[] {
        const absolute = this.target(id, relative);
        if (!lstatSync(absolute).isDirectory())
            throw new Error("FILE_NOT_DIRECTORY");
        const directory = opendirSync(absolute), result: WorkspaceFileEntry[] = [];
        let examined = 0;
        try {
            for (let item = directory.readSync(); item; item = directory.readSync()) {
                if (++examined > 4000)
                    throw new Error("FILE_LIST_LIMIT");
                if (privateNames.has(item.name.toLowerCase()) || item.name.includes("\uFFFD"))
                    continue;
                if (this.permissionMode) {
                    try { this.target(id, path.join(relative, item.name)); } catch { continue; }
                }
                const entry = lstatSync(path.join(absolute, item.name));
                if (entry.isSymbolicLink() || !entry.isFile() && !entry.isDirectory() || entry.isFile() && entry.nlink !== 1)
                    continue;
                if (result.length >= limit)
                    throw new Error("FILE_LIST_LIMIT");
                result.push({ path: [relative, item.name].filter(Boolean).join("/"), name: item.name, kind: entry.isDirectory() ? "directory" : "file", size: entry.isFile() ? entry.size : 0, modifiedAt: entry.mtime.toISOString() });
            }
        }
        finally {
            directory.closeSync();
        }
        return result.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
    }
    search(id: string, query: string, limit = 100): {
        entries: WorkspaceFileEntry[];
        truncated: boolean;
    } {
        if (!query || query.length > 200 || limit < 1 || limit > 200)
            throw new Error("FILE_SEARCH_INVALID");
        const result: WorkspaceFileEntry[] = [], queue = [""];
        let scanned = 0;
        while (queue.length) {
            const relative = queue.shift()!;
            for (const entry of this.list(id, relative)) {
                if (++scanned > 4000 || result.length >= limit)
                    return { entries: result, truncated: true };
                if (entry.name.toLowerCase().includes(query.toLowerCase()))
                    result.push(entry);
                if (entry.kind === "directory" && entry.path.split("/").length < 12 && !["node_modules", "target", "dist-node"].includes(entry.name))
                    queue.push(entry.path);
            }
        }
        return { entries: result, truncated: false };
    }
    read(id: string, relative: string, maximum = MAX_EDIT): {
        bytes: Buffer;
        version: string;
        size: number;
    } {
        const absolute = this.target(id, relative), fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const before = fstatSync(fd);
            if (!before.isFile() || before.nlink !== 1)
                throw new Error("FILE_NOT_REGULAR");
            const bytes = Buffer.alloc(Math.min(before.size, maximum));
            let offset = 0;
            while (offset < bytes.length) {
                const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
                if (!n)
                    break;
                offset += n;
            }
            if (identity(before) !== identity(fstatSync(fd)) || identity(before) !== identity(lstatSync(this.target(id, relative))))
                throw new Error("FILE_VERSION_CONFLICT");
            return { bytes: bytes.subarray(0, offset), size: before.size, version: fileDigest(identity(before)) };
        }
        finally {
            closeSync(fd);
        }
    }
    async preview(id: string, relative: string): Promise<WorkspaceFilePreview> {
        let file = this.read(id, relative, MAX_PREVIEW * 2 + 4);
        if (file.size > file.bytes.length && file.size <= MAX_DOCUMENT_INPUT && documentKind(relative, '', file.bytes)) {
            const entire = this.read(id, relative, file.size);
            if (entire.version !== file.version) throw Error('FILE_VERSION_CONFLICT');
            file = entire;
        }
        const content = await readFileContent(relative, '', file.bytes, file.size, MAX_PREVIEW, true);
        return { path: relative, size: file.size, hash: fileDigest(file.bytes), version: file.version, ...content };
    }
    write(id: string, relative: string, content: string, expectedHash: string | null): {
        path: string;
        hash: string;
        size: number;
    } {
        const absolute = this.target(id, relative, true, true);
        if (!relative || Buffer.byteLength(content) > MAX_EDIT)
            throw new Error("FILE_WRITE_INVALID");
        const verify = () => { if (this.target(id, relative, true, true) !== absolute) throw Error("FILE_VERSION_CONFLICT"); const s = lstatSync(absolute, { throwIfNoEntry: false }); if (!s) {
            if (expectedHash !== null)
                throw new Error("FILE_VERSION_CONFLICT");
        }
        else {
            const f = this.read(id, relative);
            if (expectedHash === null || f.size > MAX_EDIT || fileDigest(f.bytes) !== expectedHash)
                throw new Error("FILE_VERSION_CONFLICT");
        } };
        verify();
        const temp = path.join(path.dirname(absolute), `.agentmesh-write-${randomUUID()}`), mode = lstatSync(absolute, { throwIfNoEntry: false })?.mode ?? 0o600;
        const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, mode & 0o777);
        try {
            writeFileSync(fd, content);
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        let renamed = false;
        try {
            verify();
            renameSync(temp, absolute);
            renamed = true;
            const dir = openSync(path.dirname(absolute), constants.O_RDONLY);
            try {
                fsyncSync(dir);
            }
            finally {
                closeSync(dir);
            }
        }
        catch (error) {
            if (renamed) throw Error('FILE_WRITE_OUTCOME_UNKNOWN', {cause: error});
            throw error;
        }
        finally {
            try {
                if (!renamed) unlinkSync(temp);
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ENOENT")
                    throw e;
            }
        }
        return { path: relative, hash: fileDigest(content), size: Buffer.byteLength(content) };
    }
    delete(id: string, relative: string, expectedHash: string): void {
        this.target(id, relative, false, true);
        const file = this.read(id, relative);
        if (file.size > MAX_EDIT || fileDigest(file.bytes) !== expectedHash)
            throw new Error("FILE_VERSION_CONFLICT");
        unlinkSync(this.target(id, relative, false, true));
    }
}
