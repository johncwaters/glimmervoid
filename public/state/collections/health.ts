import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { HealthSnapshot } from '../../health-monitor.ts';
import { defineCollection } from '../define-collection.ts';

interface HealthCollectionState {
  snapshot: HealthSnapshot | null;
}

const INITIAL_STATE: HealthCollectionState = {
  snapshot: null,
};

const snapshotListeners = new Set<() => void>();

const healthCollection = defineCollection<HealthCollectionState>({
  name: 'health',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'health-snapshot' || !message.stats) return;
    draft.snapshot = message.stats as HealthSnapshot & ServerMessageOf<'health-snapshot'>['stats'];
  },
  onApplied() {
    for (const listener of [...snapshotListeners]) listener();
  },
});

export function latestHealthSnapshot(): HealthSnapshot | null {
  return healthCollection.state.snapshot;
}

export function onHealthSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => { snapshotListeners.delete(listener); };
}

export default healthCollection;
