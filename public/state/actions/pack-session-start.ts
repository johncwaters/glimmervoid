import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import packDataCollection from '../collections/pack-data.ts';

interface PackSessionStartInput {
  panelActionKey: string;
  payload: Record<string, unknown>;
  timeoutMs: number;
  describeFailure: (failure: ActionFailure) => string;
}

const packSessionStartAction = defineAction<PackSessionStartInput>({
  type: 'pack-session-start',
  timeoutMs: ({ timeoutMs }) => timeoutMs,
  payload: ({ payload }) => payload,
  optimistic: ({ panelActionKey }, apply) => {
    apply(packDataCollection, (draft) => {
      draft.panelActionsInFlight.push(panelActionKey);
    });
  },
  isReplyOk: (reply) => reply.type === 'add-session-result' && reply.ok,
  noticeSource: 'Pack panel',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default packSessionStartAction;
