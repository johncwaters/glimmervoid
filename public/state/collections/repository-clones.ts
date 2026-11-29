import { RepositoryCloneJobs } from '#shared/contracts/control/settings-messages.ts';
import type { RepositoryCloneJob } from '#shared/contracts/control/settings-messages.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

interface RepositoryClonesCollectionState {
  jobs: RepositoryCloneJob[];
}

const INITIAL_STATE: RepositoryClonesCollectionState = {
  jobs: [],
};

const repositoryClonesCollection = defineCollection<RepositoryClonesCollectionState>({
  name: 'repository-clones',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'repository-clones') return;
    const parsed = RepositoryCloneJobs.safeParse(message.jobs);
    if (!parsed.success) return;
    draft.jobs = parsed.data;
  },
});

export function repositoryCloneJobs(): readonly RepositoryCloneJob[] {
  return repositoryClonesCollection.state.jobs;
}

export function watchRepositoryClones(listener: () => void): () => void {
  return watchCollection(repositoryClonesCollection, (state) => JSON.stringify(state.jobs), () => listener());
}

export default repositoryClonesCollection;
