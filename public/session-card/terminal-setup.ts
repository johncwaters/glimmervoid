import type { Terminal } from '@xterm/xterm';
import { currentTerminalFontFamily } from '../mono-font.ts';
import type { SessionUi } from './card-registry.ts';
import { sessionUIs } from './card-registry.ts';
import { usesSoftKeyboard } from '../form-factor.ts';
import { isSoftKeyboardOpen, onSoftKeyboardOpenChange } from '../visible-viewport.ts';
import { canClaimTerminalKey, currentNextAttentionKeyCode, SHORTCUT_PLATFORM } from '../shortcuts.ts';
import { escapesFocusedTerminal, resolveDashboardShortcut } from '../shortcuts-core.ts';
import { getTerminalTheme } from '../theme.ts';
import type { TerminalGrid } from './grid-core.ts';
import { decideGridActions, decideGridEngagementEdge, retainGridClaimForReconnect, isFollowingGrid, isViewerEngaged } from './grid-core.ts';
import { createTerminalLinkPopup } from './terminal-link-popup.ts';
import { osc8LinkHandler, registerUrlLinkProvider } from './terminal-links.ts';
import { isSelectionMirrorShown, showSelectionMirror } from './selection-mirror.ts';
import { mobileKeyBytes } from '../mobile-keys.ts';
import { wireTouchScroll } from './touch-scroll.ts';
import { reacquireWebglIfStale, releaseWebgl, tryLoadWebGL } from './webgl-pool.ts';
import type { XtermRuntime } from './xterm-runtime.ts';
import { buildTerminalNotices, copyAgentClipboardText, decodeOsc52Payload, offerClipboardCopy, refreshJumpToLatest, reportClipboardFailure } from './terminal-notices.ts';
import { sendTerminalInput, wireSoftKeyboardInput } from './terminal-input.ts';
import { panTerminalByTouchDelta, panTerminalToCursor, panTerminalToCursorIfFollowing, resetTerminalPan, runWithWheelPanSuppressed } from './terminal-pan.ts';
import { ensureConnectingOverlay, isSnapshotDraining } from './terminal-data-socket.ts';

function isDashboardShortcutInActiveView(ev: KeyboardEvent) {
  const shortcut = resolveDashboardShortcut(ev, SHORTCUT_PLATFORM, { isTerminalFocused: true }, currentNextAttentionKeyCode());
  if (!shortcut) return false;
  if (!canClaimTerminalKey(shortcut.action)) return false;
  return escapesFocusedTerminal(shortcut, document.body.dataset.activeView);
}

const GRID_SETTLE_MS = 250;

const MOBILE_WIDTH_QUERY = '(max-width: 768px)';

const MOBILE_FONT_SIZE = 12;

const DESKTOP_FONT_SIZE = 14;

const TERMINAL_SCROLLBACK = 50000;

let _hasWindowBlurredSinceFocus = false;

window.addEventListener('blur', () => { _hasWindowBlurredSinceFocus = true; });
window.addEventListener('focus', () => { _hasWindowBlurredSinceFocus = false; });

onSoftKeyboardOpenChange((isOpen) => {
  requestAnimationFrame(() => {
    for (const ui of sessionUIs.values()) {
      if (isOpen) {
        if (ui.term && ui._isActiveViewer?.() && isSoftKeyboardOpen()) panTerminalToCursor(ui.termWrap, ui.term);
        continue;
      }
      resetTerminalPan(ui.termWrap);
      if (ui.term && ui._isActiveViewer?.()) ui._syncGrid?.();
    }
  });
});

function wireTerminalKeyHandler(term: Terminal, ui: SessionUi): void {
  term.attachCustomKeyEventHandler((event) => {
    if (event.shiftKey && event.key === 'Enter') {
      if (event.type === 'keydown') sendTerminalInput(ui, '\x1b\r');
      return false;
    }
    if (event.type !== 'keydown') return true;
    if (isDashboardShortcutInActiveView(event)) return false;
    const isCtrl = event.ctrlKey || event.metaKey;
    if (isCtrl && event.key === 'c' && term.hasSelection()) {
      setTimeout(() => term.clearSelection(), 0);
      return false;
    }
    if (isCtrl && event.key === 'v') return false;
    if (isCtrl && event.key === 'Backspace') {
      sendTerminalInput(ui, '\x1b\x7f');
      return false;
    }
    return true;
  });
}

