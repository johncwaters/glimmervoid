import { SESSION_REPLY_LIMITS } from '../../../shared/contracts/machines.ts';
import type { SessionReplyOutcome } from '../../../shared/contracts/machines.ts';
import { cutToLength } from '../../../shared/display-text.ts';
import { unlinkedText } from './machine-alert-core.ts';
import { clippedLine } from './session-summary-core.ts';

function withTexts(outcome: SessionReplyOutcome, cleaned: (text: string, maxChars: number) => string): SessionReplyOutcome {
  if (outcome.kind === 'answered') return { ...outcome, option: cleaned(outcome.option, SESSION_REPLY_LIMITS.optionChars) };
  if (outcome.kind === 'not-taken') return { ...outcome, reason: cleaned(outcome.reason, SESSION_REPLY_LIMITS.reasonChars) };
  if (outcome.kind !== 'asks') return outcome;
  const optionLabels = outcome.optionLabels.length > SESSION_REPLY_LIMITS.options ? [] : outcome.optionLabels;
  return { ...outcome, question: cleaned(outcome.question, SESSION_REPLY_LIMITS.questionChars), optionLabels: optionLabels.map((label) => cleaned(label, SESSION_REPLY_LIMITS.optionChars)) };
}

const crossingOutcomeOf = (outcome: SessionReplyOutcome): SessionReplyOutcome => withTexts(outcome, clippedLine);
const shownOutcomeOf = (outcome: SessionReplyOutcome): SessionReplyOutcome => withTexts(outcome, (text, maxChars) => cutToLength(unlinkedText(text), maxChars));

export { crossingOutcomeOf, shownOutcomeOf };
