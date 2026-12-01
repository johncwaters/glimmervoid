import { STATES } from '#shared/states.ts';
import type { ManagerDecision } from '#shared/contracts/question-manager.ts';
import type { AttentionNote } from '#shared/contracts/session.ts';
import { decisionsAfter } from '../attention-core.ts';
import { uiState } from '../ui-state-core.ts';
import { sessionActionStatus } from './card-actions.ts';
import { forgetManagerRecords, managerDecisionsFor, managerSeenSeqFor, markManagerDecisionsSeen } from './manager-decisions.ts';
import { findSessionUi } from './card-registry.ts';
import type { SessionUi } from './card-registry.ts';
import { reportHeaderError } from '../action-status.ts';
import { mountAttentionNoteLine } from './AttentionNoteLine.tsx';
import { mountFailureReasonLine } from './FailureReasonLine.tsx';
import { mountManagerDecisionLine } from './ManagerDecisionLine.tsx';
import type { CardLine } from './CardLine.tsx';
import { attentionNoteModelOf, managerHistoryRows, managerLineModelOf } from './card-problems-core.ts';
import type { AttentionNoteModel, ManagerLineModel } from './card-problems-core.ts';

export function reportSessionProblem(sessionId: unknown, message: string) {
  const ui = findSessionUi(sessionId);
  if (!ui) { reportHeaderError({ source: 'Session', sessionId: typeof sessionId === 'string' ? sessionId : undefined, message }); return; }
  sessionActionStatus(ui).show('error', message);
}

const failureLineBySessionId = new Map<string, CardLine<string>>();
const attentionNoteLineBySessionId = new Map<string, CardLine<AttentionNoteModel>>();
const managerLineBySessionId = new Map<string, CardLine<ManagerLineModel>>();

function closeLine(linesBySessionId: Map<string, { close: () => void }>, sessionId: string) {
  linesBySessionId.get(sessionId)?.close();
  linesBySessionId.delete(sessionId);
}

export function closeCardLines(sessionId: string) {
  for (const linesBySessionId of [failureLineBySessionId, attentionNoteLineBySessionId, managerLineBySessionId]) closeLine(linesBySessionId, sessionId);
}

function showLine<Model>(linesBySessionId: Map<string, CardLine<Model>>, sessionId: string, model: Model, mount: () => CardLine<Model>) {
  const shownLine = linesBySessionId.get(sessionId);
  if (shownLine) {
    shownLine.show(model);
    return;
  }
  linesBySessionId.set(sessionId, mount());
}

export function setSessionFailureReason(sessionId: unknown, failureReason: string | null | undefined) {
  const ui = findSessionUi(sessionId);
  if (!ui || typeof sessionId !== 'string') return;
  if (ui.currentState !== STATES.FAILED || !failureReason) {
    closeLine(failureLineBySessionId, sessionId);
    return;
  }
  showLine(failureLineBySessionId, sessionId, failureReason, () => mountFailureReasonLine(ui.termWrap, failureReason));
}

const attentionNotesDismissedThroughBySessionId = new Map<string, number>();

export function setSessionAttentionNotes(sessionId: string, notes: readonly AttentionNote[]) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  const model = attentionNoteModelOf(notes, attentionNotesDismissedThroughBySessionId.get(sessionId) ?? 0);
  if (!model) {
    closeLine(attentionNoteLineBySessionId, sessionId);
    return;
  }
  showLine(attentionNoteLineBySessionId, sessionId, model, () => mountAttentionNoteLine(ui.termWrap, model, () => dismissAttentionNotes(sessionId)));
}

function dismissAttentionNotes(sessionId: string) {
  attentionNotesDismissedThroughBySessionId.set(sessionId, attentionNoteLineBySessionId.get(sessionId)?.peek().newestAt ?? 0);
  closeLine(attentionNoteLineBySessionId, sessionId);
}

export function forgetAttentionNotes(sessionId: string) {
  attentionNotesDismissedThroughBySessionId.delete(sessionId);
}

const lineSeenSeqBySessionId = new Map<string, number>();

export function forgetManagerDecisions(sessionId: string) {
  forgetManagerRecords(sessionId);
  closeManagerDecisionLine(sessionId);
}

export function openManagerDecisionLine(sessionId: string) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  const lineSeenSeq = lineSeenSeqBySessionId.get(sessionId) ?? managerSeenSeqFor(sessionId);
  const unseenDecisions = decisionsAfter(managerDecisionsFor(sessionId), lineSeenSeq);
  const latestUnseen = unseenDecisions.at(-1);
  if (latestUnseen) showManagerDecisionLine(ui, sessionId, latestUnseen, unseenDecisions.length);
  if (latestUnseen) lineSeenSeqBySessionId.set(sessionId, lineSeenSeq);
  markManagerDecisionsSeen(sessionId);
}

function showManagerDecisionLine(ui: SessionUi, sessionId: string, latestUnseen: ManagerDecision, unseenCount: number) {
  const model = managerLineModelOf(latestUnseen, unseenCount);
  showLine(managerLineBySessionId, sessionId, model, () => mountManagerDecisionLine(ui.termWrap, model, {
    readHistory: () => managerHistoryRows(managerDecisionsFor(sessionId)),
    onDismiss: () => closeManagerDecisionLine(sessionId),
  }));
}

export function closeAnsweredPassedLine(sessionId: string) {
  if (managerLineBySessionId.get(sessionId)?.peek().outcome !== 'escalated') return;
  closeManagerDecisionLine(sessionId);
}

function closeManagerDecisionLine(sessionId: string) {
  lineSeenSeqBySessionId.delete(sessionId);
  closeLine(managerLineBySessionId, sessionId);
}

uiState.subscribe((state, _changedKeys, previousState) => {
  for (const leftSessionId of [previousState.focusedSessionId, previousState.borrowedCardId]) {
    if (!leftSessionId || leftSessionId === state.focusedSessionId || leftSessionId === state.borrowedCardId) continue;
    closeManagerDecisionLine(leftSessionId);
  }
});
