import type { VerificationRun } from '../../shared/contracts/verification.ts';

export function createUndeliveredCheckRuns() {
  const runBySession = new Map<string, { identity: string; promise: Promise<VerificationRun> }>();
  return {
    take(sessionId: string, identity: string): Promise<VerificationRun> | null {
      const kept = runBySession.get(sessionId);
      runBySession.delete(sessionId);
      return kept?.identity === identity ? kept.promise : null;
    },
    keep(sessionId: string, identity: string, promise: Promise<VerificationRun>): void {
      runBySession.set(sessionId, { identity, promise });
    },
    forget(sessionId: string): void {
      runBySession.delete(sessionId);
    },
  };
}
