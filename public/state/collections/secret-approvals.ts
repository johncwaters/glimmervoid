import type { ProjectApprovals } from '#shared/contracts/secrets.ts';
import { defineCollection, watchCollection } from '../define-collection.ts';

interface SecretApprovalsCollectionState {
  approvalsByProject: ProjectApprovals[] | null;
  ageFileNames: string[];
}

const INITIAL_STATE: SecretApprovalsCollectionState = {
  approvalsByProject: null,
  ageFileNames: [],
};

const secretApprovalsCollection = defineCollection<SecretApprovalsCollectionState>({
  name: 'secret-approvals',
  key: null,
  initial: INITIAL_STATE,
  apply(draft, message) {
    if (message.type !== 'secret-approvals') return;
    draft.approvalsByProject = message.projects;
    draft.ageFileNames = message.ageFileNames;
  },
});

export function secretApprovalsByProject(): readonly ProjectApprovals[] | null {
  return secretApprovalsCollection.state.approvalsByProject;
}

export function secretAgeFileNames(): readonly string[] {
  return secretApprovalsCollection.state.ageFileNames;
}

export function watchSecretApprovals(listener: () => void): () => void {
  return watchCollection(secretApprovalsCollection, (state) => JSON.stringify([state.approvalsByProject, state.ageFileNames]), () => listener());
}

export default secretApprovalsCollection;
