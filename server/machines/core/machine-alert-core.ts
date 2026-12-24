import type { NotifyMessageCategory } from '../../../notifications/core/notify-copy-core.ts';
import { SHELL_AGENT_ID } from '../../../shared/contracts/config.ts';
import type { SessionSummary } from '../../../shared/contracts/machines.ts';
import { STATES } from '../../../shared/states.ts';

type RowAttention = Pick<SessionSummary, 'state' | 'needsOperator' | 'unseenOutcome'>;

interface RowAlertDecision {
  shouldAcknowledge: boolean;
  category: NotifyMessageCategory | null;
}

const RUNNING_OR_WAITING: ReadonlySet<string> = new Set([STATES.RUNNING, STATES.WAITING]);
const CATEGORY_BY_OUTCOME = { finished: 'complete', failed: 'failed' } as const;

function attentionOfRow({ state, needsOperator, unseenOutcome, agent, parentSessionId }: SessionSummary): RowAttention {
  const isShell = agent === SHELL_AGENT_ID;
  return { state, needsOperator: needsOperator && !isShell, unseenOutcome: isShell || parentSessionId !== null ? null : unseenOutcome };
}

function categoryOfTurn(previous: RowAttention | undefined, next: RowAttention, isAlertStanding: boolean): NotifyMessageCategory | null {
  if (next.needsOperator) return previous?.needsOperator ? null : 'waiting';
  if (next.unseenOutcome === null || next.state === STATES.RUNNING) return null;
  const isGained = previous?.unseenOutcome !== next.unseenOutcome;
  const hasEndedAnotherTurn = previous !== undefined && RUNNING_OR_WAITING.has(previous.state) && next.state !== previous.state;
  return isGained || (hasEndedAnotherTurn && !isAlertStanding) ? CATEGORY_BY_OUTCOME[next.unseenOutcome] : null;
}

function decideRowAlert(previous: RowAttention | undefined, next: RowAttention, isAlertStanding: boolean): RowAlertDecision {
  const hasStoppedWaiting = previous?.needsOperator === true && !next.needsOperator;
  const isQuiet = !next.needsOperator && next.unseenOutcome === null;
  const category = categoryOfTurn(previous, next, isAlertStanding && !hasStoppedWaiting);
  return { shouldAcknowledge: hasStoppedWaiting || isQuiet || category !== null, category };
}

const INVISIBLE_CHARACTERS = /[\p{Cf}\p{Zl}\p{Zp}]/gu;
const EDGE_MARKUP = /(?<![\p{L}\p{N}])[*_~`]+|[*_~`]+(?![\p{L}\p{N}])/gu;
const LINK_JOINTS = /(?<=[./:@#])(?=\S)/gu;
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

function unlinkedText(text: string): string {
  return text.replace(INVISIBLE_CHARACTERS, '').replace(EDGE_MARKUP, '').replace(LINK_JOINTS, ZERO_WIDTH_SPACE).trim();
}

function alertedNameOf(machineName: string, sessionName: string): string {
  return `${unlinkedText(machineName)}: ${unlinkedText(sessionName) || 'a session'}`;
}

export { alertedNameOf, attentionOfRow, decideRowAlert };
export type { RowAttention };
