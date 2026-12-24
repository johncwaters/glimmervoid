import type { MachineEntry, MachineView } from '../../shared/contracts/machines.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { failureTextOf, hasSameSleepFields, wakeDeadlineMsOf } from './core/machine-power-core.ts';
import type { PowerCommandEnd } from './core/machine-power-core.ts';
import { waitForFeedClosed, waitForView } from './link-waits.ts';
import { isMachineAnswering } from './machine-client.ts';
import type { MachineLink } from './machine-link.ts';
import type { MachineSleepRecord } from './machine-sleep-record.ts';
import { startPowerCommand } from './power-command.ts';
import type { PowerCommand } from './power-command.ts';

const SLEEP_TIME_LIMIT_MS = 60_000;
const FAILED_SLEEP_GRACE_MS = 10_000;
const STILL_ON_PROBE_MS = 2 * LAUNCH_PROBE_TIMEOUT_MS;

const REFUSED_COMMAND: PowerCommand = {
  ended: Promise.resolve({ kind: 'not-started', errorCode: 'an earlier one is still running and could not be stopped' }),
  isRunning: () => false,
  kill: () => {},
};

interface PowerRuns {
  isCommandRunning(): boolean;
  killCommand(): void;
  wake(): Promise<string | null>;
  sleep(): Promise<void>;
}

const isWaking = ({ state }: MachineView): boolean => state === 'waking';

async function wakeProblemOf(link: MachineLink, command: PowerCommand, deadlineMs: number): Promise<string | null> {
  const hasEnded = (view: MachineView): boolean => !isWaking(view);
  const linkWait = waitForView(link, hasEnded, deadlineMs);
  const failedCommand = command.ended.then((end) => (failureTextOf(end, 'wake') === null ? linkWait.then(() => null) : end));
  const failedEnd: PowerCommandEnd | null = await Promise.race([linkWait.then(() => null), failedCommand]);
  if (failedEnd !== null) await waitForView(link, hasEnded, Math.min(deadlineMs, LAUNCH_PROBE_TIMEOUT_MS));
  if (link.isStopped()) return 'it was removed or got another address meanwhile';
  if (!isWaking(link.view())) return null;
  return failedEnd === null ? `it did not link within ${deadlineMs / 1000} s` : failureTextOf(failedEnd, 'wake');
}

function commandProblemOf(end: PowerCommandEnd): string | null {
  return end.kind === 'killed' ? `its sleep command did not end within ${SLEEP_TIME_LIMIT_MS / 1000} s` : failureTextOf(end, 'sleep');
}

async function sleepProblemOf(link: MachineLink, command: PowerCommand, { isRetry, noteAsleep }: { isRetry: boolean; noteAsleep: () => void }): Promise<string | null> {
  const limitAtMs = performance.now() + SLEEP_TIME_LIMIT_MS;
  const commandProblem = commandProblemOf(await command.ended);
  const leftMs = Math.max(0, limitAtMs - performance.now());
  await waitForFeedClosed(link, commandProblem === null ? leftMs : Math.min(leftMs, FAILED_SLEEP_GRACE_MS));
  const problem = commandProblem ?? 'its sleep command ended, but the machine stayed on';
  const access = link.frameAccess();
  if (isRetry && link.hasOpenFeed() && access !== null && await isMachineAnswering(access.origin, access.deviceCookie)) return problem;
  if (link.hasOpenFeed()) {
    noteAsleep();
    link.reconnect();
  }
  await waitForView(link, ({ state }) => state !== 'asleep', STILL_ON_PROBE_MS);
  if (link.isStopped()) return null;
  const { entry, state } = link.view();
  if (state === 'connected') return problem;
  if (commandProblem !== null) console.warn(`[machines] ${entry.id} no longer answers, although ${commandProblem}`);
  return null;
}

function createPowerRuns(link: MachineLink, sleepRecord: MachineSleepRecord): PowerRuns {
  let latestCommand: PowerCommand | null = null;

  function startCommand(commandWords: readonly string[], timeLimitMs: number): PowerCommand {
    latestCommand?.kill();
    if (latestCommand?.isRunning()) return REFUSED_COMMAND;
    latestCommand = startPowerCommand(commandWords, timeLimitMs);
    return latestCommand;
  }

  async function wake(): Promise<string | null> {
    const { entry } = link.view();
    if (entry.wakeCommand === null) return null;
    link.notePower({ type: 'wake-requested' });
    const command = startCommand(entry.wakeCommand, wakeDeadlineMsOf(entry));
    link.reconnect();
    const problem = await wakeProblemOf(link, command, wakeDeadlineMsOf(entry));
    if (problem === null) return null;
    command.kill();
    link.notePower({ type: 'wake-failed', detail: problem });
    return problem;
  }

  function noteFailedSleep(attemptedEntry: MachineEntry, detail: string): void {
    console.warn(`[machines] ${attemptedEntry.id} was not put to sleep: ${detail}`);
    if (hasSameSleepFields(attemptedEntry, link.view().entry)) link.notePower({ type: 'sleep-failed', detail });
  }

  async function sleep(): Promise<void> {
    const { entry, info, failedSleep } = link.view();
    if (entry.sleepCommand === null) return;
    if (!sleepRecord.noteAsleep(entry.id, info?.nextSessionWakeAt ?? null)) {
      noteFailedSleep(entry, 'the record that it sleeps could not be saved');
      return;
    }
    const isRetry = failedSleep !== null;
    const noteAsleep = (): void => link.notePower({ type: 'sleep-command-ran' });
    if (isRetry) link.events.once('feedClosed', noteAsleep);
    if (!isRetry) noteAsleep();
    const problem = await sleepProblemOf(link, startCommand(entry.sleepCommand, SLEEP_TIME_LIMIT_MS), { isRetry, noteAsleep });
    link.events.off('feedClosed', noteAsleep);
    if (problem === null) link.notePower({ type: 'sleep-worked' });
    if (problem !== null) noteFailedSleep(entry, problem);
  }

  return {
    isCommandRunning: () => latestCommand?.isRunning() ?? false,
    killCommand: () => latestCommand?.kill(),
    wake,
    sleep,
  };
}

export { createPowerRuns };
export type { PowerRuns };
