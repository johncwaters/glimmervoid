import type { DisplaySubmission } from '#shared/contracts/display-components.ts';
import sessionDisplayAnswerAction from '../state/actions/session-display-answer.ts';

export function sendSubmission(
  input: { sessionId: string; elementId: string; submission: DisplaySubmission },
  onDone: (errorMessage: string) => void,
): void {
  sessionDisplayAnswerAction({
    sessionId: input.sessionId,
    elementId: input.elementId,
    submission: input.submission,
  }).then(
    (outcome) => onDone(outcome.ok ? '' : (outcome.cause || 'Could not deliver the response')),
    () => onDone('Could not deliver the response'),
  );
}
