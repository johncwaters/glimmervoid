import type { DirectorStateSnapshot } from '#shared/contracts/director.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { cloneValue } from '#shared/settings/registry-core.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

export interface DirectorCollectionState {
  snapshot: DirectorStateSnapshot | null;
  revision: number;
}

const INITIAL_DIRECTOR_COLLECTION: DirectorCollectionState = {
  snapshot: null,
  revision: 0,
};

type DirectorChangeListener = () => void;
const changeListeners = new Set<DirectorChangeListener>();

function notifyChangeListeners(): void {
  for (const listener of [...changeListeners]) listener();
}

function applyDirectorServerMessage(draft: DirectorCollectionState, message: ServerMessage): void {
  if (message.type !== 'director-state') return;
  draft.snapshot = cloneValue(message.snapshot) as DirectorStateSnapshot;
  draft.revision += 1;
}

const directorCollection = defineCollection<DirectorCollectionState>({
  name: 'director',
  key: null,
  initial: INITIAL_DIRECTOR_COLLECTION,
  apply: applyDirectorServerMessage,
});

watchCollection(
  directorCollection,
  (state) => String(state.revision),
  notifyChangeListeners,
);

export function directorSnapshot(): DirectorStateSnapshot | null {
  const current = directorCollection.state.snapshot;
  return current ? cloneValue(current) as DirectorStateSnapshot : null;
}

export function onDirectorChanged(listener: DirectorChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

export default directorCollection;
