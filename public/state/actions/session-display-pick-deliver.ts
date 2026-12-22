import { defineAction } from '../define-action.ts';

interface SessionDisplayPickDeliverInput {
  sessionId: string;
  selector: string;
  tag: string;
  textSnippet?: string;
  note?: string;
  submit: boolean;
}

const sessionDisplayPickDeliverAction = defineAction<SessionDisplayPickDeliverInput>({
  type: 'session-display-pick-deliver',
  payload: ({ sessionId, selector, tag, textSnippet, note, submit }) => ({
    id: sessionId,
    selector,
    tag,
    ...(textSnippet ? { textSnippet } : {}),
    ...(note ? { note } : {}),
    submit,
  }),
  isReplyOk: (reply) => reply.type === 'session-display-pick-deliver-result' && reply.ok,
  noticeSource: 'Display',
  noticeSessionId: ({ sessionId }) => sessionId,
  rollbackNotice: (_error, _input, failure) => failure.cause || 'Could not deliver the picked element to the session.',
});

export default sessionDisplayPickDeliverAction;
