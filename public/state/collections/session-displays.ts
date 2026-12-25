import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SessionDisplay, SessionDisplayState } from '#shared/contracts/session-displays.ts';
import { rowsAfterFullList } from '../full-list-core.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionDisplaysCollectionState {
  stateBySessionId: Record<string, SessionDisplayState>;
}

export const NO_DISPLAY: SessionDisplayState = { display: null, closedAt: null, olderCount: 0, newerCount: 0 };

const INITIAL_STATE: SessionDisplaysCollectionState = {
  stateBySessionId: {},
};

type SessionDisplaysAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionDisplaysAppliedListener>();

const sessionDisplaysCollection = defineCollection<SessionDisplaysCollectionState>({
  name: 'session-displays',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message, { origin }) {
    if (message.type === 'session-displays-snapshot') {
      draft.stateBySessionId = rowsAfterFullList(draft.stateBySessionId, message.sessions, origin);
      return;
    }
    if (message.type !== 'session-displays-changed') return;
    const { display, closedAt, olderCount, newerCount } = message;
    if (display === null && closedAt === null && olderCount + newerCount === 0) {
      delete draft.stateBySessionId[message.id];
      return;
    }
    draft.stateBySessionId[message.id] = { display, closedAt, olderCount, newerCount };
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

export function displayViewCountsOf(sessionId: string): Pick<SessionDisplayState, 'olderCount' | 'newerCount'> {
  return sessionDisplaysCollection.state.stateBySessionId[sessionId] ?? NO_DISPLAY;
}

export function onSessionDisplaysApplied(listener: SessionDisplaysAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionDisplaysCollection;
