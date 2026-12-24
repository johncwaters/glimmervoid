import { isShowingOneSession } from './embed/embed-frame.ts';
import { clearHeaderError, reportHeaderError } from './action-status.ts';
import { serverOfSession } from './control-ws.ts';
import { HOME_SERVER } from './server-url.ts';
import type { ServerKey } from './server-url.ts';
import type { SessionRow } from './attention-core.ts';
import { buildSessionRows } from './attention-core.ts';
import type { SessionOpenStatePolicy } from './session-actions-core.ts';
import { addSessionAgainFailureText, decideSessionOpenAction, pickRestorableSessionId } from './session-actions-core.ts';
import { runSessionAction } from './session-card/card-actions.ts';
import { removeActionLabel } from './session-card/agent-core.ts';
import type { ServerMessageOf } from '#shared/contracts/control-messages.ts';
import type { SessionUi } from './session-card/card-registry.ts';
import { homeSessionCards, sessionName, sessionUIs } from './session-card/card-registry.ts';
import { suggestSessionName } from './session-card/naming.ts';
import { getSelectedId, setSelectedId } from './review/selection.ts';
import addSessionAction from './state/actions/add-session.ts';
import dismissAction from './state/actions/dismiss.ts';
import removeSessionAction from './state/actions/remove-session.ts';
import quickSessionAction from './state/actions/quick-session.ts';
import startSessionAction from './state/actions/start-session.ts';
import { hasSessionInCollection } from './state/collections/sessions.ts';
import { markStatusDirty } from './status-paint.ts';
import { getLastFocusedSessionId, setLastFocusedSessionId } from './ui-prefs.ts';
import { unknownOutcomeText } from './updates-view-core.ts';

const SESSION_OPEN_ACTIONS = { 'start-session': startSessionAction, 'dismiss': dismissAction } as const;

export function requestSessionOpen(id: string, statePolicy: SessionOpenStatePolicy = 'explicit-state') {
  const ui = sessionUIs.get(id);
  if (!ui) return null;
  const action = decideSessionOpenAction(ui.currentState, statePolicy);
  if (action) void runSessionAction(id, SESSION_OPEN_ACTIONS[action]({ id }));
  return ui;
}

export function selectSession(id: string, { rememberFocus = true }: { rememberFocus?: boolean } = {}) {
  setSelectedId(id);
  if (rememberFocus && serverOfSession(id) === HOME_SERVER) setLastFocusedSessionId(id);
}

export function getRestorableSessionId() {
  return pickRestorableSessionId(getLastFocusedSessionId(), new Map(homeSessionCards()));
}

export function readSessionRows(): SessionRow<SessionUi>[];
export function readSessionRows<Name extends string | null>(nameOf: (ui: SessionUi) => Name): SessionRow<SessionUi, Name>[];
export function readSessionRows(nameOf: (ui: SessionUi) => string | null = sessionName) {
  const operatorSessions = homeSessionCards().filter(([id]) => hasSessionInCollection(id));
  return buildSessionRows(operatorSessions, nameOf).map(withRemovalState);
}

function withRemovalState<Row extends SessionRow<SessionUi, string | null>>(row: Row): Row {
  if (armedRemovalById.has(row.id)) return { ...row, state: CONFIRM_REMOVE_ROW_STATE, unseenOutcome: null };
  if (pendingCloseById.has(row.id)) return { ...row, state: CLOSING_ROW_STATE, unseenOutcome: null };
  return row;
}

export function sessionsUnderRemoval(): string[] {
  return [...pendingCloseById.keys(), ...armedRemovalById.keys()];
}

export function readRemovalRow(id: string, server: ServerKey): SessionRow<SessionUi> | null {
  const ui = sessionUIs.get(id);
  if (ui?.server !== server || !sessionsUnderRemoval().includes(id)) return null;
  return buildSessionRows([[id, ui]], sessionName).map(withRemovalState)[0] ?? null;
}

export const ADD_SESSION_ERROR_SOURCE = 'Add session';

type DialogsModule = typeof import('./dialogs.ts');

let isDialogOpening = false;

