import { isCompactionRestoreEvent } from '../../shared/compaction-restore-events.ts';
import { STATES } from '../../shared/states.ts';
import type { AttentionOwner, UnseenOutcome } from '../../shared/contracts/session.ts';
import { QUIET_ARRIVAL_EVENTS, TAKEN_OVER_EVENT } from './state-machine.ts';

const GLIMMERVOID_CYCLE_SILENT_REASON = 'glimmervoid-cycle-silent';

type GlimmervoidCyclePhase = 'operator' | 'news-running' | 'news-finished';
type GlimmervoidCycleEvent = 'news-delivered' | 'cycle-start' | 'quiet-finish' | 'cycle-cleared';

const NEXT_GLIMMERVOID_CYCLE_PHASE: Readonly<Record<GlimmervoidCyclePhase, Readonly<Record<GlimmervoidCycleEvent, GlimmervoidCyclePhase>>>> = {
  operator: { 'news-delivered': 'news-running', 'cycle-start': 'operator', 'quiet-finish': 'operator', 'cycle-cleared': 'operator' },
  'news-running': { 'news-delivered': 'news-running', 'cycle-start': 'news-running', 'quiet-finish': 'news-finished', 'cycle-cleared': 'operator' },
  'news-finished': { 'news-delivered': 'news-running', 'cycle-start': 'operator', 'quiet-finish': 'news-finished', 'cycle-cleared': 'operator' },
};

function nextGlimmervoidCyclePhase(phase: GlimmervoidCyclePhase, event: GlimmervoidCycleEvent): GlimmervoidCyclePhase {
  return NEXT_GLIMMERVOID_CYCLE_PHASE[phase][event];
}

interface NotifyGate {
  reset(): void;
  fire(category?: string | null): boolean;
  firedCategories(): string[];
  restoreFired(categories: readonly string[]): void;
}

interface NotifyOptions {
  signal?: string;
  hookSeen?: boolean;
  attentionOwner?: AttentionOwner;
  isMachineShell?: boolean;
  isGlimmervoidCycle?: boolean;
}

interface NotifyDecision {
  category: string | null;
  reason: string;
}

function createNotifyGate(): NotifyGate {
  const fired = new Set<string>();

  function reset(): void {
    fired.clear();
  }

  function fire(category?: string | null): boolean {
    if (!category) return false;
    if (fired.has(category)) return false;
    fired.add(category);
    return true;
  }

  return {
    reset,
    fire,
    firedCategories: () => [...fired],
    restoreFired(categories) {
      reset();
      for (const category of categories) fired.add(category);
    },
  };
}

interface NotifyCycleRecord {
  phase: GlimmervoidCyclePhase;
  unseenOutcomeBefore: UnseenOutcome | null;
  firedCategories: string[];
}

function createNotifyCycle() {
  const gate = createNotifyGate();
  let phase: GlimmervoidCyclePhase = 'operator';
  let unseenOutcomeBefore: UnseenOutcome | null = null;

  function move(event: GlimmervoidCycleEvent): void {
    phase = nextGlimmervoidCyclePhase(phase, event);
    if (phase === 'operator') unseenOutcomeBefore = null;
  }

  return {
    gate,
    move,
    isOperatorDriven: () => phase === 'operator',
    unseenOutcomeBefore: () => unseenOutcomeBefore,
    forgetUnseenOutcome: () => { unseenOutcomeBefore = null; },
    noteNewsDelivered(unseenOutcome: UnseenOutcome | null): void {
      unseenOutcomeBefore ??= unseenOutcome;
      move('news-delivered');
    },
    record: (): NotifyCycleRecord => ({ phase, unseenOutcomeBefore, firedCategories: gate.firedCategories() }),
    restore(recorded: NotifyCycleRecord): void {
      phase = recorded.phase;
      unseenOutcomeBefore = recorded.unseenOutcomeBefore;
      gate.restoreFired(recorded.firedCategories);
    },
  };
}

function restoredSilentlyReason(event: string | undefined): string | null {
  if (isCompactionRestoreEvent(event)) return 'compaction-restored-silently';
  return event === TAKEN_OVER_EVENT ? 'taken-over-silently' : null;
}

function explainNotification(
  to: string,
  gate: NotifyGate,
  event?: string,
  opts?: NotifyOptions | null,
): NotifyDecision {
  const restoredReason = restoredSilentlyReason(event);
  if (restoredReason !== null) return { category: null, reason: restoredReason };
  if (to === STATES.INITIALIZING) {
    gate.reset();
    return { category: null, reason: 'cycle-reset-restart' };
  }
  if (to === STATES.RUNNING) {
    const userDriven = event === 'user_input' || !opts || !opts.hookSeen;
    if (userDriven) {
      gate.reset();
      return { category: null, reason: 'cycle-reset-user-driven' };
    }
    return { category: null, reason: 'self-wake-no-reset' };
  }
  if (opts?.attentionOwner && opts.attentionOwner !== 'operator') return { category: null, reason: `owned-by-${opts.attentionOwner}-silent` };
  if (opts?.isMachineShell) return { category: null, reason: 'machine-shell-silent' };

  if (event === 'user_kill') return { category: null, reason: 'user-kill-silent' };
  if (to === STATES.WAITING) return { category: 'waiting', reason: 'waiting-not-gated' };
  if (to === STATES.COMPLETE || to === STATES.DONE) {
    if (opts?.isGlimmervoidCycle) return { category: null, reason: GLIMMERVOID_CYCLE_SILENT_REASON };
    if (gate.fire('complete')) return { category: 'complete', reason: 'first-this-cycle' };
    return { category: null, reason: 'already-notified-this-cycle' };
  }
  if (to === STATES.FAILED) {
    if (gate.fire('failed')) return { category: 'failed', reason: 'first-this-cycle' };
    return { category: null, reason: 'already-notified-this-cycle' };
  }
  return { category: null, reason: 'not-a-notifying-state' };
}

interface AcknowledgeDecision {
  shouldAcknowledge: boolean;
  isAcknowledgeDeferred: boolean;
}

const NOTIFIED_STATES: ReadonlySet<string> = new Set([STATES.WAITING, STATES.COMPLETE, STATES.DONE, STATES.FAILED]);

function decideAcknowledge(
  isAcknowledgeDeferred: boolean,
  from: string,
  event: string | undefined,
  isIdleCompactionActivity: boolean,
): AcknowledgeDecision {
  const isLeavingNotifiedState = NOTIFIED_STATES.has(from);
  if (isLeavingNotifiedState && isIdleCompactionActivity) return { shouldAcknowledge: false, isAcknowledgeDeferred: true };
  if (isCompactionRestoreEvent(event) || QUIET_ARRIVAL_EVENTS.has(event)) return { shouldAcknowledge: false, isAcknowledgeDeferred: false };
  return { shouldAcknowledge: isLeavingNotifiedState || isAcknowledgeDeferred, isAcknowledgeDeferred: false };
}

export { GLIMMERVOID_CYCLE_SILENT_REASON, createNotifyCycle, createNotifyGate, decideAcknowledge, explainNotification };
