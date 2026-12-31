import {
  LOOP_GUARD_SILENT_MINUTES_DEFAULT,
  LOOP_GUARD_SILENT_MINUTES_RANGE,
  LOOP_GUARD_TURNS_RANGE,
} from '../../shared/settings-ranges.ts';
import { advanceAwakeElapsed } from './idle-restart-core.ts';

type LoopGuardState = { turnsWithoutProgress: number; lastSig: string | null };
type LoopGuardEvent = { kind: 'turn-end'; sig: string | null } | { kind: 'outside-input' } | { kind: 'acted' };
type LoopGuardLimits = { maxTurnsWithoutProgress: number | null; maxSilentMinutes: number | null; onStuck: 'flag' | 'stop' };
type LoopGuardDecision = { kind: 'ok' } | { kind: 'flag' | 'stop'; reason: string };

type SilentGuardPhase = 'idle' | 'watching' | 'acted';
type SilentGuardState = { phase: SilentGuardPhase; awakeSilentMs: number; lastTickAtMs: number | null };
type SilentGuardEvent =
  | { kind: 'enter-running'; nowMs: number }
  | { kind: 'activity'; nowMs: number }
  | { kind: 'tick'; nowMs: number; tickMs: number }
  | { kind: 'leave-running' }
  | { kind: 'rate-limited' }
  | { kind: 'acted' };

const MS_PER_MINUTE = 60_000;
const INITIAL_LOOP_GUARD_STATE: LoopGuardState = Object.freeze({ turnsWithoutProgress: 0, lastSig: null });
const INITIAL_SILENT_GUARD_STATE: SilentGuardState = Object.freeze({ phase: 'idle', awakeSilentMs: 0, lastTickAtMs: null });

function reduceLoopGuard(state: LoopGuardState, event: LoopGuardEvent): LoopGuardState {
  if (event.kind !== 'turn-end') return { turnsWithoutProgress: 0, lastSig: state.lastSig };
  if (event.sig === null || event.sig !== state.lastSig) return { turnsWithoutProgress: 0, lastSig: event.sig };
  return { turnsWithoutProgress: state.turnsWithoutProgress + 1, lastSig: event.sig };
}

function decideLoopGuard(state: LoopGuardState, limits: LoopGuardLimits): LoopGuardDecision {
  if (limits.maxTurnsWithoutProgress === null || state.turnsWithoutProgress < limits.maxTurnsWithoutProgress) return { kind: 'ok' };
  const action = limits.onStuck === 'stop' ? 'Glimmervoid stopped it' : 'it may be stuck in a loop';
  return { kind: limits.onStuck, reason: `${state.turnsWithoutProgress} turns in a row ended with the worktree unchanged and no input from you, another session or a wake, so ${action}` };
}

function reduceSilentGuard(state: SilentGuardState, event: SilentGuardEvent): SilentGuardState {
  switch (event.kind) {
    case 'enter-running':
      return { phase: 'watching', awakeSilentMs: 0, lastTickAtMs: event.nowMs };
    case 'activity':
      return state.phase === 'idle' ? state : { phase: 'watching', awakeSilentMs: 0, lastTickAtMs: event.nowMs };
    case 'tick':
      if (state.phase !== 'watching' || state.lastTickAtMs === null) return state;
      return {
        phase: 'watching',
        awakeSilentMs: advanceAwakeElapsed({ awakeElapsedMs: state.awakeSilentMs, previousTickAt: state.lastTickAtMs, nowMs: event.nowMs, tickMs: event.tickMs }),
        lastTickAtMs: event.nowMs,
      };
    case 'leave-running':
    case 'rate-limited':
      return INITIAL_SILENT_GUARD_STATE;
    case 'acted':
      return state.phase === 'watching' ? { phase: 'acted', awakeSilentMs: state.awakeSilentMs, lastTickAtMs: state.lastTickAtMs } : state;
  }
}

function decideSilentStall(state: SilentGuardState, limits: LoopGuardLimits): LoopGuardDecision {
  if (state.phase !== 'watching' || limits.maxSilentMinutes === null) return { kind: 'ok' };
  if (state.awakeSilentMs < limits.maxSilentMinutes * MS_PER_MINUTE) return { kind: 'ok' };
  const silentMinutes = Math.floor(state.awakeSilentMs / MS_PER_MINUTE);
  const action = limits.onStuck === 'stop' ? 'Glimmervoid stopped it' : 'it may be stalled';
  return { kind: limits.onStuck, reason: `running with no hook, transcript, or input activity for ${silentMinutes} minutes, so ${action}` };
}

function readMaxSilentMinutes(silent: unknown): number | null {
  if (silent === null) return null;
  if (Number.isInteger(silent) && Number(silent) >= LOOP_GUARD_SILENT_MINUTES_RANGE.min && Number(silent) <= LOOP_GUARD_SILENT_MINUTES_RANGE.max) {
    return Number(silent);
  }
  return LOOP_GUARD_SILENT_MINUTES_DEFAULT;
}

function readLoopGuardLimits(raw: unknown): LoopGuardLimits {
  const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const turns = source.maxTurnsWithoutProgress;
  const isTurnsValid = Number.isInteger(turns) && Number(turns) >= LOOP_GUARD_TURNS_RANGE.min && Number(turns) <= LOOP_GUARD_TURNS_RANGE.max;
  return {
    maxTurnsWithoutProgress: isTurnsValid ? Number(turns) : null,
    maxSilentMinutes: readMaxSilentMinutes(source.maxSilentMinutes),
    onStuck: source.onStuck === 'stop' ? 'stop' : 'flag',
  };
}

export {
  INITIAL_LOOP_GUARD_STATE,
  INITIAL_SILENT_GUARD_STATE,
  decideLoopGuard,
  decideSilentStall,
  readLoopGuardLimits,
  reduceLoopGuard,
  reduceSilentGuard,
};
export type { SilentGuardState };
