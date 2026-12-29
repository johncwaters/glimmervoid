import type { ModelSelection } from '#shared/contracts/agent-models.ts';
import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { errorMessage } from '#shared/text.ts';
import { sendControlRequest } from '../../control-ws.ts';
import type { ServerKey } from '../../server-url.ts';
import { defineAction } from '../define-action.ts';

const TRANSFER_TIMEOUT_MS = 60_000;

export function exportSessionTransfer(sessionId: string): Promise<ServerMessage> {
  return sendControlRequest('export-session-transfer', { id: sessionId }, { timeoutMs: TRANSFER_TIMEOUT_MS });
}

interface ImportSessionTransferInput {
  transfer: Record<string, unknown>;
  setup?: ModelSelection;
  server: ServerKey;
}

const importSessionTransferAction = defineAction<ImportSessionTransferInput>({
  type: 'import-session-transfer',
  timeoutMs: TRANSFER_TIMEOUT_MS,
  payload: ({ transfer, setup }) => ({ transfer, ...(setup ? { setup } : {}) }),
  server: ({ server }) => server,
  isReplyOk: (reply) => reply.type === 'import-session-transfer-result' && reply.ok,
  noticeSource: 'Move session',
  rollbackNotice: (error, _input, failure) => {
    if (failure.refusedReply?.type === 'import-session-transfer-result' && failure.refusedReply.error) {
      return failure.refusedReply.error;
    }
    return `The session was not moved: ${errorMessage(error)}`;
  },
});

export default importSessionTransferAction;
