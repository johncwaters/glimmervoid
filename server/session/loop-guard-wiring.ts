import {
  INITIAL_LOOP_GUARD_STATE,
  INITIAL_SILENT_GUARD_STATE,
  decideLoopGuard,
  decideSilentStall,
  readLoopGuardLimits,
  reduceLoopGuard,
  reduceSilentGuard,
} from '../core/loop-guard-core.ts';
import type { SilentGuardState } from '../core/loop-guard-core.ts';
import type { Session } from '../../session/sessions.ts';
import { SHELL_AGENT_ID } from '../../shared/contracts/config.ts';
import { STATES } from '../../shared/states.ts';
import { clock } from '../../shared/clock.ts';
import { DEFAULT_TIMER_FNS, unrefTimer } from '../../shared/timer-deps.ts';
import type { ClearIntervalFn, SetIntervalFn } from '../../shared/timer-deps.ts';
import { errorMessage } from '../../shared/text.ts';

const DEFAULT_SILENT_POLL_INTERVAL_MS = 30_000;

type GuardedSession = Pick<
  Session,
  'id' | 'agentId' | 'state' | 'isWaitingOnRateLimit' | 'ephemeral' | 'hasOwnWorktree' | 'worktreeLifecycle' | 'raiseAttention' | 'killSession' | 'on'
>;

interface LoopGuardWiringOptions {
  getLoopGuardConfig: () => unknown;
  logger: Pick<Console, 'warn'>;
  nowFn?: () => number;
  setIntervalFn?: SetIntervalFn;
  clearIntervalFn?: ClearIntervalFn;
  pollIntervalMs?: number;
}

interface TrackedSilentSession {
  session: GuardedSession;
  silentState: SilentGuardState;
}

function attachTurnGuard(session: GuardedSession, { getLoopGuardConfig, logger, onOutsideInput }: { getLoopGuardConfig: () => unknown; logger: Pick<Console, 'warn'>; onOutsideInput: () => void }): void {
  let turnState = INITIAL_LOOP_GUARD_STATE;

  async function checkTurnEnd(): Promise<void> {
    const limits = readLoopGuardLimits(getLoopGuardConfig());
    if (limits.maxTurnsWithoutProgress === null || !session.hasOwnWorktree) return;
    const tree = await session.worktreeLifecycle.computeWorktreeSignature();
    turnState = reduceLoopGuard(turnState, { kind: 'turn-end', sig: tree?.sig ?? null });
    const decision = decideLoopGuard(turnState, limits);
    if (decision.kind === 'ok') return;
    turnState = reduceLoopGuard(turnState, { kind: 'acted' });
    session.raiseAttention('loop-guard', decision.reason);
    if (decision.kind === 'stop') session.killSession();
  }

  const handleOutsideInput = () => {
    turnState = reduceLoopGuard(turnState, { kind: 'outside-input' });
    onOutsideInput();
  };
  session.on('operator-input', handleOutsideInput);
  session.on('delivered-input', handleOutsideInput);
  session.on('post-turn-check', () => {
    checkTurnEnd().catch((error: unknown) => logger.warn(`[loop-guard] ${session.id}: ${errorMessage(error)}`));
  });
}

function attachSilentGuard(
  session: GuardedSession,
  silentSessions: Map<string, TrackedSilentSession>,
  { nowFn, noteActivity, ensurePollTimer, clearPollTimerIfEmpty }: { nowFn: () => number; noteActivity: (sessionId: string) => void; ensurePollTimer: () => void; clearPollTimerIfEmpty: () => void },
): void {
  if (session.agentId === SHELL_AGENT_ID) return;
  const isActivelyRunning = session.state === STATES.RUNNING && !session.isWaitingOnRateLimit;
  const tracked: TrackedSilentSession = {
    session,
    silentState: isActivelyRunning ? reduceSilentGuard(INITIAL_SILENT_GUARD_STATE, { kind: 'enter-running', nowMs: nowFn() }) : INITIAL_SILENT_GUARD_STATE,
  };
  silentSessions.set(session.id, tracked);
  ensurePollTimer();

  session.on('state-change', ({ to }: { to?: string }) => {
    if (to === STATES.RUNNING && !session.isWaitingOnRateLimit) {
      tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'enter-running', nowMs: nowFn() });
      return;
    }
    if (to !== STATES.RUNNING) tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'leave-running' });
  });
  session.on('usage-limit-change', () => {
    if (session.isWaitingOnRateLimit) {
      tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'rate-limited' });
      return;
    }
    if (session.state === STATES.RUNNING) {
      tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'enter-running', nowMs: nowFn() });
    }
  });
  session.on('hook-event', () => noteActivity(session.id));
  session.on('exit', () => {
    tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'leave-running' });
  });
  session.on('teardown', () => {
    silentSessions.delete(session.id);
    clearPollTimerIfEmpty();
  });
}

function createLoopGuardWiring({
  getLoopGuardConfig,
  logger,
  nowFn = clock.nowMs,
  setIntervalFn = DEFAULT_TIMER_FNS.setIntervalFn,
  clearIntervalFn = DEFAULT_TIMER_FNS.clearIntervalFn,
  pollIntervalMs = DEFAULT_SILENT_POLL_INTERVAL_MS,
}: LoopGuardWiringOptions) {
  const silentSessions = new Map<string, TrackedSilentSession>();
  let pollTimer: NodeJS.Timeout | null = null;

  function clearPollTimer(): void {
    if (pollTimer === null) return;
    clearIntervalFn(pollTimer);
    pollTimer = null;
  }

  function clearPollTimerIfEmpty(): void {
    if (silentSessions.size === 0) clearPollTimer();
  }

  function checkSilentSessions(): void {
    const limits = readLoopGuardLimits(getLoopGuardConfig());
    const nowMs = nowFn();
    for (const tracked of silentSessions.values()) {
      if (tracked.session.state !== STATES.RUNNING || tracked.session.isWaitingOnRateLimit) continue;
      tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'tick', nowMs, tickMs: pollIntervalMs });
      if (limits.maxSilentMinutes === null) continue;
      const decision = decideSilentStall(tracked.silentState, limits);
      if (decision.kind === 'ok') continue;
      tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'acted' });
      tracked.session.raiseAttention('loop-guard', decision.reason);
      if (decision.kind === 'stop') tracked.session.killSession();
    }
  }

  function ensurePollTimer(): void {
    if (pollTimer !== null || silentSessions.size === 0) return;
    pollTimer = setIntervalFn(checkSilentSessions, pollIntervalMs);
    unrefTimer(pollTimer);
  }

  function noteActivity(sessionId: string): void {
    const tracked = silentSessions.get(sessionId);
    if (!tracked) return;
    tracked.silentState = reduceSilentGuard(tracked.silentState, { kind: 'activity', nowMs: nowFn() });
  }

  function attachSession(session: GuardedSession): void {
    if (session.ephemeral) return;
    attachTurnGuard(session, { getLoopGuardConfig, logger, onOutsideInput: () => noteActivity(session.id) });
    attachSilentGuard(session, silentSessions, { nowFn, noteActivity, ensurePollTimer, clearPollTimerIfEmpty });
  }

  function stop(): void {
    clearPollTimer();
    silentSessions.clear();
  }

  return { attachSession, noteActivity, checkSilentSessions, stop };
}

export { createLoopGuardWiring };