function wireTerminalOscHandlers(term: Terminal, ui: SessionUi): void {
  term.parser.registerOscHandler(52, (data) => {
    const semi = data.indexOf(';');
    if (semi < 0) return true;
    const payload = data.slice(semi + 1);
    if (payload === '' || payload === '?') return true;
    let text: string;
    try {
      text = decodeOsc52Payload(payload);
    } catch (error) {
      reportClipboardFailure(ui, 'osc52 decode', error);
      return true;
    }
    const hasActivation = document.hasFocus()
      && navigator.userActivation?.isActive !== false;
    if (!hasActivation) {
      offerClipboardCopy(ui, text);
      return true;
    }
    copyAgentClipboardText(ui, text);
    return true;
  });

  for (const colorQuerySlot of [10, 11]) {
    term.parser.registerOscHandler(colorQuerySlot, (data) => data.split(';').includes('?'));
  }
}

function isViewerEngagedAt(card: HTMLElement) {
  const activeElement = document.activeElement;
  return isViewerEngaged({
    isDocumentVisible: document.visibilityState === 'visible',
    isDocumentFocused: document.hasFocus(),
    hasFocusInsideCard: activeElement instanceof Node && card.contains(activeElement),
    hasWindowBlurredSinceFocus: _hasWindowBlurredSinceFocus,
    isPhoneLayout: usesSoftKeyboard(),
  });
}

