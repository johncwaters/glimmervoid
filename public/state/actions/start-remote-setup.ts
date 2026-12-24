import type { ConnectableAgent } from '#shared/contracts/control-messages.ts';
import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

interface StartRemoteSetupInput {
  agent: ConnectableAgent;
  machineId?: string;
  describeFailure: (failure: ActionFailure) => string;
}

const startRemoteSetupAction = defineAction<StartRemoteSetupInput>({
  type: 'start-remote-setup',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ agent, machineId }) => ({ agent, machineId }),
  optimistic: ({ agent, machineId }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('start-remote-setup', agent, machineId));
    });
  },
  isReplyOk: (reply) => reply.type === 'start-remote-setup-result' && reply.ok,
  noticeSource: 'Remote host',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default startRemoteSetupAction;
