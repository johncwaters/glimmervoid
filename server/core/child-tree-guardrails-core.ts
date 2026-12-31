import { STATES } from '../../shared/states.ts';
import type { SessionState } from '../../shared/states.ts';

const AGENT_SEND_WINDOW_MS = 10 * 60 * 1000;
const AGENT_SEND_MAX = 6;
const AGENT_DEDUPE_WINDOW_MS = 60 * 1000;
const IDLE_TREE_RECOVERY_COOLDOWN_MS = 15 * 60 * 1000;

const SETTLED_STATES: ReadonlySet<SessionState> = new Set([STATES.IDLE, STATES.COMPLETE, STATES.WAITING]);

export interface AgentSendRecord {
  targetId: string;
  text: string;
  at: number;
}

type AgentSendCheck =
  | { ok: true; recent: AgentSendRecord[]; record: AgentSendRecord }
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

export function checkAgentSendLimit(
  history: readonly AgentSendRecord[],
  targetId: string,
  text: string,
  nowMs: number,
): AgentSendCheck {
  const trimmed = text.trim();
  const recent = history.filter((record) => nowMs - record.at < AGENT_SEND_WINDOW_MS);
  const isDuplicate = recent.some(
    (record) => record.targetId === targetId && record.text === trimmed && nowMs - record.at < AGENT_DEDUPE_WINDOW_MS,
  );
  if (isDuplicate) {
    return {
      ok: false,
      reason: 'You already sent that same message to this session within the last minute. Wait for its reply.',
    };
  }
  if (recent.length >= AGENT_SEND_MAX) {
    return {
      ok: false,
      reason: `Message rate limit reached (${AGENT_SEND_MAX} messages per 10 minutes). Wait for replies, or put what is left in one message later.`,
    };
  }
  return { ok: true, recent, record: { targetId, text: trimmed, at: nowMs } };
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
