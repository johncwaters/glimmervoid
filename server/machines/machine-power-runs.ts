import type { MachineView } from '../../shared/contracts/machines.ts';
import { LAUNCH_PROBE_TIMEOUT_MS } from '../core/open-launch-core.ts';
import { failureTextOf, wakeDeadlineMsOf } from './core/machine-power-core.ts';
import type { PowerCommandEnd } from './core/machine-power-core.ts';
import { waitForFeedClosed, waitForView } from './link-waits.ts';
import type { MachineLink } from './machine-link.ts';
import type { MachineSleepRecord } from './machine-sleep-record.ts';
import { startPowerCommand } from './power-command.ts';
import type { PowerCommand } from './power-command.ts';

const SLEEP_TIME_LIMIT_MS = 60_000;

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

  async function sleep(): Promise<void> {
    const { entry, info } = link.view();
    if (entry.sleepCommand === null) return;
    if (!sleepRecord.noteAsleep(entry.id, info?.nextSessionWakeAt ?? null)) return;
    link.notePower({ type: 'sleep-command-ran' });
    const startedAtMs = performance.now();
    const end = await startCommand(entry.sleepCommand, SLEEP_TIME_LIMIT_MS).ended;
    const problem = end.kind === 'killed' ? 'its sleep command was stopped before it ended' : failureTextOf(end, 'sleep');
    if (problem !== null) console.warn(`[machines] ${entry.id}: ${problem}`);
    await waitForFeedClosed(link, Math.max(0, startedAtMs + SLEEP_TIME_LIMIT_MS - performance.now()));
    if (!link.hasOpenFeed()) return;
    link.reconnect();
    await waitForView(link, ({ state }) => state !== 'asleep', LAUNCH_PROBE_TIMEOUT_MS);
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
