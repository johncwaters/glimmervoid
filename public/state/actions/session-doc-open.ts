import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import sessionDocsCollection, { sessionDocKey } from '../collections/session-docs.ts';

interface SessionDocOpenInput {
  id: string;
  path: string;
  describeFailure: (failure: ActionFailure) => string;
}

const sessionDocOpenAction = defineAction<SessionDocOpenInput>({
  type: 'session-doc-open',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ id, path }) => ({ id, path }),
  optimistic: ({ id, path }, apply) => {
    apply(sessionDocsCollection, (draft) => {
      draft.docOpensInFlight.push(sessionDocKey(id, path));
    });
  },
  isReplyOk: (reply) => reply.type === 'session-doc-open-result' && reply.ok,
  noticeSource: 'Docs',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default sessionDocOpenAction;
