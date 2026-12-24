import type { AdoptableElement } from '../dom-helpers.ts';
import { flush } from 'solid-js';
import { isEmbedded, isShowingOneSession } from '../embed/embed-frame.ts';
import { adoptElement, releaseElement } from '../dom-helpers.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { jumpTargetCount } from '../attention-core.ts';
import { getRestorableSessionId, isSessionShown, requestSessionOpen, selectSession } from '../session-actions.ts';
import { addActivityRenderer } from '../session-card/activity.ts';
import { attentionTally, sessionUIs } from '../session-card/card-registry.ts';
import { markSessionSeen } from '../session-card/lifecycle.ts';
import type { RemoteView } from '../machines/machine-frame-core.ts';
import { canOpenNodeRow, isOpeningNodeSession, lastViewedNodeRowId, noteSessionViewed, reopenNodeSession } from '../machines/node-sessions.ts';
import { hideRemoteView, onRemoteViewChanged, showRemoteView, shownRemoteView } from '../machines/machine-frame-host.ts';
import { registerSessionPages } from '../session-pages/pages.ts';
import type { SessionPageHost } from '../page-registry.ts';
import { canStepBackInSessionPage, closeSessionPage, isSessionPageOpen, onSessionPageChange, openSessionPage, releaseSessionPageHost, sessionPages, setSessionPageHost, stepBackInSessionPage } from '../page-registry.ts';
import { FOCUS_ICON_PATH, TERMINAL_ICON_PATH } from '../svg-dom.ts';
import { uiState } from '../ui-state-core.ts';
import { createBoardScreen } from './board-screen.ts';
import type { PhoneKey, PhonePanel } from './phone-panels-core.ts';
import { createTerminalScreen } from './terminal-screen.ts';
import { mountPhoneShellView } from './PhoneShell.tsx';
import type { PhoneShellScreen, PhoneShellView } from './PhoneShell.tsx';

const BOARD = 'board';
const TERMINAL = 'terminal';
const MORE = 'more';

interface PhoneScreenSpec {
  id: string;
  label: string;
  iconPath: string;
}

interface PhoneShellHooks {
  headerControls?: AdoptableElement[];
  noticeStack?: AdoptableElement;
  panels?: PhonePanel<HTMLElement>[];
  onScreenShown?: (screenId: string) => void;
  canGoBack?: (screenId: string) => boolean;
  onBack?: (screenId: string) => void;
}

const NAV_SCREENS: readonly PhoneScreenSpec[] = Object.freeze([
  { id: BOARD, label: 'Focus', iconPath: FOCUS_ICON_PATH },
  { id: TERMINAL, label: 'Session', iconPath: TERMINAL_ICON_PATH },
]);
let panels: PhonePanel<AdoptableElement>[] = [];
let shellEl: HTMLDivElement | null = null;
let noticeSlotEl: HTMLElement | null = null;
const screenIds = new Set<string>();
const pageScreenIds = new Set<string>();
let mountElById = new Map<string, HTMLElement>();
let pageBarSlotById = new Map<string, HTMLElement>();
let boardScreen: ReturnType<typeof createBoardScreen> | null = null;
let terminalScreen: ReturnType<typeof createTerminalScreen> | null = null;
const shellView = createSyncedSignal<PhoneShellView>({
  screenId: null,
  attentionById: {},
  unavailableIds: [],
  chosenKeys: [],
  isFocusDotShown: false,
  panels: [],
});
let hooks: PhoneShellHooks = {};
let active = false;
let isBoardStale = false;
const SOFT_KEYBOARD_OPEN_DELTA_PX = 120;
let keyboardClosedBaselineHeightPx = 0;
let baselineViewportWidthPx = 0;
let pushedHistoryDepth = 0;
let urlAwaitingOwnHistoryPop: string | null = null;
let pendingRestoreScreenId: string | null = null;

function resetSoftKeyboardBaseline() {
  keyboardClosedBaselineHeightPx = 0;
  baselineViewportWidthPx = 0;
}

