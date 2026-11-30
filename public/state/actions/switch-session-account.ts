import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { errorMessage } from '#shared/text.ts';
import { ANSWER_UNKNOWN_TEXT } from '../../control-ws.ts';
import { defineAction } from '../define-action.ts';
import sessionsCollection from '../collections/sessions.ts';
import { applyOptimisticSessionAccount } from '../sessions-core.ts';

interface SwitchSessionAccountInput {
  id: string;
  accountId: string | null;
}

export function switchAccountFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (errorText === ANSWER_UNKNOWN_TEXT) return errorText;
  if (!refusedReply) return `Could not switch the account: ${errorText}`;
  if (refusedReply.type !== 'switch-session-account-result') return 'Unexpected reply';
  return refusedReply.error ?? 'Could not switch the account.';
}

const switchSessionAccountAction = defineAction<SwitchSessionAccountInput>({
  type: 'switch-session-account',
  payload: ({ id, accountId }) => ({ id, accountId }),
  optimistic: ({ id, accountId }, apply) => {
    apply(sessionsCollection, (draft) => {
      applyOptimisticSessionAccount(draft, id, accountId);
    });
  },
  isReplyOk: (reply) => reply.type === 'switch-session-account-result' && reply.ok,
  noticeSource: 'Switch account',
  noticeSessionId: ({ id }) => id,
  rollbackNotice: (error, _input, failure) => switchAccountFailureText(errorMessage(error), failure.refusedReply),
});

export default switchSessionAccountAction;
