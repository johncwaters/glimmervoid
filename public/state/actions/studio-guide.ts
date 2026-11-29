import type { StudioGuideStep } from '#shared/contracts/studio-guide.ts';
import { defineAction } from '../define-action.ts';
import studioCollection, { applyStudioReply } from '../collections/studio.ts';

const GUIDE_TIMEOUT_MS = 10000;

interface StudioGuideInput {
  step: StudioGuideStep | null;
}

const studioGuideAction = defineAction<StudioGuideInput>({
  type: 'studio-guide',
  timeoutMs: GUIDE_TIMEOUT_MS,
  payload: ({ step }) => ({ step }),
  optimistic: ({ step }, apply) => {
    apply(studioCollection, (draft) => {
      if (step === null || draft.guideDoneSteps === null || draft.guideDoneSteps.includes(step)) return;
      draft.guideDoneSteps.push(step);
    });
  },
  isReplyOk: (reply) => reply.type === 'studio-guide-result' && reply.ok,
  onReply: (reply) => applyStudioReply(reply),
  noticeSource: 'Studio',
  rollbackNotice: (_error, { step }, failure) => {
    const reply = failure.refusedReply;
    if (reply?.type === 'studio-guide-result' && reply.error) return reply.error;
    return step === null ? `The Studio guide did not load: ${failure.cause}` : `The Studio guide was not saved: ${failure.cause}`;
  },
});

export default studioGuideAction;