function syncSoftKeyboardOpen() {
  const viewport = window.visualViewport;
  if (!shellEl) return;
  if (!active || !viewport) {
    shellEl.removeAttribute('data-keyboard');
    return;
  }
  if (viewport.width !== baselineViewportWidthPx) {
    baselineViewportWidthPx = viewport.width;
    keyboardClosedBaselineHeightPx = 0;
  }
  keyboardClosedBaselineHeightPx = Math.max(keyboardClosedBaselineHeightPx, viewport.height);
  if (keyboardClosedBaselineHeightPx - viewport.height > SOFT_KEYBOARD_OPEN_DELTA_PX) {
    shellEl.dataset.keyboard = 'open';
    return;
  }
  shellEl.removeAttribute('data-keyboard');
}

function isScreenUnavailable(screenId: string) {
  return shellView.peek().unavailableIds.includes(screenId);
}

function build() {
  if (shellEl) return;

  boardScreen = createBoardScreen({ onSelectSession: openSession, shownSessionId: () => terminalScreen?.getSessionId() ?? null });
  addActivityRenderer((ui, kind) => { if (active) boardScreen?.renderActivity(ui, kind); });
  registerSessionPages();
  terminalScreen = createTerminalScreen({ onBack: goBackFromSession });
  onSessionPageChange(syncPhoneHistory);
  onRemoteViewChanged(followRemoteView);

  const screens: PhoneShellScreen[] = [
    { id: BOARD, label: NAV_SCREENS[0].label, content: boardScreen.el },
    { id: TERMINAL, label: NAV_SCREENS[1].label, content: terminalScreen.el },
    ...sessionPages().map((page): PhoneShellScreen => ({ id: page.id, label: page.label, content: 'page' })),
  ];
  for (const screen of screens) screenIds.add(screen.id);
  for (const panel of panels) screenIds.add(panel.id);
  for (const page of sessionPages()) pageScreenIds.add(page.id);
  shellView.update((view) => ({ ...view, panels: [...panels] }));
  const slots = mountPhoneShellView({
    state: shellView,
    screens,
    navButtons: [
      { id: BOARD, label: NAV_SCREENS[0].label, iconPath: NAV_SCREENS[0].iconPath, hasFocusDot: true },
      { id: TERMINAL, label: NAV_SCREENS[1].label, iconPath: NAV_SCREENS[1].iconPath, hasFocusDot: false },
    ],
    moreScreenId: MORE,
    rootScreenOf,
    onShowScreen: showScreen,
  });
  shellEl = slots.shell;
  noticeSlotEl = slots.noticeSlot;
  mountElById = slots.mountById;
  pageBarSlotById = slots.barSlotById;
  document.body.appendChild(shellEl);

  window.visualViewport?.addEventListener('resize', syncSoftKeyboardOpen);
  window.addEventListener('popstate', onPopState);
}

function goBackFromSession() {
  const currentScreenId = uiState.snapshot().phoneScreen;
  if (currentScreenId && isPageScreen(currentScreenId) && canStepBackInSessionPage()) {
    stepBackInSessionPage();
    syncPhoneHistory();
    return;
  }
  showScreen(isShowingOneSession() ? TERMINAL : BOARD);
}

function placeSessionBar(screenId: string) {
  if (!terminalScreen) return;
  const pageBarSlot = pageBarSlotById.get(screenId);
  if (pageBarSlot) {
    if (terminalScreen.topBarEl.parentElement !== pageBarSlot) releaseElement(terminalScreen.topBarEl);
    adoptElement(terminalScreen.topBarEl, pageBarSlot);
  }
  if (!pageBarSlot) releaseElement(terminalScreen.topBarEl);
}

function isPageScreen(screenId: string) {
  return pageScreenIds.has(screenId);
}

const phonePageHost: SessionPageHost = {
  placement: 'screen',
  sessionId: () => terminalScreen?.getSessionId() ?? null,
  elementFor: (page) => {
    const mountEl = mountElById.get(page.id);
    if (!mountEl) throw new Error(`Phone page ${page.id} is not built`);
    return mountEl;
  },
  didShow: (page) => {
    if (uiState.snapshot().phoneScreen !== page.id) showScreen(page.id);
  },
  didHide: (page) => {
    if (uiState.snapshot().phoneScreen === page.id) showScreen(TERMINAL);
  },
};

function openSession(sessionId: string) {
  if (!sessionUIs.has(sessionId)) return;
  if (!boardScreen || !terminalScreen) throw new Error('Phone shell is not built');
  hideRemoteView();
  noteSessionViewed(sessionId);
  requestSessionOpen(sessionId, 'dormant-fallback');
  selectSession(sessionId);
  terminalScreen.show(sessionId);
  isBoardStale = true;
  showScreen(TERMINAL);
}

