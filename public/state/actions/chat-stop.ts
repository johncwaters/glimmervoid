import { defineAction } from '../define-action.ts';
import type { ActionResult } from '../define-action.ts';

interface ChatStopInput {
  id: string;
  entryId?: string;
}

const stopInFlightByTarget = new Map<string, Promise<ActionResult>>();

const chatStopAction = defineAction<ChatStopInput>({
  type: 'chat-stop',
  payload: ({ id, entryId }) => (entryId === undefined ? { id } : { id, entryId }),
  isReplyOk: (reply) => reply.type === 'session-action-result' && reply.ok,
  noticeSource: 'Chat',
  rollbackNotice: (error) => `Could not stop turn: ${error instanceof Error ? error.message : String(error)}`,
});

export function runChatStop(input: ChatStopInput): Promise<ActionResult> {
  const target = `${input.id}\n${input.entryId ?? ''}`;
  const alreadyInFlight = stopInFlightByTarget.get(target);
  if (alreadyInFlight !== undefined) return alreadyInFlight;
  const sent = chatStopAction(input).finally(() => stopInFlightByTarget.delete(target));
  stopInFlightByTarget.set(target, sent);
  return sent;
}

export default chatStopAction;
