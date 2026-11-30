import { SessionReviewResult } from '#shared/contracts/session-review.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionReviewCollectionState {
  resultBySessionId: Record<string, SessionReviewResult>;
}

const INITIAL_STATE: SessionReviewCollectionState = {
  resultBySessionId: {},
};

const resultListeners = new Set<(sessionId: string) => void>();

const sessionReviewCollection = defineCollection<SessionReviewCollectionState>({
  name: 'session-review',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'session-review') return;
    const parsed = SessionReviewResult.nullable().safeParse(message.result);
    if (!parsed.success) return;
    if (parsed.data === null || parsed.data.sessionId !== message.id) {
      delete draft.resultBySessionId[message.id];
      return;
    }
    draft.resultBySessionId[message.id] = parsed.data;
  },
  onApplied(message) {
    if (message.type !== 'session-review') return;
    for (const listener of [...resultListeners]) listener(message.id);
  },
});

export function sessionReviewResultOf(sessionId: string): SessionReviewResult | null {
  return sessionReviewCollection.state.resultBySessionId[sessionId] ?? null;
}

export function onSessionReviewResult(listener: (sessionId: string) => void): () => void {
  resultListeners.add(listener);
  return () => { resultListeners.delete(listener); };
}

export default sessionReviewCollection;
