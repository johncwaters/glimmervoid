import type { ServerMessage, ServerMessageOf } from '#shared/contracts/control-messages.ts';
import { elapsedText } from '#shared/display-text.ts';

export type RestartTarget = { kind: 'this' } | { kind: 'fresh' } | { kind: 'earlier'; conversationId: string };

type ResumableConversation = ServerMessageOf<'conversations'>['conversations'][number];

interface EarlierConversationRow {
  conversationId: string;
  title: string;
  mtime: number | null;
  branchLabel: string | null;
  worktreeLabel: string;
}

type EarlierListState =
  | { kind: 'hidden' }
  | { kind: 'message'; text: string; count: string }
  | { kind: 'rows'; rows: EarlierConversationRow[] };

interface ResumeDialogState {
  selectedIndex: number;
  earlier: EarlierListState;
  isApplying: boolean;
  applyErrorText: string;
}

const DORMANT_STATE = 'DORMANT';
const TILE_TARGETS: readonly RestartTarget[] = [{ kind: 'this' }, { kind: 'fresh' }];
const NEXT_OPTION_STEP_BY_KEY: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
export const RESTART_CHOICE_BY_TARGET_KIND = { this: 'restart', fresh: 'restart-fresh', earlier: 'restart-into' } as const;

export function initialResumeDialogState(canListEarlier: boolean): ResumeDialogState {
  return {
    selectedIndex: 0,
    earlier: canListEarlier ? { kind: 'message', text: 'Loading earlier conversations.', count: '' } : { kind: 'hidden' },
    isApplying: false,
    applyErrorText: '',
  };
}

function earlierRowOf(conversation: ResumableConversation): EarlierConversationRow {
  const branch = conversation.gitBranch ? conversation.gitBranch.replace(/^refs\/heads\//, '') : null;
  return {
    conversationId: conversation.id,
    title: conversation.title || conversation.id,
    mtime: conversation.mtime ?? null,
    branchLabel: branch,
    worktreeLabel: branch ? `in ${conversation.worktreeName}` : conversation.worktreeName,
  };
}

export function listedConversations(state: ResumeDialogState, reply: ServerMessage): ResumeDialogState {
  if ('error' in reply && reply.error) return { ...state, earlier: { kind: 'message', text: `Could not list earlier conversations: ${reply.error}`, count: '' } };
  const currentId = reply.type === 'conversations' ? reply.current ?? null : null;
  const earlierConversations = (reply.type === 'conversations' ? reply.conversations : []).filter((conversation) => conversation.id !== currentId);
  if (earlierConversations.length === 0) return { ...state, earlier: { kind: 'message', text: 'No earlier conversations in this repo yet.', count: '0' } };
  return { ...state, earlier: { kind: 'rows', rows: earlierConversations.map(earlierRowOf) } };
}

export function conversationsListFailed(state: ResumeDialogState, failureText: string): ResumeDialogState {
  return { ...state, earlier: { kind: 'message', text: `Could not list earlier conversations: ${failureText}`, count: '' } };
}

function earlierRowsOf(state: ResumeDialogState): EarlierConversationRow[] {
  return state.earlier.kind === 'rows' ? state.earlier.rows : [];
}

function optionCountOf(state: ResumeDialogState): number {
  return TILE_TARGETS.length + earlierRowsOf(state).length;
}

export function selectedResumeOption(state: ResumeDialogState, index: number): ResumeDialogState {
  return { ...state, selectedIndex: Math.min(optionCountOf(state) - 1, Math.max(0, index)) };
}

export function resumeKeyStep(key: string): number | null {
  return NEXT_OPTION_STEP_BY_KEY[key] ?? null;
}

export function selectedRestartTarget(state: ResumeDialogState): RestartTarget {
  const tileTarget = TILE_TARGETS[state.selectedIndex];
  if (tileTarget) return tileTarget;
  const row = earlierRowsOf(state)[state.selectedIndex - TILE_TARGETS.length];
  return row ? { kind: 'earlier', conversationId: row.conversationId } : { kind: 'this' };
}

export function isDormantRestart(sessionState: string): boolean {
  return sessionState === DORMANT_STATE;
}

export function conversationIdOfTarget(target: RestartTarget): string {
  return target.kind === 'earlier' ? target.conversationId : '';
}

export function resumeApplyStarted(state: ResumeDialogState): ResumeDialogState {
  return { ...state, isApplying: true };
}

export function resumeApplyEnded(state: ResumeDialogState, errorText: string): ResumeDialogState {
  return { ...state, isApplying: false, applyErrorText: errorText };
}

export function earlierRowAgeText(row: EarlierConversationRow, nowMs: number): string {
  return row.mtime ? elapsedText(nowMs - row.mtime, { rounding: 'round', wording: 'compact', suffix: ' ago', justNowBelowSeconds: 60 }) : '';
}

export function earlierRowOptionIndex(rowIndex: number): number {
  return TILE_TARGETS.length + rowIndex;
}

export function resumeDialogDisplayOf(state: ResumeDialogState) {
  const earlierRows = earlierRowsOf(state);
  return {
    isEarlierShown: state.earlier.kind !== 'hidden',
    earlierCountText: state.earlier.kind === 'message' ? state.earlier.count : String(earlierRows.length),
    earlierMessage: state.earlier.kind === 'message' ? state.earlier.text : null,
    earlierRows,
    isApplying: state.isApplying,
    applyErrorText: state.applyErrorText,
  };
}

export function isResumeOptionSelected(state: ResumeDialogState, optionIndex: number): boolean {
  return state.selectedIndex === optionIndex;
}
