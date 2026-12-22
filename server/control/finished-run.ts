import type { Session } from '../../session/sessions.ts';
import { clock } from '../../shared/clock.ts';
import { STATES } from '../../shared/states.ts';
import type { ControlHandlerDeps } from '../control-handlers.ts';

const QUIET_BEFORE_REPLACE_MS = 10 * 60 * 1000;

type FinishedRunRefusal = { reason: string; isWaiting: boolean };

export interface FinishedRuns {
  findRefusal(sessionId: string): Promise<FinishedRunRefusal | null>;
  close(sessionId: string): Promise<FinishedRunRefusal | null>;
}

interface FinishedRunsDeps {
  findSession: (sessionId: string) => Session | null | undefined;
  sessionWakes: Pick<NonNullable<ControlHandlerDeps['sessionWakes']>, 'pendingWakesBySession'> | null;
  secrets: Pick<NonNullable<ControlHandlerDeps['secrets']>, 'requestsSnapshot'> | null;
  removeSession: (request: { type: 'remove-session'; id: string; checkOnly?: boolean }, findLateRefusal: () => string | null) => Promise<{ ok: true } | { ok: false; error: string }>;
}

function openWorkReason(session: Session, nowMs: number): string | null {
  const hasSettled = session.state === STATES.COMPLETE || (session.state === STATES.IDLE && nowMs - session.stateSince >= QUIET_BEFORE_REPLACE_MS);
  if (!hasSettled || session.hasBackgroundWork) return 'its last session is still working or waiting for you';
  if (session.hasUnansweredQuestion) return 'its last session asked you something you have not answered';
  if (session.hasLiveChildren) return 'a session its last session spawned is still open';
  if (nowMs - session.lastOperatorActivityAt < QUIET_BEFORE_REPLACE_MS) return 'you used its last session in the last 10 minutes';
  return null;
}

export function createFinishedRuns({ findSession, sessionWakes, secrets, removeSession }: FinishedRunsDeps): FinishedRuns {
  function inUseReason(sessionId: string): string | null {
    const session = findSession(sessionId);
    if (!session) return 'its last session is still open';
    if (secrets?.requestsSnapshot()[sessionId]) return 'its last session waits for a secret you have not allowed or denied';
    if (sessionWakes?.pendingWakesBySession().some((pending) => pending.sessionId === sessionId)) return 'its last session waits for a wake';
    return openWorkReason(session, clock.nowMs());
  }

  async function removeUnlessInUse(sessionId: string, checkOnly: boolean): Promise<FinishedRunRefusal | null> {
    const reason = inUseReason(sessionId);
    if (reason !== null) return { reason, isWaiting: true };
    const removal = await removeSession({ type: 'remove-session', id: sessionId, checkOnly }, () => inUseReason(sessionId));
    return removal.ok ? null : { reason: `its last session stays open: ${removal.error}`, isWaiting: false };
  }

  return {
    findRefusal: (sessionId) => removeUnlessInUse(sessionId, true),
    close: (sessionId) => removeUnlessInUse(sessionId, false),
  };
}
