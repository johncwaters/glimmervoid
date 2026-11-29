import { defineAction } from '../define-action.ts';
import { PACK_SOURCE_REPLY_TIMEOUT_MS } from '../packs-core.ts';

interface PackSourceUpdateInput {
  slug: string;
}

const packSourceUpdateAction = defineAction<PackSourceUpdateInput>({
  type: 'pack-source-update',
  timeoutMs: PACK_SOURCE_REPLY_TIMEOUT_MS,
  payload: ({ slug }) => ({ slug }),
  isReplyOk: (reply) => reply.type === 'pack-source-result' && reply.ok,
  noticeSource: 'Pack source',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default packSourceUpdateAction;
