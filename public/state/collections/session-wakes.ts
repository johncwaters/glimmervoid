import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { WakeView } from '#shared/contracts/wakes.ts';
import { rowsAfterFullList } from '../full-list-core.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionWakesCollectionState {
  wakesBySessionId: Record<string, WakeView[]>;
}

const INITIAL_STATE: SessionWakesCollectionState = {
  wakesBySessionId: {},
};

type SessionWakesAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SessionWakesAppliedListener>();

const sessionWakesCollection = defineCollection<SessionWakesCollectionState>({
  name: 'session-wakes',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message, { origin }) {
    if (message.type === 'snapshot') {
      draft.wakesBySessionId = rowsAfterFullList(draft.wakesBySessionId, {}, origin);
      return;
    }
    if (message.type === 'session-removed') {
      delete draft.wakesBySessionId[message.id];
      return;
    }
    if (message.type !== 'session-wakes') return;
    draft.wakesBySessionId[message.id] = message.wakes;
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function wakesOf(sessionId: string): readonly WakeView[] {
  return sessionWakesCollection.state.wakesBySessionId[sessionId] ?? [];
}

export function hasAnyWakes(): boolean {
  return Object.values(sessionWakesCollection.state.wakesBySessionId).some((sessionWakes) => sessionWakes.length > 0);
}

export function onSessionWakesApplied(listener: SessionWakesAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default sessionWakesCollection;
