import { VerificationRun } from '#shared/contracts/verification.ts';
import { defineCollection } from '../define-collection.ts';

interface VerificationCollectionState {
  runBySessionId: Record<string, VerificationRun>;
}

const INITIAL_STATE: VerificationCollectionState = {
  runBySessionId: {},
};

const runListeners = new Set<(sessionId: string) => void>();

const verificationCollection = defineCollection<VerificationCollectionState>({
  name: 'verification',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'verification-run') return;
    const parsed = VerificationRun.nullable().safeParse(message.run);
    if (!parsed.success) return;
    if (parsed.data === null || parsed.data.sessionId !== message.id) {
      delete draft.runBySessionId[message.id];
      return;
    }
    draft.runBySessionId[message.id] = parsed.data;
  },
  onApplied(message) {
    if (message.type !== 'verification-run') return;
    for (const listener of [...runListeners]) listener(message.id);
  },
});

export function verificationRunOf(sessionId: string): VerificationRun | null {
  return verificationCollection.state.runBySessionId[sessionId] ?? null;
}

export function onVerificationRun(listener: (sessionId: string) => void): () => void {
  runListeners.add(listener);
  return () => { runListeners.delete(listener); };
}

export default verificationCollection;
