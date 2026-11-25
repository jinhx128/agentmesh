import { readFileContent } from '../file-content/content.js';
import { z } from 'zod';
import { fileDigest, WorkspaceFileService } from './files.js';
const Input = z.strictObject({ operation: z.enum(['read', 'write', 'delete', 'list', 'check']), path: z.string().max(4096), content: z.string().max(4 * 1024 * 1024).optional(), expectedHash: z.string().nullable().optional(), contains: z.string().max(1000).optional() });
export type FileToolFact = {
    operation: string;
    path: string;
    access: 'read' | 'edit';
    hash: string;
    passed?: boolean;
};
export class ConversationFileTools {
    constructor(private files: WorkspaceFileService, private workspaceId: string, private access: (p: string) => 'read' | 'edit' | null, private receipt: (f: FileToolFact) => Promise<void>) { }
    async call(raw: unknown): Promise<unknown> { const input = Input.parse(raw), level = this.access(input.path); if (!level)
        throw Error('FILE_SCOPE_DENIED'); if (input.operation === 'list') {
        if (level !== 'read' && level !== 'edit')
            throw Error('FILE_SCOPE_DENIED');
        const entries = this.files.list(this.workspaceId, input.path);
        await this.receipt({ operation: 'list', path: input.path, access: level, hash: fileDigest(JSON.stringify(entries)) });
        return { entries: entries.filter(e => !!this.access(e.path)) };
    } if (input.operation === 'read') {
        const value = this.files.read(this.workspaceId, input.path);
        const content = await readFileContent(input.path, '', value.bytes, value.size, 4 * 1024 * 1024);
        await this.receipt({ operation: 'read', path: input.path, access: level, hash: fileDigest(value.bytes) });
        return { ...content, hash: fileDigest(value.bytes), version: value.version, size: value.size };
    } if (['write', 'delete'].includes(input.operation) && level !== 'edit')
        throw Error('FILE_SCOPE_DENIED'); if (input.operation === 'write') {
        const result = this.files.write(this.workspaceId, input.path, input.content ?? '', input.expectedHash ?? null);
        await this.receipt({ operation: 'write', path: input.path, access: level, hash: result.hash });
        return result;
    } if (input.operation === 'delete') {
        this.files.delete(this.workspaceId, input.path, input.expectedHash ?? '');
        await this.receipt({ operation: 'delete', path: input.path, access: level, hash: input.expectedHash ?? '' });
        return { deleted: true, path: input.path };
    }
        const value = this.files.read(this.workspaceId, input.path), hash = fileDigest(value.bytes);
        const passed = input.contains === undefined || (await readFileContent(input.path, '', value.bytes, value.size, 4 * 1024 * 1024)).text?.includes(input.contains) === true;
        await this.receipt({ operation: 'check', path: input.path, access: level, hash, passed });
        return { passed, hash, version: value.version };
    }
}
