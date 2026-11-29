import { defineAction } from '../define-action.ts';
import secretApprovalsCollection from '../collections/secret-approvals.ts';

interface AgeFileRemoveInput {
  name: string;
}

const ageFileRemoveAction = defineAction<AgeFileRemoveInput>({
  type: 'age-file-remove',
  payload: ({ name }) => ({ name }),
  optimistic: ({ name }, apply) => {
    apply(secretApprovalsCollection, (draft) => {
      draft.ageFileNames = draft.ageFileNames.filter((candidate) => candidate !== name);
    });
  },
  noticeSource: 'Secrets',
  rollbackNotice: (error, { name }) => `Could not remove ${name}: ${error instanceof Error ? error.message : String(error)}`,
});

export default ageFileRemoveAction;
