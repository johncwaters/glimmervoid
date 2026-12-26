import type { DisplayReplyKind } from '#shared/contracts/session-displays.ts';
import { defineAction } from '../define-action.ts';

interface SessionDisplayReplyDeliverInput {
  sessionId: string;
  kind: DisplayReplyKind;
  index?: number;
  label?: string;
  note?: string;
}

const sessionDisplayReplyDeliverAction = defineAction<SessionDisplayReplyDeliverInput>({
  type: 'session-display-reply-deliver',
  payload: ({ sessionId, kind, index, label, note }) => ({
    id: sessionId,
    kind,
    ...(index !== undefined ? { index } : {}),
    ...(label ? { label } : {}),
    ...(note ? { note } : {}),
  }),
  isReplyOk: (reply) => reply.type === 'session-display-reply-deliver-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (_error, _input, failure) => failure.cause || 'Could not deliver the Display reply to the session.',
});

export default sessionDisplayReplyDeliverAction;
