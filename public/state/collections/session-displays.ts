import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SessionDisplay } from '#shared/contracts/session-displays.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionDisplaysCollectionState {
  displaysBySessionId: Record<string, SessionDisplay[]>;
}

const INITIAL_STATE: SessionDisplaysCollectionState = {
  displaysBySessionId: {},
};

type SessionDisplaysAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionDisplaysAppliedListener>();
const NO_DISPLAYS: readonly SessionDisplay[] = Object.freeze([]);

const sessionDisplaysCollection = defineCollection<SessionDisplaysCollectionState>({
  name: 'session-displays',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'session-displays-snapshot') {
      draft.displaysBySessionId = message.sessions;
      return;
    }
    if (message.type !== 'session-displays-changed') return;
    if (message.displays.length === 0) {
      delete draft.displaysBySessionId[message.id];
      return;
    }
    draft.displaysBySessionId[message.id] = message.displays;
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function displaysOf(sessionId: string): readonly SessionDisplay[] {
  return sessionDisplaysCollection.state.displaysBySessionId[sessionId] ?? NO_DISPLAYS;
}

export function onSessionDisplaysApplied(listener: SessionDisplaysAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionDisplaysCollection;
