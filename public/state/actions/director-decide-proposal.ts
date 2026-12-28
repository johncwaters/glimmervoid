import type { DirectorProposalDecision } from '#shared/contracts/director.ts';
import { errorMessage } from '#shared/text.ts';
import { defineAction } from '../define-action.ts';

export interface DirectorDecideProposalActionInput {
  proposalId: string;
  decision: DirectorProposalDecision;
  editedPrompt?: string;
  lessonNote?: string;
}

const directorDecideProposalAction = defineAction<DirectorDecideProposalActionInput>({
  type: 'director-decide-proposal',
  carryWindowMs: 0,
  payload: ({ proposalId, decision, editedPrompt, lessonNote }) => ({
    proposalId,
    decision,
    ...(editedPrompt !== undefined ? { editedPrompt } : {}),
    ...(lessonNote !== undefined ? { lessonNote } : {}),
  }),
  isReplyOk: (reply) => reply.type === 'director-action-result' && reply.ok,
  noticeSource: 'Director',
  rollbackNotice: (error) => `Could not record Director decision: ${errorMessage(error)}`,
});

export default directorDecideProposalAction;
