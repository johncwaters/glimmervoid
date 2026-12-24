import { announceFrameSession, forwardFrameShortcut, HOME_SHORTCUTS, reportFrameRemovalRefusal } from '../embed/embed-mode.ts';
import { isRealInputOwningKey } from '../dom-helpers.ts';
import { cancelActiveDisplayPicker } from '../focus-view/display-page-frame.ts';
import { centerNodeSession, centerRemoteView, focusAdjacentInRail, focusCenteredSessionInput, focusNextAttention, focusNthInRail, isFocusActive, showFocusedBoardChange, toggleRailCollapsed, toggleShellFocus } from '../focus-view/focus-view.ts';
import { openNodeSession, wireNodeSessions } from '../machines/node-sessions.ts';
import { isRemoteViewOnTop, setRemoteViewNavigation } from '../machines/machine-frame-host.ts';
import { setFrameShortcutRunner } from '../machines/machine-frame-messages.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { openSpeakerAhead } from '../interface-sound/interface-sound.ts';
import { showPhoneRemoteView, showPhoneScreen, showPhoneSession } from '../phone/phone-shell-gate.ts';
import { openAddSessionDialog, requestSessionRemoval, setAddedSessionRevealer, setArmedSessionRowRevealer, spawnQuickSession, undoNewestPendingClose } from '../session-actions.ts';
import { isModalOpen } from '../session-card/modal.ts';
import { currentNextAttentionKeyCode, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { resolveDashboardShortcut } from '../shortcuts-core.ts';
import type { ResolvedDashboardShortcut } from '../shortcuts-core.ts';
import { getSelectedId } from '../review/selection.ts';
import { getActiveView } from '../ui-state-core.ts';
import { centerSessionInFocus, stepView } from './view-tabs.ts';

function focusedTerminalSessionId() {
  const focusedCard = document.activeElement?.closest<HTMLElement>('.session-card');
  return focusedCard?.dataset.id ?? null;
}

function revealSpawnedSession(id: string) {
  if (announceFrameSession(id)) return;
  if (showPhoneSession(id)) return;
  centerSessionInFocus(id);
  focusCenteredSessionInput();
}

function revealArmedSessionRow(id: string) {
  if (reportFrameRemovalRefusal(id)) return;
  if (showPhoneScreen('board')) return;
  centerSessionInFocus(id);
}

function addSessionLikeTheFocusedOne() {
  const sourceId = isRemoteViewOnTop() ? null : focusedTerminalSessionId() ?? getSelectedId();
  if (!sourceId) {
    openAddSessionDialog();
    return;
  }
  spawnQuickSession(sourceId);
}

function runDashboardShortcut({ action, step }: ResolvedDashboardShortcut) {
  switch (action) {
    case 'close-session': {
      const selectedSessionId = isRemoteViewOnTop() ? null : getSelectedId();
      if (!selectedSessionId) return false;
      requestSessionRemoval(selectedSessionId);
      return true;
    }
    case 'show-board-change':
      return isFocusActive() && showFocusedBoardChange();
    case 'rail-toggle':
      if (isPhoneLayout()) return false;
      toggleRailCollapsed();
      return true;
    case 'shell-focus':
      return isFocusActive() && toggleShellFocus();
    case 'new-session':
      openAddSessionDialog();
      return true;
    case 'quick-session':
      addSessionLikeTheFocusedOne();
      return true;
    case 'next-attention':
      if (isPhoneLayout()) return false;
      focusNextAttention();
      return true;
    case 'rail-step':
      if (isPhoneLayout()) return false;
      focusAdjacentInRail(step);
      return true;
    case 'view-step':
      if (isPhoneLayout()) return false;
      stepView(getActiveView(), step);
      return true;
    case 'session-nth':
      if (isPhoneLayout()) return false;
      focusNthInRail(step);
      return true;
  }
}

function isUndoCloseKey(event: KeyboardEvent) {
  if (event.code !== 'KeyZ' || event.altKey || event.shiftKey) return false;
  return SHORTCUT_PLATFORM === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

function tryCancelDisplayPickerKey(event: KeyboardEvent, isTerminalFocused: boolean): boolean {
  if (event.key !== 'Escape' || isTerminalFocused || isModalOpen()) return false;
  return cancelActiveDisplayPicker();
}

function forwardOrRunShortcut(event: KeyboardEvent, shortcut: Parameters<typeof runDashboardShortcut>[0]): boolean {
  return forwardFrameShortcut(event, shortcut.action) || runDashboardShortcut(shortcut);
}

function runShortcutFromFrame({ code, altKey, metaKey, shiftKey }: Parameters<Parameters<typeof setFrameShortcutRunner>[0]>[0]) {
  const shortcut = resolveDashboardShortcut({ key: code, code, altKey, ctrlKey: false, metaKey, shiftKey }, SHORTCUT_PLATFORM, { isTerminalFocused: false }, currentNextAttentionKeyCode());
  if (!shortcut || !HOME_SHORTCUTS.has(shortcut.action) || isModalOpen()) return;
  runDashboardShortcut(shortcut);
}

function wireDashboardShortcuts() {
  setFrameShortcutRunner(runShortcutFromFrame);
  setRemoteViewNavigation({
    open: (view, focus) => { if (!showPhoneRemoteView(view)) centerRemoteView(view, focus); },
    openSession: (machineId, sessionId, focus) => openNodeSession({ machineId, sessionId }, focus),
    chooseMachine: openAddSessionDialog,
  });
  wireNodeSessions((sessionId, focus) => { if (!showPhoneSession(sessionId)) centerNodeSession(sessionId, focus); });
  setAddedSessionRevealer(revealSpawnedSession);
  setArmedSessionRowRevealer(revealArmedSessionRow);
  document.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    if (e.key === 'Alt' || e.key === 'Meta') openSpeakerAhead();
    if (isRealInputOwningKey(e)) return;
    const isTerminalFocused = document.activeElement?.classList.contains('xterm-helper-textarea') ?? false;
    if (tryCancelDisplayPickerKey(e, isTerminalFocused)) {
      e.preventDefault();
      return;
    }
    if (!isTerminalFocused && isUndoCloseKey(e) && !isModalOpen() && undoNewestPendingClose()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const shortcut = resolveDashboardShortcut(e, SHORTCUT_PLATFORM, { isTerminalFocused }, currentNextAttentionKeyCode());
    if (!shortcut) return;
    if (isModalOpen()) return;
    if (forwardOrRunShortcut(e, shortcut)) e.preventDefault();
  });
}

export { runDashboardShortcut, wireDashboardShortcuts };