function reopensNodeSession() {
  return !terminalScreen?.getSessionId() && !shownRemoteView() && reopenNodeSession();
}

function followRemoteView() {
  if (!active) return;
  if (!shownRemoteView() && uiState.snapshot().phoneScreen === TERMINAL) showScreen(BOARD);
  refreshPhoneBoard();
}

interface PhoneHistoryState {
  glimmervoidScreen?: unknown;
  glimmervoidNested?: unknown;
  glimmervoidDepth?: unknown;
}

function rootScreenOf(screenId: string) {
  return isPageScreen(screenId) ? TERMINAL : screenId;
}

function isOpenedFromMore(screenId: string) {
  return screenId !== MORE && panels.some((panel) => panel.id === screenId) && !shellView.peek().chosenKeys.some((key) => key.id === screenId);
}

function historyScreenAt(screenId: string, depth: number) {
  return depth === 1 && isOpenedFromMore(screenId) ? MORE : screenId;
}

function historyStateFor(shownScreenId: string, depth: number) {
  const screenId = historyScreenAt(shownScreenId, depth);
  if (depth > 1) return { glimmervoidScreen: screenId, glimmervoidNested: true, glimmervoidDepth: depth };
  return { glimmervoidScreen: screenId };
}

function screenIdFromHistoryState(state: unknown): string | null {
  const named = (state as PhoneHistoryState | null)?.glimmervoidScreen;
  return typeof named === 'string' ? named : null;
}

function historyDepthOf(state: unknown) {
  if (!screenIdFromHistoryState(state)) return 0;
  const { glimmervoidDepth, glimmervoidNested } = state as PhoneHistoryState;
  if (typeof glimmervoidDepth === 'number' && Number.isInteger(glimmervoidDepth) && glimmervoidDepth > 1) return glimmervoidDepth;
  return glimmervoidNested === true ? 2 : 1;
}

function canGoBackWithin(screenId: string) {
  if (isPageScreen(screenId)) return canStepBackInSessionPage();
  return hooks.canGoBack?.(screenId) ?? false;
}

function goBackWithin(screenId: string) {
  if (isPageScreen(screenId)) {
    stepBackInSessionPage();
    return;
  }
  hooks.onBack?.(screenId);
}

function desiredHistoryDepth(screenId: string) {
  if (screenId === BOARD) return 0;
  const ownDepth = isOpenedFromMore(screenId) ? 2 : 1;
  return canGoBackWithin(screenId) ? ownDepth + 1 : ownDepth;
}

function isCurrentHistoryStateFor(screenId: string, depth: number) {
  return screenIdFromHistoryState(history.state) === historyScreenAt(screenId, depth) && historyDepthOf(history.state) === depth;
}

export function syncPhoneHistory() {
  if (!active || isEmbedded() || urlAwaitingOwnHistoryPop !== null) return;
  const screenId = uiState.snapshot().phoneScreen || BOARD;
  const desiredDepth = desiredHistoryDepth(screenId);
  if (pushedHistoryDepth > desiredDepth) {
    urlAwaitingOwnHistoryPop = location.href;
    history.go(desiredDepth - pushedHistoryDepth);
    pushedHistoryDepth = desiredDepth;
    return;
  }
  if (pushedHistoryDepth > 0 && !isCurrentHistoryStateFor(screenId, pushedHistoryDepth)) history.replaceState(historyStateFor(screenId, pushedHistoryDepth), '');
  while (pushedHistoryDepth < desiredDepth) {
    pushedHistoryDepth += 1;
    history.pushState(historyStateFor(screenId, pushedHistoryDepth), '');
  }
}

function adoptInheritedHistory() {
  const inherited = screenIdFromHistoryState(history.state);
  pushedHistoryDepth = historyDepthOf(history.state);
  return inherited && canShowScreen(inherited) ? inherited : BOARD;
}

