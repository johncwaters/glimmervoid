import { STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';

const SIBLING_SEND_WINDOW_MS = 10 * 60 * 1000;
const SIBLING_SEND_MAX = 6;
const SIBLING_DEDUPE_WINDOW_MS = 60 * 1000;
const IDLE_TREE_RECOVERY_COOLDOWN_MS = 15 * 60 * 1000;

const SETTLED_STATES: ReadonlySet<SessionState> = new Set([STATES.IDLE, STATES.COMPLETE, STATES.WAITING]);

export interface SiblingSendRecord {
  targetId: string;
  text: string;
  at: number;
}

type SiblingSendCheck =
  | { ok: true; nextHistory: SiblingSendRecord[] }
  | { ok: false; reason: string };

export interface IdleTreeChildSummary {
  childId: string;
  childName: string;
  state: SessionState;
  hasUnfinishedDone: boolean;
  isAsleepUntilWake: boolean;
}

interface IdleTreeDeadlockInput {
  parentState: SessionState;
  parentHasWakingUnread: boolean;
  children: readonly IdleTreeChildSummary[];
  lastRecoveryAt: number | null;
  nowMs: number;
}

export function checkSiblingSendLimit(
  history: readonly SiblingSendRecord[],
  targetId: string,
  text: string,
  nowMs: number,
): SiblingSendCheck {
  const trimmed = text.trim();
  const recent = history.filter((record) => nowMs - record.at < SIBLING_SEND_WINDOW_MS);
  const isDuplicate = recent.some(
    (record) => record.targetId === targetId && record.text === trimmed && nowMs - record.at < SIBLING_DEDUPE_WINDOW_MS,
  );
  if (isDuplicate) {
    return {
      ok: false,
      reason: 'You already sent that same message to this sibling within the last minute. Wait for their reply or coordinate through your parent.',
    };
  }
  if (recent.length >= SIBLING_SEND_MAX) {
    return {
      ok: false,
      reason: `Sibling message rate limit reached (${SIBLING_SEND_MAX} messages per 10 minutes). Wait for replies or coordinate through your parent.`,
    };
  }
  return { ok: true, nextHistory: [...recent, { targetId, text: trimmed, at: nowMs }] };
}

export function evaluateIdleTreeDeadlock(input: IdleTreeDeadlockInput): string | null {
  if (input.children.length < 2) return null;
  if (!SETTLED_STATES.has(input.parentState) || input.parentHasWakingUnread) return null;
  if (input.lastRecoveryAt !== null && input.nowMs - input.lastRecoveryAt < IDLE_TREE_RECOVERY_COOLDOWN_MS) return null;
  if (!input.children.every((child) => SETTLED_STATES.has(child.state))) return null;
  if (!input.children.some((child) => child.hasUnfinishedDone) || input.children.some((child) => child.isAsleepUntilWake)) return null;
  const summary = input.children
    .map((child) => `${child.childName} (${child.state}${child.hasUnfinishedDone ? ', unfinished done checks' : ''})`)
    .join('; ');
  return `All spawned children are idle or waiting with unfinished done checks: ${summary}. Reconcile their findings, unblock any stalled step, or close finished children.`;
}
