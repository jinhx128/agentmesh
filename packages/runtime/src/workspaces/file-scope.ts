import path from 'node:path';
import type { Conversation, ConversationCommand } from '@agentmesh/core';
import { assertParticipantIdle, replaceParticipantEpoch, ConversationControlError } from '../conversations/lifecycle.js';
export function fileAccess(value: Conversation, memberId: string, rootId: string, relative: string): 'read' | 'edit' | null {
    const member = value.participants.find(p => p.id === memberId && p.enabled);
    if (!member || rootId !== (value.executionRootId ?? `source:${value.workspaceId}`))
        return null;
    const mode = member.permissionMode ?? value.permissionMode;
    if (mode) return mode === 'read-only' ? 'read' : 'edit'; // The filesystem checks the actual target and turn scope on every operation.
    if (path.isAbsolute(relative)) {
        if (!value.executionRoot) return null;
        relative = path.relative(value.executionRoot.path, relative);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    }
    const grants = value.fileScope?.grants.filter(g => g.participantId === memberId && g.epoch === member.sessionEpoch && (g.path === relative || g.kind === 'directory' && (!g.path || relative.startsWith(g.path + '/')))) ?? [];
    return grants.some(g => g.access === 'edit') ? 'edit' : grants.length ? 'read' : null;
}
export function configureFileScope(value: Conversation, command: Extract<ConversationCommand, {
    kind: 'files.configure';
}>): void {
    if ((value.fileScope?.revision ?? 0) !== command.expectedScopeRevision)
        throw new ConversationControlError(409, 'FILE_SCOPE_CONFLICT');
    for (const grant of command.grants)
        if (!value.participants.some(p => p.id === grant.participantId && p.enabled))
            throw new ConversationControlError(400, 'FILE_MEMBER_INVALID');
    for (const member of value.participants) {
        const old = value.fileScope?.grants.filter(g => g.participantId === member.id && g.epoch === member.sessionEpoch) ?? [], next = command.grants.filter(g => g.participantId === member.id);
        const shrinks = old.some(g => !next.some(n => n.path === g.path && n.kind === g.kind && (g.access === 'read' || n.access === 'edit')));
        if (shrinks) {
            assertParticipantIdle(value, member.id);
            const has = value.providerSessionBindings.some(b => b.participantId === member.id && b.epoch === member.sessionEpoch) || value.turns?.some(t => t.participantId === member.id && t.epoch === member.sessionEpoch);
            if (has) {
                const replace = command.replaceSessions?.find(r => r.participantId === member.id);
                if (!replace)
                    throw new ConversationControlError(409, 'SESSION_REPLACEMENT_CONFIRMATION_REQUIRED');
                replaceParticipantEpoch(value, member.id, replace.expectedEpoch);
            }
        }
    }
    value.fileScope = { revision: command.expectedScopeRevision + 1, grants: command.grants.map(g => ({ ...g, epoch: value.participants.find(p => p.id === g.participantId)!.sessionEpoch })) };
}
