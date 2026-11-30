import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionPreviewsCollectionState {
  portBySessionId: Record<string, number>;
}

const INITIAL_STATE: SessionPreviewsCollectionState = {
  portBySessionId: {},
};

type SessionPreviewsAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionPreviewsAppliedListener>();

const sessionPreviewsCollection = defineCollection<SessionPreviewsCollectionState>({
  name: 'session-previews',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'session-previews-snapshot') {
      draft.portBySessionId = message.ports;
      return;
    }
    if (message.type !== 'session-preview-changed') return;
    if (message.port === null) {
      delete draft.portBySessionId[message.id];
      return;
    }
    draft.portBySessionId[message.id] = message.port;
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function previewPortOf(sessionId: string): number | null {
  return sessionPreviewsCollection.state.portBySessionId[sessionId] ?? null;
}

export function sessionIdsWithPreview(): string[] {
  return Object.keys(sessionPreviewsCollection.state.portBySessionId);
}

export function onSessionPreviewsApplied(listener: SessionPreviewsAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionPreviewsCollection;
