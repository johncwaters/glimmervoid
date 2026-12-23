import { parseToFrame } from '#shared/contracts/machine-frame.ts';
import type { FrameTheme, FrameView, FramePrefs, ToFrame } from '#shared/contracts/machine-frame.ts';
import { MACHINE_LINK_PROTOCOL_VERSION } from '#shared/contracts/machines.ts';
import { reportHeaderError } from '../action-status.ts';
import { centerSessionInFocus } from '../boot/view-tabs.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { focusCenteredSessionInput, getFocusedSessionId } from '../focus-view/focus-view.ts';
import { getVisiblePhoneSessionId, isPhoneShellActive, showPhoneSession } from '../phone/phone-shell-gate.ts';
import { armedRemovalReason, confirmArmedRemoval, isSessionShown, requestSessionOpen } from '../session-actions.ts';
import { recolorTerminals } from '../session-card/terminal.ts';
import { loadXtermRuntime } from '../session-card/xterm-runtime.ts';
import type { DashboardShortcutAction } from '../shortcuts-core.ts';
import { applyNextAttentionKeyCode } from '../shortcuts.ts';
import { reportTerminalColors } from '../terminal-color-report.ts';
import { applyHomeTheme, applyPhoneArrowPad } from '../theme.ts';
import { getNextAttentionKeyCode, setInterfaceSoundsEnabled, setNextAttentionKeyCode, setNotificationsEnabled, setPhoneArrowPad, setSoundEnabled, setThemeId, setTraceHiddenKinds } from '../ui-prefs.ts';
import { isEmbedded, isShowingOneSession, noteHomeSpoke, postToHome, setShownViewKind } from './embed-frame.ts';
import { applyFrameVisibility } from './frame-visibility.ts';

export const HOME_SHORTCUTS: ReadonlySet<DashboardShortcutAction> = new Set(['rail-toggle', 'new-session', 'next-attention', 'rail-step', 'view-step', 'session-nth']);
const NAVIGATION_KEY = /^(?:Arrow|Page)/;

let wantedView: FrameView | null = null;
let isWantedSessionUnopened = false;
let openPicker: { close: () => void } | null = null;

function stampFrameView(shownView: FrameView['kind'] | 'waiting'): void {
  document.body.dataset.embedView = shownView;
}

function shownSessionId(): string | null {
  return isPhoneShellActive() ? getVisiblePhoneSessionId() : getFocusedSessionId();
}

function isDashboardRevealed(): boolean {
  return document.body.classList.contains('app-revealed');
}

function focusSessionOnceRevealed(): void {
  if (isDashboardRevealed()) {
    focusCenteredSessionInput();
    return;
  }
  const revealObserver = new MutationObserver(() => {
    if (!isDashboardRevealed()) return;
    revealObserver.disconnect();
    focusCenteredSessionInput();
  });
  revealObserver.observe(document.body, { attributeFilter: ['class'] });
}

function openSessionInFrame(sessionId: string): void {
  isWantedSessionUnopened = false;
  if (showPhoneSession(sessionId)) return;
  requestSessionOpen(sessionId);
  centerSessionInFocus(sessionId);
  loadXtermRuntime().then(focusSessionOnceRevealed, focusSessionOnceRevealed);
}

function wantedSessionId(): string | null {
  return wantedView?.kind === 'session' ? wantedView.sessionId : null;
}

export function settleFrameView(): void {
  const sessionId = wantedSessionId();
  if (sessionId === null) return;
  if (!isSessionShown(sessionId)) {
    stampFrameView('waiting');
    return;
  }
  if (isWantedSessionUnopened || shownSessionId() === null) openSessionInFrame(sessionId);
  stampFrameView('session');
}

export function forgetFrameSession(sessionId: string): void {
  if (wantedSessionId() !== sessionId) return;
  wantedView = null;
  stampFrameView('waiting');
  postToHome({ type: 'gv-frame-session-gone', sessionId });
}

export function settleFrameAfterSnapshot(): void {
  const sessionId = wantedSessionId();
  if (sessionId !== null && !isSessionShown(sessionId)) {
    forgetFrameSession(sessionId);
    return;
  }
  settleFrameView();
}

