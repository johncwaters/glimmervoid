import { cloneJobNameOf } from '#shared/repository-clone-name.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import repositoryClonesCollection from '../collections/repository-clones.ts';

interface StartRepositoryClonesInput {
  sources: readonly string[];
  fullHistory?: boolean;
  describeFailure: (failure: ActionFailure) => string;
}

const startRepositoryClonesAction = defineAction<StartRepositoryClonesInput>({
  type: 'start-repository-clones',
  payload: ({ sources, fullHistory }) => ({ sources: [...sources], ...(fullHistory ? { fullHistory: true } : {}) }),
  optimistic: ({ sources }, apply) => {
    apply(repositoryClonesCollection, (draft) => {
      for (const source of sources) {
        const existing = draft.jobs.find((job) => job.source === source);
        if (existing?.state === 'queued' || existing?.state === 'cloning') continue;
        draft.jobs = draft.jobs.filter((job) => job.source !== source);
        draft.jobs.push({ source, name: cloneJobNameOf(source), state: 'queued', progress: '' });
      }
    });
  },
  isReplyOk: (reply) => reply.type === 'repository-clones-result' && !reply.error,
  noticeSource: 'Clone',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default startRepositoryClonesAction;
