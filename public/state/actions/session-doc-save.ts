import { DEFAULT_REPLY_TIMEOUT_MS } from '../../action-status.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import sessionDocsCollection, { sessionDocKey } from '../collections/session-docs.ts';

interface SessionDocSaveInput {
  id: string;
  path: string;
  text: string;
  baseHash: string;
  describeFailure: (failure: ActionFailure) => string;
}

const sessionDocSaveAction = defineAction<SessionDocSaveInput>({
  type: 'session-doc-save',
  timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
  payload: ({ id, path, text, baseHash }) => ({ id, path, text, baseHash }),
  optimistic: ({ id, path }, apply) => {
    apply(sessionDocsCollection, (draft) => {
      draft.docSavesInFlight.push(sessionDocKey(id, path));
    });
  },
  isReplyOk: (reply) => reply.type === 'session-doc-save-result' && reply.ok && reply.hash !== undefined,
  noticeSource: 'Docs',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default sessionDocSaveAction;
