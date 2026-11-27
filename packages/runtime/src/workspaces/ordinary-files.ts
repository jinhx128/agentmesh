import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ConversationPermissionMode } from '@agentmesh/core';
import { agentMeshConfigPath, agentMeshDataPath } from '../home.js';

const reserved = new Set(['.git', '.agentmesh', '.codex', '.claude', '.agents', '.opencode', '.gemini', '.ssh', '.gnupg', '.aws', '.config', '.local', '.npmrc', '.netrc', '.env', '.npm', '.kube', '.docker', '.antigravity', '.claude.json', '.git-credentials', '.gitconfig', '.pypirc']);
const privateEnvironment = ['AGENTMESH_RUNTIME_DIRECTORY', 'CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR', 'OPENCODE_CONFIG_DIR', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG'];
const folded = (p: string) => p.normalize('NFC').toLowerCase();
const inside = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);

function blockedName(part: string) {
    return reserved.has(part) || part.startsWith('.env.') || /^agentmesh-(intent-classifier|command|install)-/.test(part);
}

/** Check the whole resolved path, including the selected root. Only a checkout's
 * own source subtree can be read inside a known provider storage namespace. */
export function ordinaryTarget(root: string, requested: string, mode: ConversationPermissionMode, protectedPaths: readonly string[], write: boolean, allowMissing: boolean) {
    if (requested.length > 4096 || /[\\\0\uFFFD]/.test(requested) || requested.split('/').some(part => part === '..' || part === '.') || /^[a-zA-Z]:/.test(requested)) throw Error('FILE_PATH_DENIED');
    const candidate = path.resolve(root, requested);
    const dataRoot = agentMeshDataPath();
    const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
    const codexTrees = path.join(codexHome, 'worktrees');
    const checkoutParts = path.relative(codexTrees, root).split(path.sep);
    const codexCheckout = inside(root, codexTrees) && checkoutParts.length >= 2 && checkoutParts.every(part => part && !part.startsWith('.'));
    // GitWorktreeService creates execution-v1/<workspace id>/wt-<digest> alongside the authority root.
    const managedCheckout = protectedPaths.some(authority => path.dirname(path.dirname(path.dirname(root))) === path.dirname(authority)
        && path.basename(path.dirname(path.dirname(root))) === 'execution-v1' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(path.basename(path.dirname(root)))
        && /^wt-[a-f0-9]{40}$/.test(path.basename(root)));
    const envPaths = privateEnvironment.flatMap(key => process.env[key] && path.isAbsolute(process.env[key]!) ? [{ key, dir: path.resolve(process.env[key]!) }] : []);
    const protectedRoots = [...protectedPaths, agentMeshConfigPath(), path.join(os.homedir(), 'Library')];
    function assertOrdinary(target: string) {
        const value = folded(target);
        const inSelectedTree = inside(target, root) && (codexCheckout || managedCheckout);
        const privateRoots = [...protectedRoots];
        if (!(inSelectedTree && managedCheckout)) privateRoots.push(dataRoot);
        for (const {key, dir} of envPaths) {
            if (inSelectedTree && codexCheckout && key === 'CODEX_HOME') continue;
            privateRoots.push(dir);
        }
        if (privateRoots.some(p => inside(value, folded(path.resolve(p))) || value.startsWith(folded(path.resolve(p)) + '.'))) throw Error('FILE_PATH_DENIED');
        const parts = (inSelectedTree ? path.relative(root, target) : target).split(path.sep);
        if (parts.some(p => blockedName(folded(p))) || /^\/(?:dev|proc|sys)(?:\/|$)/.test(value)) throw Error('FILE_PATH_DENIED');
    }
    assertOrdinary(root);
    assertOrdinary(candidate);
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat && !allowMissing) throw Error('FILE_NOT_FOUND');
    const target = stat ? realpathSync(candidate) : path.join(realpathSync(path.dirname(candidate)), path.basename(candidate));
    assertOrdinary(target);
    if (write && (mode === 'read-only' || mode === 'workspace-write' && !inside(target, root) || target === root)) throw Error('FILE_SCOPE_DENIED');
    const actual = lstatSync(target, { throwIfNoEntry: false });
    if (actual && !actual.isDirectory() && !(actual.isFile() && actual.nlink === 1)) throw Error('FILE_PATH_DENIED');
    return target;
}
