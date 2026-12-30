import { STATES } from '#shared/states.ts';
import type { AttentionNote } from '#shared/contracts/session.ts';
import { sessionActionStatus } from './card-actions.ts';
import { findSessionUi } from './card-registry.ts';
import { reportHeaderError } from '../action-status.ts';
import { mountAttentionNoteLine } from './AttentionNoteLine.tsx';
import { mountFailureReasonLine } from './FailureReasonLine.tsx';
import type { CardLine } from './CardLine.tsx';
import { attentionNoteModelOf } from './card-problems-core.ts';
import type { AttentionNoteModel } from './card-problems-core.ts';

export function reportSessionProblem(sessionId: unknown, message: string) {
  const ui = findSessionUi(sessionId);
  if (!ui) { reportHeaderError({ source: 'Session', sessionId: typeof sessionId === 'string' ? sessionId : undefined, message }); return; }
  sessionActionStatus(ui).show('error', message);
}

const failureLineBySessionId = new Map<string, CardLine<string>>();
const attentionNoteLineBySessionId = new Map<string, CardLine<AttentionNoteModel>>();

function closeLine(linesBySessionId: Map<string, { close: () => void }>, sessionId: string) {
  linesBySessionId.get(sessionId)?.close();
  linesBySessionId.delete(sessionId);
}

export function closeCardLines(sessionId: string) {
  for (const linesBySessionId of [failureLineBySessionId, attentionNoteLineBySessionId]) closeLine(linesBySessionId, sessionId);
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
  if ((ui.currentState !== STATES.FAILED && ui.currentState !== STATES.DORMANT) || !failureReason) {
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