function setupTerminal(termWrap: HTMLElement, ui: SessionUi, xtermRuntime: XtermRuntime) {
  const fontSize = (usesSoftKeyboard() || window.matchMedia?.(MOBILE_WIDTH_QUERY).matches) ? MOBILE_FONT_SIZE : DESKTOP_FONT_SIZE;
  const term = new xtermRuntime.Terminal({
    cursorBlink: false,
    fontSize,
    fontFamily: currentTerminalFontFamily(),
    theme: getTerminalTheme(),
    scrollback: TERMINAL_SCROLLBACK,
    allowProposedApi: true,
  });

  const fitAddon = new xtermRuntime.FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(new xtermRuntime.Unicode11Addon());
  term.unicode.activeVersion = '11';
  ensureConnectingOverlay(termWrap);
  term.open(termWrap);
  buildTerminalNotices(termWrap, ui, term, () => panTerminalToCursor(termWrap, term));
  const linkPopup = createTerminalLinkPopup(term, ui);
  term.options.linkHandler = osc8LinkHandler(term, linkPopup);
  registerUrlLinkProvider(term, linkPopup);

  ui.term = term;
  ui.fitAddon = fitAddon;
  releaseWebgl(ui);

  let gridRafId: number | null = null;
  let settleTimerId: ReturnType<typeof setTimeout> | null = null;
  let isActiveViewer = false;
  let lastClaim: TerminalGrid | null = null;
  let preKeyboardClaim: TerminalGrid | null = null;
  let owedClaim: TerminalGrid | null = null;

  function cancelSettle() {
    if (settleTimerId === null) return;
    clearTimeout(settleTimerId);
    settleTimerId = null;
  }

  function measureProposal(): TerminalGrid | null {
    if (!isActiveViewer) return null;
    const liveFitAddon = ui.fitAddon;
    if (!liveFitAddon) return null;
    const proposed = liveFitAddon.proposeDimensions();
    if (!proposed) return null;
    return { cols: proposed.cols, rows: proposed.rows };
  }

  function sendGridClaim(grid: TerminalGrid): boolean {
    if (!isActiveViewer) return false;
    if (!isViewerEngagedAt(ui.card)) return false;
    if (ui.dataWs?.readyState !== WebSocket.OPEN) return false;
    ui.dataWs.send(JSON.stringify({ type: 'claim', cols: grid.cols, rows: grid.rows }));
    lastClaim = grid;
    if (!isSoftKeyboardOpen()) preKeyboardClaim = grid;
    if (isSoftKeyboardOpen() && preKeyboardClaim && preKeyboardClaim.cols !== grid.cols) preKeyboardClaim = null;
    owedClaim = null;
    const following = isFollowingGrid({ authoritative: ui.ptySize ?? null, isActiveViewer, lastClaim });
    ui.card.dataset.grid = following ? 'following' : 'exact';
    return true;
  }

  function settleThenClaim(grid: TerminalGrid) {
    cancelSettle();
    owedClaim = grid;
    settleTimerId = setTimeout(() => {
      settleTimerId = null;
      sendGridClaim(grid);
    }, GRID_SETTLE_MS);
  }

  function retryOwedClaim() {
    if (!owedClaim) return;
    if (settleTimerId !== null) return;
    sendGridClaim(owedClaim);
  }

  function syncGrid({ isActivationEdge = false }: { isActivationEdge?: boolean } = {}) {
    const liveTerm = ui.term;
    if (!liveTerm) return;
    const actions = decideGridActions({
      authoritative: ui.ptySize ?? null,
      applied: { cols: liveTerm.cols, rows: liveTerm.rows },
      proposal: measureProposal(),
      isActiveViewer,
      isDataWsOpen: ui.dataWs?.readyState === WebSocket.OPEN,
      lastClaim,
      retainedClaim: preKeyboardClaim,
      isSoftKeyboardOpen: isSoftKeyboardOpen(),
    });
    if (actions.resizeTo) liveTerm.resize(actions.resizeTo.cols, actions.resizeTo.rows);
    ui.card.dataset.grid = actions.isFollowing ? 'following' : 'exact';
    if (!actions.keepsPendingSettle) {
      cancelSettle();
      owedClaim = null;
    }
    if (actions.sendUnview) {
      lastClaim = null;
      ui.dataWs?.send(JSON.stringify({ type: 'unview' }));
      return;
    }
    if (!actions.owedClaim) return;
    if (isActivationEdge && sendGridClaim(actions.owedClaim)) return;
    settleThenClaim(actions.owedClaim);
  }

  function handleEngagementEdge() {
    const edge = decideGridEngagementEdge({
      authoritative: ui.ptySize ?? null,
      isActiveViewer,
      isDocumentEngaged: isViewerEngagedAt(ui.card),
      isDataWsOpen: ui.dataWs?.readyState === WebSocket.OPEN,
      lastClaim,
    });
    if (edge === 'none') return;
    cancelSettle();
    if (edge === 'rebid') lastClaim = null;
    syncGrid({ isActivationEdge: true });
  }

  const resizeObserver = new ResizeObserver(() => {
    if (gridRafId !== null) return;
    gridRafId = requestAnimationFrame(() => {
      gridRafId = null;
      if (isSelectionMirrorShown(termWrap)) return;
      syncGrid();
      if (isSoftKeyboardOpen()) panTerminalToCursorIfFollowing(termWrap, term);
    });
  });
  resizeObserver.observe(termWrap);
  ui.resizeObserver = resizeObserver;
  ui._syncGrid = syncGrid;
  ui._resetGridClaim = () => {
    cancelSettle();
    owedClaim = retainGridClaimForReconnect({ isActiveViewer, lastClaim, owedClaim });
    lastClaim = null;
  };
  ui._retryOwedGridClaim = retryOwedClaim;
  ui._syncGridOnEngagementEdge = handleEngagementEdge;
  ui._isActiveViewer = () => isActiveViewer;
  ui._setActiveViewer = (isActive: boolean) => {
    if (isActiveViewer === isActive) return;
    isActiveViewer = isActive;
    cancelSettle();
    owedClaim = null;
    if (!isActive) {
      preKeyboardClaim = null;
      resetTerminalPan(termWrap);
    }
    if (isActive) {
      reacquireWebglIfStale(ui);
      if (isSoftKeyboardOpen()) requestAnimationFrame(() => { if (ui.term && isSoftKeyboardOpen()) panTerminalToCursor(termWrap, ui.term); });
    }
    syncGrid({ isActivationEdge: true });
  };
  ui.card.addEventListener('focusin', () => {
    _hasWindowBlurredSinceFocus = false;
    handleEngagementEdge();
  }, { signal: ui.abortController.signal });

  tryLoadWebGL(ui);

  let scrollRafId: number | null = null;
  term.onScroll(() => {
    if (isSnapshotDraining(ui)) return;
    if (scrollRafId !== null) return;
    scrollRafId = requestAnimationFrame(() => {
      scrollRafId = null;
      if (!ui.term || isSnapshotDraining(ui)) return;
      ui.term.refresh(0, ui.term.rows - 1);
      refreshJumpToLatest(ui, ui.term);
    });
  });
  term.onWriteParsed(() => {
    if (isSnapshotDraining(ui)) return;
    refreshJumpToLatest(ui, term, { hasNewOutput: true });
    if (isSoftKeyboardOpen()) panTerminalToCursorIfFollowing(termWrap, term);
  });

  wireTerminalOscHandlers(term, ui);
  wireTerminalKeyHandler(term, ui);
  wireSoftKeyboardInput(termWrap, term, ui);
  wireTouchScroll(termWrap, term, {
    onStillHold: () => showSelectionMirror(term, termWrap, () => ui._syncGrid?.()),
    onScrollSentAsArrowKeys: () => ui._resetSoftKeyboardBuffer?.(),
    onPan: (deltaYPx) => panTerminalByTouchDelta(termWrap, term, deltaYPx),
    onWheelDispatch: runWithWheelPanSuppressed,
    onDoubleTap: () => {
      ui._resetSoftKeyboardBuffer?.();
      sendTerminalInput(ui, mobileKeyBytes('tab'));
    },
  });
}

export { setupTerminal };
