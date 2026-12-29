import { ReviewHandback, SessionReviewResult } from '#shared/contracts/session-review.ts';
import { defineCollection } from '../define-collection.ts';

interface SessionReviewCollectionState {
  resultBySessionId: Record<string, SessionReviewResult>;
  handbackBySessionId: Record<string, ReviewHandback>;
}

const INITIAL_STATE: SessionReviewCollectionState = {
  resultBySessionId: {},
  handbackBySessionId: {},
};

const resultListeners = new Set<(sessionId: string) => void>();

const sessionReviewCollection = defineCollection<SessionReviewCollectionState>({
  name: 'session-review',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'session-review-handback') {
      const handback = ReviewHandback.nullable().safeParse(message.handback);
      if (!handback.success) return;
      if (handback.data !== null) {
        draft.handbackBySessionId[message.id] = handback.data;
        return;
      }
      delete draft.handbackBySessionId[message.id];
      return;
    }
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
    if (message.type !== 'session-review' && message.type !== 'session-review-handback') return;
    for (const listener of [...resultListeners]) listener(message.id);
  },
});

export function sessionReviewResultOf(sessionId: string): SessionReviewResult | null {
  return sessionReviewCollection.state.resultBySessionId[sessionId] ?? null;
}

export function sessionReviewHandbackOf(sessionId: string): ReviewHandback | null {
  const handback = sessionReviewCollection.state.handbackBySessionId[sessionId];
  return handback && handback.startedAt === sessionReviewResultOf(sessionId)?.startedAt ? handback : null;
}

export function onSessionReviewResult(listener: (sessionId: string) => void): () => void {
  resultListeners.add(listener);
  return () => { resultListeners.delete(listener); };
}

export default sessionReviewCollection;
