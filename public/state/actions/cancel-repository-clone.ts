import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import repositoryClonesCollection from '../collections/repository-clones.ts';

interface CancelRepositoryCloneInput {
  source: string;
  describeFailure: (failure: ActionFailure) => string;
}

const cancelRepositoryCloneAction = defineAction<CancelRepositoryCloneInput>({
  type: 'cancel-repository-clone',
  payload: ({ source }) => ({ source }),
  optimistic: ({ source }, apply) => {
    apply(repositoryClonesCollection, (draft) => {
      const job = draft.jobs.find((candidate) => candidate.source === source);
      if (job?.state === 'queued') job.state = 'cancelled';
    });
  },
  isReplyOk: (reply) => reply.type === 'repository-clones-result' && !reply.error,
  noticeSource: 'Clone',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default cancelRepositoryCloneAction;
