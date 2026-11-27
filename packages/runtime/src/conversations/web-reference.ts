import type { Conversation, ConversationFileAction } from '@agentmesh/core';
import { readPublicText, type RoomMaterialIO } from '../rooms/materials.js';
import { visibleConversationMessages } from './context.js';

type Turn = NonNullable<Conversation['turns']>[number];
export async function readUserWebReference(value: Conversation, turn: Turn, action: Extract<ConversationFileAction, {operation: 'web.read'}>, signal?: AbortSignal, io?: RoomMaterialIO) {
    const rootId = value.executions?.find(e => e.id === turn.executionId)?.rootMessageId
        ?? value.work?.find(w => w.goal.id === turn.workItemId)?.authority.originMessageId ?? turn.messageId;
    const source = visibleConversationMessages(value, turn.participantId).find(m => m.id === rootId && !m.senderParticipantId && !m.internal && !m.supersededBy);
    const allowed = new Set<string>();
    for (const match of source?.text.matchAll(/https:\/\/[^\s<>"'`\[\]（）「」，。；]+/giu) ?? []) {
        try { const url = new URL(match[0].replace(/[).,;!?]+$/, '')); url.hash = ''; allowed.add(url.href); } catch { /* Incomplete URL in the request. */ }
    }
    const url = new URL(action.url); url.hash = '';
    const text = await readPublicText(url.href, allowed, signal, io);
    const offset = action.find ? text.toLowerCase().indexOf(action.find.toLowerCase()) : 0;
    const start = Math.max(0, offset - 512);
    return { url: url.href, ...(action.find && { found: offset >= 0 }), text: offset < 0 ? '' : text.slice(start, start + 12000), truncated: start > 0 || text.length > 12000 };
}