function openWithDialogs(openDialog: (dialogs: DialogsModule) => void) {
  if (isDialogOpening) return;
  isDialogOpening = true;
  import('./dialogs.ts').then((dialogs) => {
    isDialogOpening = false;
    openDialog(dialogs);
  }, () => {
    isDialogOpening = false;
    reportHeaderError({ source: ADD_SESSION_ERROR_SOURCE, message: 'The Add session dialog did not load. Reload the page, then add the session again.' });
  });
}

export function openAddSessionDialog(options: { machineId?: string; isMachineListOpen?: boolean } = {}) {
  openWithDialogs((dialogs) => dialogs.createAddSessionDialog(options));
}

let revealSessionInView: (id: string) => void = selectSession;

export function setAddedSessionRevealer(reveal: (id: string) => void) {
  revealSessionInView = reveal;
}

let revealArmedSessionRow: (id: string) => void = selectSession;

export function setArmedSessionRowRevealer(reveal: (id: string) => void) {
  revealArmedSessionRow = reveal;
}

export function revealAddedSession(sessionId: string | null | undefined) {
  clearHeaderError(ADD_SESSION_ERROR_SOURCE);
  if (sessionId) revealSessionInView(sessionId);
}

async function requestQuickAdd(path: string, label: string | null | undefined, onRefused?: (reasonText: string) => void) {
  const result = await addSessionAction({ name: suggestSessionName(label), path, failureWords: 'quick-add' });
  if (!result.ok) {
    onRefused?.(unknownOutcomeText(result) ?? addSessionAgainFailureText(result.error.message, result.refusedReply));
    return;
  }
  if (result.reply.type === 'add-session-result' && result.reply.ok) revealAddedSession(result.reply.sessionId);
}

export function quickAddSession(path: string | null | undefined, label: string | null | undefined, { onRefused }: { onRefused?: (reasonText: string) => void } = {}) {
  if (!path) return;
  void requestQuickAdd(path, label, onRefused);
}

async function requestQuickSession(sourceId: string) {
  const result = await quickSessionAction({ id: sourceId });
  if (result.ok && result.reply.type === 'add-session-result' && result.reply.ok) revealAddedSession(result.reply.sessionId);
}

export function spawnQuickSession(sourceId: string) {
  void requestQuickSession(sourceId);
}

function reportRemovalRefusal(ui: SessionUi, id: string, reply: ServerMessageOf<'remove-session-result'>) {
  if (!reply.canDiscardWork) {
    reportHeaderError({ source: removeActionLabel(ui.agent), sessionId: id, message: `"${sessionName(ui)}" was not removed: ${reply.error ?? 'the server gave no reason'}. Try Remove again from its actions menu.` });
    return;
  }
  settlePendingClose(id);
  const armedRemoval = {
    reason: reply.error ?? `${removeActionLabel(ui.agent)} "${sessionName(ui)}"? Its unsaved work is deleted.`,
    confirmedKeptPaths: (reply.keptPaths ?? []).map((kept) => kept.path),
  };
  armedRemovalById.set(id, armedRemoval);
  if (ui.server !== HOME_SERVER) window.setTimeout(() => { if (armedRemovalById.get(id) === armedRemoval) keepArmedSession(id); }, NODE_REMOVAL_ANSWER_DEADLINE_MS);
  noteRemovalChanged(id);
  revealArmedSessionRow(id);
}

const NODE_REMOVAL_ANSWER_DEADLINE_MS = 2 * 60_000;

const removalListeners = new Set<() => void>();

export function onRemovalsChanged(listener: () => void): void {
  removalListeners.add(listener);
}

function noteRemovalChanged(id: string) {
  markStatusDirty(id);
  for (const listener of removalListeners) listener();
}

export function armedRemovalReason(id: string) {
  return armedRemovalById.get(id)?.reason ?? null;
}

export function keepArmedSession(id: string) {
  if (!armedRemovalById.delete(id)) return;
  noteRemovalChanged(id);
}