function onPopState(event: PopStateEvent) {
  if (!active) return;
  if (urlAwaitingOwnHistoryPop !== null) {
    history.replaceState(history.state, '', urlAwaitingOwnHistoryPop);
    urlAwaitingOwnHistoryPop = null;
    syncPhoneHistory();
    return;
  }
  const target = screenIdFromHistoryState(event.state);
  const targetScreenId = target && canShowScreen(target) ? target : BOARD;
  pushedHistoryDepth = historyDepthOf(event.state);
  const currentScreenId = uiState.snapshot().phoneScreen;
  const isLeavingNestedScreen = targetScreenId === currentScreenId && canGoBackWithin(currentScreenId) && pushedHistoryDepth < desiredHistoryDepth(currentScreenId);
  if (isLeavingNestedScreen) goBackWithin(currentScreenId);
  applyScreen(targetScreenId);
  syncPhoneHistory();
}

function openPhonePage(pageId: string) {
  const sessionId = terminalScreen?.getSessionId();
  if (!sessionId) return false;
  openSessionPage(pageId, sessionId);
  return isSessionPageOpen(pageId, sessionId);
}

function applyScreen(requestedScreenId: string) {
  if (!terminalScreen) throw new Error('Phone shell is not built');
  uiState.dispatch('setPhoneScreen', requestedScreenId);
  const isPageOpened = isPageScreen(requestedScreenId) && openPhonePage(requestedScreenId);
  const isWaitingForSession = isPageScreen(requestedScreenId) && !isPageOpened && !terminalScreen.getSessionId();
  pendingRestoreScreenId = isWaitingForSession ? requestedScreenId : null;
  const screenId = isPageScreen(requestedScreenId) && !isPageOpened ? TERMINAL : requestedScreenId;
  if (screenId !== requestedScreenId) uiState.dispatch('setPhoneScreen', screenId);
  if (!isPageScreen(screenId)) closeSessionPage();
  placeSessionBar(screenId);
  shellView.update((view) => ({ ...view, screenId }));
  flush();
  if (screenId === BOARD && isBoardStale) {
    isBoardStale = false;
    boardScreen?.refresh();
  }
  hooks.onScreenShown?.(screenId);
  if (screenId === TERMINAL) {
    terminalScreen.reveal();
    reopensNodeSession();
    return;
  }
  terminalScreen.unview();
  if (isPageScreen(screenId)) {
    const shownSessionId = terminalScreen.getSessionId();
    if (shownSessionId) markSessionSeen(shownSessionId);
  }
}

function canShowScreen(screenId: string) {
  return screenIds.has(screenId) && !isScreenUnavailable(screenId);
}

function showScreen(screenId: string) {
  if (!shellEl || !canShowScreen(screenId)) return;
  if (rootScreenOf(screenId) === TERMINAL && reopensNodeSession()) return;
  applyScreen(screenId);
  syncPhoneHistory();
}

export function orderPhonePanels(orderedViewIds: readonly string[]) {
  panels.sort((first, second) => orderedViewIds.indexOf(first.id) - orderedViewIds.indexOf(second.id));
  shellView.update((view) => ({ ...view, panels: [...panels] }));
}

export function setPhoneKeys(chosenKeys: readonly PhoneKey[]) {
  shellView.update((view) => ({ ...view, chosenKeys }));
  syncPhoneHistory();
}

export function addPhonePanel(panel: PhonePanel<AdoptableElement>) {
  if (panels.some((shownPanel) => shownPanel.id === panel.id)) return;
  panels.push(panel);
  if (!shellEl) return;
  screenIds.add(panel.id);
  shellView.update((view) => ({ ...view, panels: [...panels] }));
  if (!active) return;
  flush();
  adoptElement(panel.el, mountElById.get(panel.id));
  panel.el.hidden = false;
}

export function mountPhoneShell(options?: PhoneShellHooks) {
  hooks = options || {};
  panels = hooks.panels || [];
}

export function activatePhoneShell({ sessionId, linkedScreenId }: { sessionId?: string; linkedScreenId?: string } = {}) {
  if (active) return;
  build();
  if (!shellEl || !boardScreen || !terminalScreen) throw new Error('Phone shell is not built');
  active = true;
  shellEl.hidden = false;
  for (const control of (hooks.headerControls || [])) adoptElement(control, boardScreen.topBarEl);
  adoptElement(hooks.noticeStack, noticeSlotEl);
  setSessionPageHost(phonePageHost);
  for (const panel of panels) {
    adoptElement(panel.el, mountElById.get(panel.id));
    panel.el.hidden = false;
  }
  syncSoftKeyboardOpen();
  if (sessionId) terminalScreen.show(sessionId);
  const startScreen = adoptInheritedHistory();
  refreshPhoneBoard();
  if (linkedScreenId && canShowScreen(linkedScreenId)) {
    showScreen(linkedScreenId);
    return;
  }
  if ((sessionId || shownRemoteView()) && startScreen === BOARD) {
    showScreen(TERMINAL);
    return;
  }
  applyScreen(startScreen);
  syncPhoneHistory();
}

