import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { errorMessage } from '#shared/text.ts';
import { ANSWER_UNKNOWN_TEXT } from '../../control-ws.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticPendingRequest, sessionPendingRequestKey } from '../sessions-core.ts';

const SWITCH_MODEL_TIMEOUT_MS = 10_000;
export const SWITCH_MODEL_NOTICE_SOURCE = 'Change model';

interface SwitchSessionModelInput {
  id: string;
  setup: Record<string, unknown>;
}

export function switchModelFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (errorText === ANSWER_UNKNOWN_TEXT) return errorText;
  if (!refusedReply) return `The model was not switched: ${errorText}`;
  if (refusedReply.type !== 'switch-session-model-result') return 'Unexpected reply';
  return refusedReply.error ?? 'The model was not switched.';
}

const switchSessionModelAction = defineAction<SwitchSessionModelInput>({
  type: 'switch-session-model',
  timeoutMs: SWITCH_MODEL_TIMEOUT_MS,
  payload: ({ id, setup }) => ({ id, setup }),
  optimistic: ({ id }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticPendingRequest(draft, sessionPendingRequestKey('switch-session-model', id));
    });
  },
  isReplyOk: (reply) => reply.type === 'switch-session-model-result' && reply.ok,
  noticeSource: SWITCH_MODEL_NOTICE_SOURCE,
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error, _input, failure) => switchModelFailureText(errorMessage(error), failure.refusedReply),
});

export default switchSessionModelAction;
