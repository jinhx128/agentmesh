import { z } from "zod";
const Id = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const RelativeFilePath = z.string().max(4096).refine(p => !p.includes('\\') && !p.includes('\0') && !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && (!p || p.split('/').every(s => s !== '.' && s !== '..' && s !== '')), 'unsafe relative path');
export const FileGrantInput = z.strictObject({ participantId: Id, path: RelativeFilePath, kind: z.enum(['file', 'directory']), access: z.enum(['read', 'edit']) });
export const ExecutionRootSchema = z.strictObject({ id: Id, path: z.string().min(1), dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(), volumeId: z.string().uuid().optional(), birthtimeMs: z.number().positive().optional(), kind: z.enum(['source', 'worktree']), workspaceId: Id });
export const FileScopeSchema = z.strictObject({ revision: z.number().int().nonnegative(), grants: z.array(FileGrantInput.extend({ epoch: z.number().int().positive() })).max(128) });
export const FileSourceSchema = z.strictObject({ rootId: Id, path: z.union([RelativeFilePath, z.string().max(4096).regex(/^\/(?!.*(?:^|\/)(?:\.|\.\.)(?:\/|$))[^\0\\]+$/)]), access: z.enum(['read', 'edit']), hash: z.string().regex(/^[a-f0-9]{64}$/) });
