import type { MyPrsStatus } from '#shared/contracts/my-prs.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

interface MyPrsCollectionState {
  status: MyPrsStatus | null;
  revision: number;
}

const INITIAL_STATE: MyPrsCollectionState = {
  status: null,
  revision: 0,
};

const myPrsCollection = defineCollection<MyPrsCollectionState>({
  name: 'my-prs',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'my-prs-status') return;
    draft.status = message;
    draft.revision += 1;
  },
});

export function myPrsStatusSnapshot(): MyPrsStatus | null {
  return myPrsCollection.state.status;
}

export function watchMyPrsCollection(listener: () => void): () => void {
  return watchCollection(
    myPrsCollection,
    (state) => state.revision,
    () => listener(),
  );
}

export default myPrsCollection;
