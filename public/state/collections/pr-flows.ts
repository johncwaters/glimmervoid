import type { PrFlowItem } from '#shared/contracts/pr-flows.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

interface PrFlowsCollectionState {
  reviewItemsByPr: Record<string, PrFlowItem[]>;
  revision: number;
}

const INITIAL_STATE: PrFlowsCollectionState = {
  reviewItemsByPr: {},
  revision: 0,
};

const prFlowsCollection = defineCollection<PrFlowsCollectionState>({
  name: 'pr-flows',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'pr-flows-status') return;
    draft.reviewItemsByPr = message.reviewItemsByPr;
    draft.revision += 1;
  },
});

export function prFlowReviewItemsByPr(): Readonly<Record<string, readonly PrFlowItem[]>> {
  return prFlowsCollection.state.reviewItemsByPr;
}

export function watchPrFlowsCollection(listener: () => void): () => void {
  return watchCollection(
    prFlowsCollection,
    (state) => state.revision,
    () => listener(),
  );
}

export default prFlowsCollection;
