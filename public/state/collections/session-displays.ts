import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SessionDisplay, SessionDisplayState } from '#shared/contracts/session-displays.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionDisplaysCollectionState {
  stateBySessionId: Record<string, SessionDisplayState>;
}

const INITIAL_STATE: SessionDisplaysCollectionState = {
  stateBySessionId: {},
};

type SessionDisplaysAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionDisplaysAppliedListener>();

const sessionDisplaysCollection = defineCollection<SessionDisplaysCollectionState>({
  name: 'session-displays',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'session-displays-snapshot') {
      draft.stateBySessionId = message.sessions;
      return;
    }
    if (message.type !== 'session-displays-changed') return;
    if (message.display === null && message.closedAt === null) {
      delete draft.stateBySessionId[message.id];
      return;
    }
    draft.stateBySessionId[message.id] = { display: message.display, closedAt: message.closedAt };
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function displayOf(sessionId: string): SessionDisplay | null {
  return sessionDisplaysCollection.state.stateBySessionId[sessionId]?.display ?? null;
}

export function displayClosedAtOf(sessionId: string): number | null {
  return sessionDisplaysCollection.state.stateBySessionId[sessionId]?.closedAt ?? null;
}

export function onSessionDisplaysApplied(listener: SessionDisplaysAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionDisplaysCollection;
