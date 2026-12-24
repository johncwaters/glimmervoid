import type { SessionReplyOutcome, SessionReplyRequest } from '../../shared/contracts/machines.ts';
import { sessionTagFor, tagTokenOf, withoutSessionTags } from './telegram-inbound-core.ts';
import type { RoutableSession } from './telegram-inbound-core.ts';

interface HeldQuestion {
  askId: string;
  question: string;
  optionLabels: string[];
}

type ReplyStep =
  | { kind: 'answer'; askId: string; question: string; option: string }
  | { kind: 'deliver' }
  | { kind: 'settled'; outcome: SessionReplyOutcome };

function matchedOption(text: string, optionLabels: readonly string[]): string | null {
  const wanted = text.trim().toLowerCase();
  const byNumber = /^\d+$/.test(wanted) ? optionLabels[Number(wanted) - 1] : undefined;
  if (byNumber !== undefined) return byNumber;
  return optionLabels.find((label) => label.toLowerCase() === wanted) ?? null;
}

function replyStepOf(held: HeldQuestion | null, { text, askToken }: SessionReplyRequest): ReplyStep {
  if (held === null) return askToken === null ? { kind: 'deliver' } : { kind: 'settled', outcome: { kind: 'no-longer-waiting' } };
  const isForAnotherQuestion = held.optionLabels.length > 0 && askToken !== tagTokenOf(held.askId);
  const option = isForAnotherQuestion ? null : matchedOption(text, held.optionLabels);
  if (option === null) return { kind: 'settled', outcome: { kind: 'asks', ...held, isForAnotherQuestion } };
  return { kind: 'answer', askId: held.askId, question: held.question, option };
}

function askedText({ id, name }: RoutableSession, { askId, question, optionLabels, isForAnotherQuestion }: Extract<SessionReplyOutcome, { kind: 'asks' }>): string {
  if (optionLabels.length === 0) return `${name} is waiting on a question that needs the dashboard: ${withoutSessionTags(question)} ${sessionTagFor(id)}`;
  const optionList = optionLabels.map((label, index) => `${index + 1}. ${label}`).join('\n');
  const refusal = isForAnotherQuestion ? `That reply was not for the question ${name} is waiting on now, so nothing was sent. Reply to this message instead.\n` : '';
  return `${refusal}${name} is waiting on a question: ${withoutSessionTags(question)}\nReply with one of:\n${withoutSessionTags(optionList)}\n${sessionTagFor(id, askId)}`;
}

function outcomeTextOf(session: RoutableSession, outcome: SessionReplyOutcome): string {
  const name = withoutSessionTags(session.name);
  const tag = sessionTagFor(session.id);
  switch (outcome.kind) {
    case 'sent':
      return `Sent to ${name}. ${tag}`;
    case 'answered':
      return `Answered ${name}: ${withoutSessionTags(outcome.option)} ${tag}`;
    case 'not-taken':
      return `${name} did not take the text (${outcome.reason}). ${tag}`;
    case 'no-longer-waiting':
      return `${name} is no longer waiting on that question. ${tag}`;
    case 'asks':
      return askedText({ id: session.id, name }, outcome);
    case 'ended':
      return 'That session has ended.';
  }
}

export { outcomeTextOf, replyStepOf };
export type { HeldQuestion };
