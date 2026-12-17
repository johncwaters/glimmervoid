import type { GithubPr } from '#shared/contracts/github-prs.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

interface GithubPrsCollectionState {
  prs: Record<string, GithubPr>;
  revision: number;
}

const INITIAL_STATE: GithubPrsCollectionState = {
  prs: {},
  revision: 0,
};

const githubPrsCollection = defineCollection<GithubPrsCollectionState>({
  name: 'github-prs',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'github-prs') return;
    draft.prs = message.prs;
    draft.revision += 1;
  },
});

export function githubPrByKey(key: string): GithubPr | undefined {
  return githubPrsCollection.state.prs[key.toLowerCase()];
}

export function watchGithubPrs(listener: () => void): () => void {
  return watchCollection(
    githubPrsCollection,
    (state) => state.revision,
    () => listener(),
  );
}

export default githubPrsCollection;
