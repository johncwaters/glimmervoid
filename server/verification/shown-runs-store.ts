import { ShownRunsFile } from '../../shared/contracts/verification.ts';
import type { FinishedVerificationRun } from '../../shared/contracts/verification.ts';
import { errorMessage } from '../../shared/text.ts';
import { createJsonStateStore } from '../json-file.ts';
import { createSerialQueue } from '../spawn-gate.ts';

interface ShownRunsStoreOptions {
  filePath: string | null;
  logger: Pick<Console, 'warn'>;
}

interface ShownRunsStore {
  shownRun(sessionId: string): Promise<FinishedVerificationRun | null>;
  keep(run: FinishedVerificationRun): void;
  forget(sessionId: string): void;
  forgetClosedSessions(isSessionClosed: (sessionId: string) => boolean): void;
  settle(): Promise<void>;
}

function createShownRunsStore({ filePath, logger }: ShownRunsStoreOptions): ShownRunsStore {
  const runBySessionId = new Map<string, FinishedVerificationRun>();
  const sessionIdsChangedSinceBoot = new Set<string>();
  const changes = createSerialQueue();
  const store = createJsonStateStore<FinishedVerificationRun[]>({
    name: 'shown check runs',
    filePath,
    parse: (raw) => ShownRunsFile.safeParse(raw).data?.runs ?? null,
    adopt: (loadedRuns) => {
      for (const run of loadedRuns ?? []) if (!sessionIdsChangedSinceBoot.has(run.sessionId)) runBySessionId.set(run.sessionId, run);
    },
    warn: (message, fields) => logger.warn(`[verification] ${message} ${JSON.stringify(fields)}`),
  });

  function change(edit: () => void): void {
    changes.run(async () => {
      await store.load();
      edit();
      const runs = [...runBySessionId.values()];
      const identities = runs.map(({ sessionId, sig, status, checks, finishedAt }) => [sessionId, sig, status, checks.length, finishedAt]);
      await store.write(identities, () => `${JSON.stringify({ version: 1, runs } satisfies ShownRunsFile)}\n`);
    }).catch((error: unknown) => logger.warn(`[verification] the last check run could not be kept: ${errorMessage(error)}`));
  }

  function keep(run: FinishedVerificationRun): void {
    sessionIdsChangedSinceBoot.add(run.sessionId);
    change(() => { runBySessionId.set(run.sessionId, run); });
  }

  function forget(sessionId: string): void {
    sessionIdsChangedSinceBoot.add(sessionId);
    change(() => { runBySessionId.delete(sessionId); });
  }

  function forgetClosedSessions(isSessionClosed: (sessionId: string) => boolean): void {
    change(() => { for (const sessionId of runBySessionId.keys()) if (isSessionClosed(sessionId)) runBySessionId.delete(sessionId); });
  }

  async function shownRun(sessionId: string): Promise<FinishedVerificationRun | null> {
    await store.load();
    return runBySessionId.get(sessionId) ?? null;
  }

  return { shownRun, keep, forget, forgetClosedSessions, settle: () => changes.idle() };
}

export { createShownRunsStore };
