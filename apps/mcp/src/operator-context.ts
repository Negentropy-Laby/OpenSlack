import {
  appendMessage,
  getThread,
  listThreads,
  renderMessage,
  type ConversationStatus,
} from '@openslack/collaboration';
import {
  createActionRegistry,
  createConversationStoreBinding,
  createLLMPlannerProviderRegistry,
  listRegisteredActions,
  type ConversationListOptions,
  type ConversationStoreAdapter,
} from '@openslack/operator';
import type { OperatorApplicationContextPort } from './context.js';

const STATUSES = new Set<string>(['open', 'active', 'paused', 'completed', 'archived']);

function collaborationConversationAdapter(workspaceRoot: string): ConversationStoreAdapter {
  return Object.freeze({
    listThreads(options?: ConversationListOptions) {
      const status = options?.status;
      const filtered = status && STATUSES.has(status) ? (status as ConversationStatus) : undefined;
      return listThreads({
        ...(filtered === undefined ? {} : { status: filtered }),
        rootDir: workspaceRoot,
      }).map((thread) => ({
        id: thread.id,
        title: thread.title,
        status: thread.status,
        participantCount: thread.participants.length,
        lastActivity: thread.updatedAt,
      }));
    },
    getThread(threadId: string) {
      const result = getThread(threadId, workspaceRoot);
      if (!result) return null;
      return {
        id: result.thread.id,
        title: result.thread.title,
        status: result.thread.status,
        createdAt: result.thread.createdAt,
        updatedAt: result.thread.updatedAt,
        participants: result.thread.participants.map((participant) => participant.displayName),
        linkedObjects: result.thread.linkedObjects.map((object) => `${object.kind}:${object.id}`),
        messages: result.messages.map(renderMessage),
      };
    },
    appendMessage(threadId: string, authorId: string, text: string) {
      const message = appendMessage(
        threadId,
        { kind: 'user_message', threadId, authorId, text },
        workspaceRoot,
      );
      return { messageId: message.id, threadId: message.threadId };
    },
  });
}

/** Read-only Operator registries with the canonical Collaboration conversation adapter. */
export function createReadOnlyOperatorApplicationContext(
  workspaceRoot: string,
): OperatorApplicationContextPort {
  const actionRegistry = createActionRegistry(listRegisteredActions());
  const llmProviderRegistry = createLLMPlannerProviderRegistry();
  const conversationStore = createConversationStoreBinding();
  conversationStore.bind(collaborationConversationAdapter(workspaceRoot));
  return Object.freeze({ actionRegistry, llmProviderRegistry, conversationStore });
}
