import type { SessionState } from '#shared/states.ts';
import { ownerIdOf } from '#shared/parent-link.ts';
import { KILLABLE_STATES, RESTARTABLE_STATES, STATES } from '#shared/states.ts';
import { canOpenSessionPage, isSessionPageOpen, toggleSessionPage } from '../page-registry.ts';
import { requestSessionRemoval } from '../session-actions.ts';
import setSessionQuestionManagerAction from '../state/actions/set-session-question-manager.ts';
import snoozeSessionAction from '../state/actions/snooze-session.ts';
import startSessionAction from '../state/actions/start-session.ts';
import { openTraceForSession } from '../trace-store.ts';
import { removeActionLabel, SHELL_AGENT_ID } from './agent-core.ts';
import { canSwitchSessionAccount, openSwitchAccountDialog } from './card-account.ts';
import { runRestartMessage, runSessionAction, showSessionActionFailure } from './card-actions.ts';
import { openDebugOverlay, showsDebugItems } from './card-debug.ts';
import { canSwitchSessionModel, openSwitchModelDialog } from './card-model.ts';
import { findSessionUi } from './card-registry.ts';
import type { SessionUi } from './card-registry.ts';
import { loadResumeDialog } from './deferred-loads.ts';
import { showLinkPullRequestDialog } from './LinkPullRequestDialog.tsx';
import { openConfirmDialog } from './modal.ts';
import { runRestartChoice } from './restart-menu-core.ts';
import { sessionMenuEntries } from './session-menu-core.ts';
import type { SessionMenuAction, SessionMenuEntry } from './session-menu-core.ts';
import { hasPendingWakes, openSessionWakes } from './session-wakes.ts';
import { openWorkspaceReposDialog } from './WorkspaceReposDialog.tsx';

const CHAT_PAGE_ID = 'chat';

type LinkedPrsPainter = (slot: HTMLElement, sessionId: string) => void;
let paintLinkedPrs: LinkedPrsPainter | null = null;

export function setLinkedPrsPainter(painter: LinkedPrsPainter) {
  paintLinkedPrs = painter;
}

export function sessionQuestionManagerOf(card: HTMLElement | null): boolean | null {
  const questionManagerState = card?.dataset.questionManager;
  if (questionManagerState === undefined) return null;
  return questionManagerState === 'on';
}

export function writeQuestionManager(card: HTMLElement, isQuestionManagerOn: boolean | null) {
  if (isQuestionManagerOn === null) {
    delete card.dataset.questionManager;
    return;
  }
  card.dataset.questionManager = isQuestionManagerOn ? 'on' : 'off';
}

export function setSessionQuestionManager(sessionId: unknown, isQuestionManagerOn: boolean | null) {
  const ui = findSessionUi(sessionId);
  if (!ui) return;
  writeQuestionManager(ui.card, isQuestionManagerOn);
  ui.menu.refresh();
}

function snoozeSession(ui: SessionUi, sessionId: string) {
  const sendSnooze = () => { void showSessionActionFailure(sessionId, snoozeSessionAction({ id: sessionId })); };
  if (ui.currentState !== STATES.RUNNING) { sendSnooze(); return; }
  openConfirmDialog({
    title: 'Snooze',
    message: 'This agent is mid-turn. Snoozing stops it and keeps this conversation for later. Snooze anyway?',
    confirmLabel: 'Snooze',
    onConfirm: sendSnooze,
  });
}

function restartShell(ui: SessionUi, sessionId: string) {
  if (ui.currentState === STATES.DORMANT) {
    void runSessionAction(sessionId, startSessionAction({ id: sessionId }));
    return;
  }
  runRestartChoice('restart', sessionId, {
    readState: () => ui.currentState,
    send: (message) => { void runRestartMessage(sessionId, message); },
    confirm: openConfirmDialog,
  });
}

function restartSession(ui: SessionUi, sessionId: string) {
  if (ui.agent === SHELL_AGENT_ID) { restartShell(ui, sessionId); return; }
  void loadResumeDialog().then((resumeDialog) => resumeDialog?.openRestartDialog(sessionId, { readState: () => ui.currentState, canListEarlier: ui.card.dataset.ephemeral === undefined }));
}

const RUN_BY_ACTION: Readonly<Record<SessionMenuAction, (ui: SessionUi, sessionId: string) => void>> = {
  'session-chat-view': (_ui, sessionId) => toggleSessionPage(CHAT_PAGE_ID, sessionId),
  'session-workspace-repos': (_ui, sessionId) => openWorkspaceReposDialog(sessionId),
  'session-wakes': (_ui, sessionId) => openSessionWakes(sessionId),
  'session-question-manager': (ui, sessionId) => {
    void showSessionActionFailure(sessionId, setSessionQuestionManagerAction({ id: sessionId, isOn: sessionQuestionManagerOf(ui.card) !== true }));
  },
  'session-pull-requests': (_ui, sessionId) => showLinkPullRequestDialog({ sessionId, paintLinkedPrs: (list) => paintLinkedPrs?.(list, sessionId) }),
  'session-switch-account': (_ui, sessionId) => openSwitchAccountDialog(sessionId),
  'session-change-model': (_ui, sessionId) => openSwitchModelDialog(sessionId),
  'session-debug': (ui, sessionId) => openDebugOverlay(ui, sessionId),
  'session-trace': (_ui, sessionId) => openTraceForSession(sessionId),
  'session-snooze': snoozeSession,
  'session-restart': restartSession,
  'session-remove': (_ui, sessionId) => requestSessionRemoval(sessionId),
};

export function runSessionMenuAction(sessionId: string, action: SessionMenuAction) {
  const ui = findSessionUi(sessionId);
  if (ui) RUN_BY_ACTION[action](ui, sessionId);
}

export function sessionMenuEntriesOf(sessionId: string): SessionMenuEntry[] {
  const ui = findSessionUi(sessionId);
  if (!ui) return [];
  const state = ui.currentState as SessionState;
  const isShell = ui.agent === SHELL_AGENT_ID;
  const isKillable = KILLABLE_STATES.includes(state);
  return sessionMenuEntries({
    removeLabel: removeActionLabel(ui.agent),
    isShell,
    isWorkspace: ui.card.dataset.workspace !== undefined,
    isChatViewOffered: canOpenSessionPage(CHAT_PAGE_ID, sessionId),
    isChatViewOpen: isSessionPageOpen(CHAT_PAGE_ID, sessionId),
    isQuestionManagerOn: sessionQuestionManagerOf(ui.card),
    hasWakes: hasPendingWakes(sessionId),
    canSwitchAccount: canSwitchSessionAccount(ui),
    canSwitchModel: canSwitchSessionModel(sessionId),
    showsDebugItems: showsDebugItems(ui),
    canSnooze: (isKillable || state === STATES.DONE) && !ownerIdOf(ui.parent) && ui.card.dataset.ephemeral === undefined && !isShell,
    canRestart: isKillable || RESTARTABLE_STATES.includes(state) || state === STATES.DORMANT,
  });
}