export function deactivatePhoneShell() {
  if (!active) return;
  if (!shellEl || !terminalScreen) throw new Error('Phone shell is not built');
  active = false;
  terminalScreen.clear();
  releaseSessionPageHost(phonePageHost);
  for (const panel of panels) releaseElement(panel.el);
  for (const control of (hooks.headerControls || [])) releaseElement(control);
  releaseElement(hooks.noticeStack);
  shellEl.hidden = true;
  shellEl.removeAttribute('data-keyboard');
  resetSoftKeyboardBaseline();
  if (pushedHistoryDepth > 0) history.go(-pushedHistoryDepth);
  pushedHistoryDepth = 0;
  urlAwaitingOwnHistoryPop = null;
  pendingRestoreScreenId = null;
}

export function isPhoneShellActive() {
  return active;
}

export function getPhoneSessionId() {
  return active && terminalScreen ? terminalScreen.getSessionId() : null;
}

export function getVisiblePhoneSessionId() {
  if (!active || !terminalScreen) return null;
  if (rootScreenOf(uiState.snapshot().phoneScreen || BOARD) !== TERMINAL) return null;
  return terminalScreen.getSessionId();
}

export function refreshPhoneBoard() {
  if (!active) return;
  if (!boardScreen || !terminalScreen) throw new Error('Phone shell is not built');
  restoreShownSession();
  const visibleRootScreen = rootScreenOf(uiState.snapshot().phoneScreen || BOARD);
  isBoardStale = visibleRootScreen !== BOARD;
  if (!isBoardStale) boardScreen.refresh();
  terminalScreen.refresh();
  const terminalSessionId = terminalScreen.getSessionId();
  const isTerminalSessionGone = !shownRemoteView() && !isOpeningNodeSession() && (!terminalSessionId || !isSessionShown(terminalSessionId));
  if (visibleRootScreen === TERMINAL && isTerminalSessionGone) showScreen(BOARD);
  const isFocusDotShown = jumpTargetCount(attentionTally.counts) > 0;
  shellView.update((view) => (view.isFocusDotShown === isFocusDotShown ? view : { ...view, isFocusDotShown }));
}

export function showPhoneSession(sessionId: string) {
  if (!active) return false;
  openSession(sessionId);
  return true;
}

export function showPhoneRemoteView(view: RemoteView) {
  if (!active) return false;
  terminalScreen?.clear();
  showRemoteView(view, { takesFocus: false });
  isBoardStale = true;
  showScreen(TERMINAL);
  return true;
}

export function showPhoneScreen(screenId: string) {
  if (!active || !canShowScreen(screenId)) return false;
  showScreen(screenId);
  return true;
}

export function setPhoneScreenAvailable(screenId: string, isAvailable: boolean) {
  const otherUnavailableIds = shellView.peek().unavailableIds.filter((id) => id !== screenId);
  shellView.update((view) => ({ ...view, unavailableIds: isAvailable ? otherUnavailableIds : [...otherUnavailableIds, screenId] }));
  if (!isAvailable && active && uiState.snapshot().phoneScreen === screenId) showScreen(BOARD);
}

export function setPhoneScreenAttention(screenId: string, attention: string | boolean | null) {
  const level = typeof attention === 'string' && attention ? attention : attention === true;
  shellView.update((view) => ({ ...view, attentionById: { ...view.attentionById, [screenId]: level } }));
}

function restoreShownSession() {
  if (!terminalScreen) throw new Error('Phone shell is not built');
  if (terminalScreen.getSessionId() || shownRemoteView() || canOpenNodeRow(lastViewedNodeRowId() ?? '')) return;
  const id = getRestorableSessionId();
  if (!id) {
    pendingRestoreScreenId = null;
    return;
  }
  terminalScreen.show(id);
  selectSession(id, { rememberFocus: false });
  const deferredScreenId = pendingRestoreScreenId;
  pendingRestoreScreenId = null;
  if (deferredScreenId && canShowScreen(deferredScreenId)) showScreen(deferredScreenId);
}
