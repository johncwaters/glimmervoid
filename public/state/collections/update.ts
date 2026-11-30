import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import type { UpdateJournal } from '#shared/contracts/update-journal.ts';
import type { UpdateStatusView } from '../../updates-view-core.ts';
import { defineCollection } from '../define-collection.ts';

interface UpdateCollectionState {
  status: UpdateStatusView | null;
  journal: UpdateJournal | null;
}

const INITIAL_STATE: UpdateCollectionState = {
  status: null,
  journal: null,
};

type UpdateAppliedListener = (message: ServerMessage) => void;

const appliedListeners = new Set<UpdateAppliedListener>();

const updateCollection = defineCollection<UpdateCollectionState>({
  name: 'update',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type === 'update-status') {
      draft.status = message as UpdateStatusView;
      return;
    }
    if (message.type !== 'update-progress') return;
    draft.journal = message.journal;
  },
  onApplied(message) {
    for (const listener of [...appliedListeners]) listener(message);
  },
});

export function latestUpdateStatus(): UpdateStatusView | null {
  return updateCollection.state.status;
}

export function latestUpdateJournal(): UpdateJournal | null {
  return updateCollection.state.journal;
}

export function onUpdateApplied(listener: UpdateAppliedListener): () => void {
  appliedListeners.add(listener);
  return () => { appliedListeners.delete(listener); };
}

export default updateCollection;