export function confirmArmedRemoval(id: string) {
  const armedRemoval = armedRemovalById.get(id);
  if (!armedRemoval) return;
  armedRemovalById.delete(id);
  beginPendingClose(id, { discardWork: true, confirmedKeptPaths: armedRemoval.confirmedKeptPaths });
}

async function requestCheckedSessionRemoval(ui: SessionUi, id: string, discardWork: boolean, confirmedKeptPaths: string[] = []) {
  armedRemovalById.delete(id);
  const outcome = await removeSessionAction({ id, discardWork, confirmedKeptPaths, label: sessionName(ui) });
  if (!outcome.ok) return;
  if (outcome.reply.type !== 'remove-session-result' || outcome.reply.ok) return;
  reportRemovalRefusal(ui, id, outcome.reply);
}

export const SESSION_CLOSE_UNDO_WINDOW_MS = 5000;
export const CLOSING_ROW_STATE = 'CLOSING';
export const CONFIRM_REMOVE_ROW_STATE = 'CONFIRM_REMOVE';

type RemovalConsent = { discardWork: boolean; confirmedKeptPaths: string[] };
const NO_DISCARD: RemovalConsent = { discardWork: false, confirmedKeptPaths: [] };
const pendingCloseById = new Map<string, { timer: number; wasOpen: boolean; startedAt: number; consent: RemovalConsent }>();
const armedRemovalById = new Map<string, { reason: string; confirmedKeptPaths: string[] }>();

export function pendingCloseStartedAt(id: string) {
  return pendingCloseById.get(id)?.startedAt ?? null;
}

export function isSessionShown(id: string) {
  return sessionUIs.has(id) && hasSessionInCollection(id) && !pendingCloseById.has(id);
}

function settlePendingClose(id: string) {
  const pendingClose = pendingCloseById.get(id);
  if (!pendingClose) return null;
  window.clearTimeout(pendingClose.timer);
  pendingCloseById.delete(id);
  noteRemovalChanged(id);
  return pendingClose;
}

function finishPendingClose(id: string) {
  const pendingClose = settlePendingClose(id);
  if (!pendingClose) return;
  const ui = sessionUIs.get(id);
  if (ui) void requestCheckedSessionRemoval(ui, id, pendingClose.consent.discardWork, pendingClose.consent.confirmedKeptPaths);
}

function beginPendingClose(id: string, consent: RemovalConsent = NO_DISCARD) {
  if (pendingCloseById.has(id)) return;
  const timer = window.setTimeout(() => finishPendingClose(id), SESSION_CLOSE_UNDO_WINDOW_MS);
  pendingCloseById.set(id, { timer, wasOpen: getSelectedId() === id, startedAt: performance.now(), consent });
  noteRemovalChanged(id);
}

export function undoPendingClose(id: string) {
  const pendingClose = settlePendingClose(id);
  if (!pendingClose) return false;
  if (pendingClose.wasOpen && sessionUIs.has(id)) revealSessionInView(id);
  return true;
}

export function undoNewestPendingClose() {
  const newestPendingId = [...pendingCloseById.keys()].at(-1);
  return newestPendingId === undefined ? false : undoPendingClose(newestPendingId);
}

async function requestUndoableSessionRemoval(ui: SessionUi, id: string) {
  const outcome = await removeSessionAction({ id, checkOnly: true, label: sessionName(ui) });
  if (!outcome.ok) return;
  if (outcome.reply.type !== 'remove-session-result') return;
  if (outcome.reply.ok) {
    beginPendingClose(id);
    return;
  }
  reportRemovalRefusal(ui, id, outcome.reply);
}

export function requestSessionRemoval(id: string) {
  const ui = sessionUIs.get(id);
  if (!ui || pendingCloseById.has(id)) return;
  if (armedRemovalById.has(id)) {
    if (isShowingOneSession()) revealArmedSessionRow(id);
    return;
  }
  void requestUndoableSessionRemoval(ui, id);
}

export function requestSessionRemovalNow(id: string) {
  const ui = sessionUIs.get(id);
  if (!ui) return;
  void requestCheckedSessionRemoval(ui, id, false);
}

export { addSessionRefusalText } from './session-actions-core.ts';
