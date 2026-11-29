import { packStoreAfterSet } from '#shared/contracts/pack-bridge.ts';
import { defineAction } from '../define-action.ts';
import type { ActionFailure } from '../define-action.ts';
import packDataCollection, { keepPackStore } from '../collections/pack-data.ts';

const PACK_DATA_SET_TIMEOUT_MS = 5000;

interface PackDataSetInput {
  pack: string;
  key: string;
  value: unknown;
  describeFailure: (failure: ActionFailure) => string;
}

const packDataSetAction = defineAction<PackDataSetInput>({
  type: 'pack-data-set',
  timeoutMs: PACK_DATA_SET_TIMEOUT_MS,
  payload: ({ pack, key, value }) => ({ pack, key, value }),
  optimistic: ({ pack, key, value }, apply) => {
    apply(packDataCollection, (draft) => {
      draft.storeByPack[pack] = packStoreAfterSet(draft.storeByPack[pack] ?? {}, key, value);
    });
  },
  isReplyOk: (reply) => reply.type === 'pack-data-set-result' && reply.ok && reply.data !== undefined,
  onReply: (reply, { pack }) => {
    if (reply.type === 'pack-data-set-result' && reply.data) keepPackStore(pack, reply.data);
  },
  noticeSource: 'Pack store',
  rollbackNotice: (_error, { describeFailure }, failure) => describeFailure(failure),
});

export default packDataSetAction;
