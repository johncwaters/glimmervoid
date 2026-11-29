import { defineAction } from '../define-action.ts';
import secretApprovalsCollection from '../collections/secret-approvals.ts';

interface SecretRevokeInput {
  project: string;
  name: string;
}

const secretRevokeAction = defineAction<SecretRevokeInput>({
  type: 'secret-revoke',
  payload: ({ project, name }) => ({ project, name }),
  optimistic: ({ project, name }, apply) => {
    apply(secretApprovalsCollection, (draft) => {
      const row = draft.approvalsByProject?.find((candidate) => candidate.project === project);
      if (!row) return;
      row.approvals = row.approvals.filter((approval) => approval.name !== name);
      if (row.approvals.length > 0 || !draft.approvalsByProject) return;
      draft.approvalsByProject = draft.approvalsByProject.filter((candidate) => candidate.project !== project);
    });
  },
  noticeSource: 'Secrets',
  rollbackNotice: (error, { name }) => `Could not revoke ${name}: ${error instanceof Error ? error.message : String(error)}`,
});

export default secretRevokeAction;
