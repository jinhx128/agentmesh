import type { createConversationApi } from '../../packages/runtime/src/conversations/api.js';
import type { ConversationClient } from '../../packages/sdk/src/client.js';

/** Seed the persisted shape used by conversations created before permission modes.
 * These synthetic CLIs exercise the original adapter and its historical native store. */
export async function createLegacyConversation(api: ReturnType<typeof createConversationApi>, client: ConversationClient,
  input: Parameters<ConversationClient['create']>[0]) {
  const receipt = await client.create(input);
  await api.update(input.workspaceId, receipt.conversationId, value => {
    delete value.permissionMode;
    delete value.executionRoot;
    value.executionRootId = null;
    // Read-only teams keep commands offline unless allowed; OpenCode and Antigravity fixtures need it allowed to run at all.
    value.commandNetwork ??= true;
  }, 'fixture.legacy-conversation');
  return receipt;
}
