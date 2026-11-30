import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { defineCollection } from '../define-collection.ts';

interface ClientTrustCollectionState {
  trust: ServerMessageOf<'client-trust'>['trust'] | null;
}

const INITIAL_STATE: ClientTrustCollectionState = {
  trust: null,
};

const clientTrustCollection = defineCollection<ClientTrustCollectionState>({
  name: 'client-trust',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'client-trust') return;
    draft.trust = message.trust;
  },
});

export default clientTrustCollection;
