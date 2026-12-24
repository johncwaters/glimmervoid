import type { Session } from '../session/sessions.ts';
import type { SessionReplyOutcome, SessionReplyRequest } from '../shared/contracts/machines.ts';
import { replyStepOf } from './core/session-reply-core.ts';
import type { HeldQuestion } from './core/session-reply-core.ts';

function heldQuestionOf(session: Session): HeldQuestion | null {
  const approval = session._conversationApproval;
  if (approval === null) return null;
  const questions = approval.questions ?? [];
  const [onlyQuestion] = questions;
  const isAnswerableFromChat = questions.length === 1 && !onlyQuestion.multiSelect && !approval.isSummaryTruncated;
  return isAnswerableFromChat
    ? { askId: approval.requestId, question: onlyQuestion.question, optionLabels: onlyQuestion.options.map((option) => option.label) }
    : { askId: approval.requestId, question: approval.summary.slice(0, 300), optionLabels: [] };
}

function replyToSession(session: Session, reply: SessionReplyRequest): SessionReplyOutcome {
  const step = replyStepOf(heldQuestionOf(session), reply);
  if (step.kind === 'settled') return step.outcome;
  if (step.kind === 'answer') {
    session.noteOperatorChatSend();
    const isAnswered = session.answerConversationApproval(step.askId, { [step.question]: step.option });
    return isAnswered ? { kind: 'answered', option: step.option } : { kind: 'no-longer-waiting' };
  }
  session.noteOperatorDraft();
  const delivery = session.deliver(reply.text, { when: 'ready', submit: true });
  return delivery.ok ? { kind: 'sent' } : { kind: 'not-taken', reason: delivery.reason };
}

export { replyToSession };
