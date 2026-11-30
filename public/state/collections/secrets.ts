import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { SecretRequestCard } from '#shared/contracts/secrets.ts';
import { defineCollection } from '../define-collection.ts';

interface SecretsCollectionState {
  cardBySessionId: Record<string, SecretRequestCard>;
}

const INITIAL_STATE: SecretsCollectionState = {
  cardBySessionId: {},
};

type SecretsAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<SecretsAppliedListener>();

const secretsCollection = defineCollection<SecretsCollectionState>({
  name: 'secrets',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'secret-requests-snapshot') {
      draft.cardBySessionId = message.requests;
      return;
    }
    if (message.type !== 'session-secret-request') return;
    if (message.card === null) {
      delete draft.cardBySessionId[message.id];
      return;
    }
    draft.cardBySessionId[message.id] = message.card;
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function secretCardOf(sessionId: string): SecretRequestCard | null {
  return secretsCollection.state.cardBySessionId[sessionId] ?? null;
}

export function onSecretsApplied(listener: SecretsAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default secretsCollection;
