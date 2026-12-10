import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SessionDisplay } from '#shared/contracts/session-displays.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionDisplaysCollectionState {
  displayBySessionId: Record<string, SessionDisplay>;
}

const INITIAL_STATE: SessionDisplaysCollectionState = {
  displayBySessionId: {},
};

type SessionDisplaysAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionDisplaysAppliedListener>();

const sessionDisplaysCollection = defineCollection<SessionDisplaysCollectionState>({
  name: 'session-displays',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'session-displays-snapshot') {
      draft.displayBySessionId = message.sessions;
      return;
    }
    if (message.type !== 'session-displays-changed') return;
    if (message.display === null) {
      delete draft.displayBySessionId[message.id];
      return;
    }
    draft.displayBySessionId[message.id] = message.display;
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function displayOf(sessionId: string): SessionDisplay | null {
  return sessionDisplaysCollection.state.displayBySessionId[sessionId] ?? null;
}

export function onSessionDisplaysApplied(listener: SessionDisplaysAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionDisplaysCollection;
