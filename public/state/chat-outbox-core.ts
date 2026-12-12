import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { ChatOutboxEntry } from '#shared/contracts/session.ts';
import type { CollectionHelpers } from './define-collection.ts';

export interface ChatOutboxCollectionState {
  bySessionId: Record<string, ChatOutboxEntry[]>;
}

export const INITIAL_CHAT_OUTBOX_STATE: ChatOutboxCollectionState = {
  bySessionId: {},
};

function cloneOutboxEntry(entry: ChatOutboxEntry): ChatOutboxEntry {
  return {
    ...entry,
    attachments: [...entry.attachments],
  };
}

export function applyChatOutboxServerMessage(
  draft: ChatOutboxCollectionState,
  message: ServerMessage,
  helpers: CollectionHelpers<ChatOutboxCollectionState>,
): void {
  if (message.type === 'snapshot') {
    const nextBySessionId: Record<string, ChatOutboxEntry[]> = {};
    for (const row of message.sessions) {
      if (!row.chatOutbox || row.chatOutbox.length === 0) continue;
      nextBySessionId[row.id] = row.chatOutbox.map(cloneOutboxEntry);
    }
    helpers.replace({ bySessionId: nextBySessionId });
    return;
  }
  if (message.type === 'session-status') {
    if (message.chatOutbox === undefined) return;
    if (message.chatOutbox.length === 0) {
      delete draft.bySessionId[message.id];
      return;
    }
    draft.bySessionId[message.id] = message.chatOutbox.map(cloneOutboxEntry);
    return;
  }
  if (message.type === 'session-removed') {
    delete draft.bySessionId[message.id];
  }
}
