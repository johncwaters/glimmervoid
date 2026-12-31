import type { MachineReasonCode, MachineView, MachineViewEntry, SessionSummary } from '../../../shared/contracts/machines.ts';
import { BETWEEN_TURN_STATES, STATES } from '../../../shared/states.ts';

type PowerCommandEnd =
  | { kind: 'exited'; exitCode: number | null; signal: string | null }
  | { kind: 'not-started'; errorCode: string }
  | { kind: 'killed' };

const POWER_CHECK_INTERVAL_MS = 5000;
const AUTOMATIC_WAKE_LIMIT = 6;
const REASONS_A_WAKE_MAY_CURE: ReadonlySet<MachineReasonCode> = new Set(['wake-failed', 'not-understood']);
const RESTING_STATES: ReadonlySet<string> = new Set(BETWEEN_TURN_STATES);
const ENDED_STATES: ReadonlySet<string> = new Set([STATES.DORMANT, STATES.DONE, STATES.FAILED]);

function canWake({ entry, state, reason }: Pick<MachineView, 'entry' | 'state' | 'reason'>): boolean {
  if (entry.wakeCommand === null || state === 'connected' || state === 'incompatible') return false;
  return reason === null || REASONS_A_WAKE_MAY_CURE.has(reason.code);
}

function hasPowerCommand({ wakeCommand, sleepCommand }: MachineViewEntry): boolean {
  return wakeCommand !== null || sleepCommand !== null;
}

function hasSameSleepFields(left: MachineViewEntry, right: MachineViewEntry): boolean {
  return left.idleSleepMinutes === right.idleSleepMinutes && JSON.stringify(left.sleepCommand) === JSON.stringify(right.sleepCommand);
}

function needsMachineOn({ state, hasActiveAgents, parentSessionId }: SessionSummary): boolean {
  const isLiveChild = parentSessionId !== null && !ENDED_STATES.has(state);
  return hasActiveAgents || isLiveChild || !RESTING_STATES.has(state);
}

function hasWork({ sessions, isPartial }: Pick<MachineView, 'sessions' | 'isPartial'>): boolean {
  return isPartial || sessions.some(needsMachineOn);
}

function wakeDeadlineMsOf({ wakeDeadlineSeconds }: MachineViewEntry): number {
  return (wakeDeadlineSeconds ?? 0) * 1000;
}

function wakeStartFor(entry: MachineViewEntry, dueWakeAt: number): number {
  return dueWakeAt - wakeDeadlineMsOf(entry) - POWER_CHECK_INTERVAL_MS;
}

function isReadyToSleep({ entry, state, info }: Pick<MachineView, 'entry' | 'state' | 'info'>, idleForMs: number, nowMs: number): boolean {
  if (entry.sleepCommand === null || entry.idleSleepMinutes === null || state !== 'connected') return false;
  const idleLimitMs = entry.idleSleepMinutes * 60_000;
  if (idleForMs < idleLimitMs) return false;
  const dueWakeAt = info?.nextSessionWakeAt ?? null;
  return dueWakeAt === null || (entry.wakeCommand !== null && wakeStartFor(entry, dueWakeAt) - nowMs >= idleLimitMs);
}

function failureTextOf(end: PowerCommandEnd, commandName: 'wake' | 'sleep'): string | null {
  switch (end.kind) {
    case 'killed': return null;
    case 'not-started': return `its ${commandName} command could not start (${end.errorCode})`;
    case 'exited': {
      if (end.exitCode === 0) return null;
      return end.exitCode === null ? `its ${commandName} command was ended by ${end.signal ?? 'a signal'}` : `its ${commandName} command exited with code ${end.exitCode}`;
    }
  }
}

export { AUTOMATIC_WAKE_LIMIT, canWake, failureTextOf, hasPowerCommand, hasSameSleepFields, hasWork, isReadyToSleep, POWER_CHECK_INTERVAL_MS, wakeDeadlineMsOf, wakeStartFor };
export type { PowerCommandEnd };