export function announceFrameSession(sessionId: string): boolean {
  if (!isShowingOneSession()) return false;
  if (sessionId === wantedSessionId()) {
    openSessionInFrame(sessionId);
    return true;
  }
  postToHome({ type: 'gv-frame-session-started', sessionId });
  return true;
}

export function reportFrameRemovalRefusal(sessionId: string): boolean {
  if (!isShowingOneSession()) return false;
  reportHeaderError({
    source: 'Close session',
    sessionId,
    message: armedRemovalReason(sessionId) ?? 'The session has unsaved work.',
    action: { label: 'Discard and close', run: () => confirmArmedRemoval(sessionId) },
  });
  return true;
}

export function forwardFrameShortcut(event: KeyboardEvent, action: DashboardShortcutAction): boolean {
  if (!isShowingOneSession() || !HOME_SHORTCUTS.has(action)) return false;
  const code = NAVIGATION_KEY.test(event.key) ? event.key : event.code;
  postToHome({ type: 'gv-frame-shortcut', code, altKey: event.altKey, metaKey: event.metaKey, shiftKey: event.shiftKey });
  return true;
}

function handCancelToHome(): void {
  openPicker = null;
  postToHome({ type: 'gv-frame-shortcut', code: 'Escape', altKey: false, metaKey: false, shiftKey: false });
}

function showPicker(): void {
  import('../dialogs.ts').then(
    (dialogs) => {
      if (wantedView?.kind !== 'add-session' || openPicker) return;
      openPicker = dialogs.createAddSessionDialog({ onCancel: handCancelToHome });
    },
    (error: unknown) => reportToServerLog('embed', `the Add Session picker failed to load: ${describeFailure(error)}`),
  );
}

function closePicker(): void {
  openPicker?.close();
  openPicker = null;
}

function showFrameView(view: FrameView): void {
  wantedView = view;
  isWantedSessionUnopened = view.kind === 'session';
  setShownViewKind(view.kind);
  closePicker();
  if (view.kind !== 'session') {
    stampFrameView(view.kind);
    if (view.kind === 'add-session') showPicker();
    return;
  }
  settleFrameView();
}

function applyFrameTheme(theme: FrameTheme): void {
  setThemeId(theme.id);
  applyHomeTheme(theme.id, theme.palette);
  recolorTerminals();
  reportTerminalColors();
}

function applyFramePrefs(prefs: FramePrefs): void {
  if (prefs.phoneArrowPad !== undefined) {
    setPhoneArrowPad(prefs.phoneArrowPad);
    applyPhoneArrowPad(prefs.phoneArrowPad);
  }
  if (prefs.nextAttentionKeyCode !== undefined) {
    setNextAttentionKeyCode(prefs.nextAttentionKeyCode);
    applyNextAttentionKeyCode(getNextAttentionKeyCode());
  }
  if (prefs.traceHiddenKinds !== undefined) setTraceHiddenKinds(prefs.traceHiddenKinds);
}

function applyHomeMessage(message: ToFrame): void {
  switch (message.type) {
    case 'gv-frame-show':
      showFrameView(message.view);
      return;
    case 'gv-frame-visible':
      applyFrameVisibility(message.isVisible, message.visibleHeightPx);
      return;
    case 'gv-frame-prefs':
      if (message.theme) applyFrameTheme(message.theme);
      applyFramePrefs(message.prefs);
  }
}

function receiveFromHome(event: MessageEvent): void {
  if (event.source !== window.parent || event.origin !== location.origin) return;
  const message = parseToFrame(event.data);
  if (!message) return;
  noteHomeSpoke();
  applyHomeMessage(message);
}

export function mountEmbedMode(): void {
  if (!isEmbedded()) return;
  setSoundEnabled(false);
  setInterfaceSoundsEnabled(false);
  setNotificationsEnabled(false);
  stampFrameView('whole-dashboard');
  window.addEventListener('message', receiveFromHome);
  postToHome({ type: 'gv-frame-ready', protocol: MACHINE_LINK_PROTOCOL_VERSION });
}
