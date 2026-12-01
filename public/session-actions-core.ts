import type { ServerMessage } from '#shared/contracts/control-messages.ts';
import { STATES } from '#shared/states.ts';

export function addSessionRefusalText(reply: ServerMessage): string {
  if (reply.type === 'add-session-result' && reply.error) return reply.error;
  if (reply.type === 'error') return reply.message;
  return 'The session was not added.';
}

export function addSessionFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (refusedReply) return addSessionRefusalText(refusedReply);
  return `The session was not added: ${errorText}`;
}

export function addSessionAgainFailureText(errorText: string, refusedReply: ServerMessage | null): string {
  if (refusedReply) return addSessionRefusalText(refusedReply);
  return `The session was not added: ${errorText} Add it again once the server answers.`;
}

export interface SessionStateSource {
  currentState?: string | null;
}

export type SessionOpenStatePolicy = 'explicit-state' | 'dormant-fallback';

export function decideSessionOpenAction(
  currentState: string | null | undefined,
  statePolicy: SessionOpenStatePolicy = 'explicit-state',
): 'start-session' | 'dismiss' | null {
  const state = statePolicy === 'dormant-fallback' ? currentState || STATES.DORMANT : currentState;
  if (state === STATES.DORMANT) return 'start-session';
  if (state === STATES.COMPLETE) return 'dismiss';
  return null;
}

interface CompletionWatchInput {
  previousState: string | null | undefined;
  nextState: string | null | undefined;
  isPhoneLayout: boolean;
  isDocumentVisible: boolean;
  isDocumentFocused: boolean;
  isActiveViewer: boolean;
  hasFocusInsideTerminal: boolean;
}

export function isCompletionWatchedByOperator({
  previousState,
  nextState,
  isPhoneLayout,
  isDocumentVisible,
  isDocumentFocused,
  isActiveViewer,
  hasFocusInsideTerminal,
}: CompletionWatchInput): boolean {
  if (nextState !== STATES.COMPLETE) return false;
  if (!previousState || previousState === STATES.COMPLETE) return false;
  if (!isDocumentVisible) return false;
  if (isPhoneLayout) return isActiveViewer;
  return isDocumentFocused && hasFocusInsideTerminal;
}

export function pickRestorableSessionId(
  lastFocusedSessionId: string | null | undefined,
  sessions: ReadonlyMap<string, SessionStateSource>,
): string | null {
  if (!lastFocusedSessionId) return null;
  const session = sessions.get(lastFocusedSessionId);
  if (!session || (session.currentState || STATES.DORMANT) === STATES.DORMANT) return null;
  return lastFocusedSessionId;
}
