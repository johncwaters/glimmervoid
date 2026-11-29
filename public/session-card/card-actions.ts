import { createActionStatus, sendOrReport } from '../action-status.ts';
import type { ActionStatus } from '../action-status.ts';
import forceRestartAction from '../state/actions/force-restart.ts';
import restartAction from '../state/actions/restart.ts';
import type { ActionResult } from '../state/define-action.ts';
import type { SessionUi } from './card-registry.ts';
import { findSessionUi } from './card-registry.ts';

const actionStatusBySessionUi = new WeakMap<SessionUi, ActionStatus>();

export function sessionActionStatus(ui: SessionUi): ActionStatus {
  const existing = actionStatusBySessionUi.get(ui);
  if (existing?.element.parentElement === ui.card) return existing;
  const status = existing ?? createActionStatus('session-action-status m-0 px-3 py-1');
  ui.termWrap.before(status.element);
  actionStatusBySessionUi.set(ui, status);
  return status;
}

export function sendSessionAction(ui: SessionUi, message: Record<string, unknown>): boolean {
  const status = sessionActionStatus(ui);
  if (!sendOrReport(message, status)) return false;
  status.clear();
  return true;
}

export function showSessionActionFailure(sessionId: string, pendingAction: Promise<ActionResult>): Promise<ActionResult> {
  return pendingAction.then((result) => {
    if (result.ok) return result;
    const ui = findSessionUi(sessionId);
    if (ui) sessionActionStatus(ui).show('error', result.error.message);
    return result;
  });
}

export function runSessionAction(sessionId: string, pendingAction: Promise<ActionResult>): Promise<ActionResult> {
  const ui = findSessionUi(sessionId);
  if (ui) sessionActionStatus(ui).clear();
  return showSessionActionFailure(sessionId, pendingAction);
}

interface RestartMessage {
  type: string;
  id: string;
  fresh?: boolean;
  conversationId?: string;
}

export function runRestartMessage(sessionId: string, message: RestartMessage): Promise<ActionResult> {
  const runRestart = message.type === 'restart' ? restartAction : forceRestartAction;
  return runSessionAction(sessionId, runRestart({ id: message.id, fresh: message.fresh, conversationId: message.conversationId }));
}
