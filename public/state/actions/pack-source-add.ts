import { defineAction } from '../define-action.ts';
import { PACK_SOURCE_REPLY_TIMEOUT_MS } from '../packs-core.ts';

interface PackSourceAddInput {
  url: string;
}

const packSourceAddAction = defineAction<PackSourceAddInput>({
  type: 'pack-source-add',
  timeoutMs: PACK_SOURCE_REPLY_TIMEOUT_MS,
  payload: ({ url }) => ({ url }),
  isReplyOk: (reply) => reply.type === 'pack-source-result' && reply.ok,
  noticeSource: 'Pack source',
  rollbackNotice: (error) => (error instanceof Error ? error.message : String(error)),
});

export default packSourceAddAction;
