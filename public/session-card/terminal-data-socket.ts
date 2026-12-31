import type { Terminal } from '@xterm/xterm';
import type { SessionUi } from './card-registry.ts';
import { el } from '../dom-helpers.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { nextReconnectDelayMs } from '../reconnect-backoff.ts';
import { HANDSHAKE_DEADLINE_MS } from '../connection-supervisor-core.ts';
import { noteWakeMark } from '../wake-timeline.ts';
import { createHandshakeRace } from '../handshake-race-core.ts';
import type { HandshakeRace } from '../handshake-race-core.ts';
import { renderScheduler } from '../render-scheduler.ts';
import { HOME_SERVER, serverSocketUrl } from '../server-url.ts';
import { clearPageToken, loadPageToken, pageToken, withPageToken } from '../ws-token.ts';
import { noteSessionOutput } from './activity.ts';
import { findSessionUi, sessionUIs } from './card-registry.ts';
import type { DataFrameState } from './grid-core.ts';
import { dataAttachPath, readDataFrame, shouldRequestDeepHistory } from './grid-core.ts';
import { isCardBorrowed, uiState } from '../ui-state-core.ts';
import { decideTerminalLinkState } from './terminal-link-core.ts';
import { replaceControlSocketOf, reportEveryLineToServerLog, serverOfSession } from '../control-ws.ts';
import { button } from '../ui/button.ts';
import { describeDataAttach, SCREEN_RESET } from '#shared/contracts/data-messages.ts';
import { BRAND_MARK_BRACKETS, BRAND_MARK_VIEWBOX } from '#shared/brand-mark.ts';
import { clock } from '#shared/clock.ts';
import { createSvgShape } from '../svg-dom.ts';
import { onSessionTick } from './session-tick.ts';
import { CONNECTION_LOST_TEXT, isScrolledAwayFromLatest, refreshJumpToLatest } from './terminal-notices.ts';
import { cleanupTerminalInput, handleTerminalInputAck, isInputHeldForWakeCheck, resetTerminalInputInFlight, sendQueuedInput } from './terminal-input.ts';
import { panTerminalOnSnapshotDrain } from './terminal-pan.ts';
import { paintCloneOverlay, watchCloneOverlays } from './clone-overlay.ts';

let nextDataSocketId = 0;
const deepHistoryLinesFromBottomBySessionUi = new WeakMap<SessionUi, number>();
const restoredLinesFromBottomBySessionUi = new WeakMap<SessionUi, number>();
const sessionUisWithDeepHistory = new WeakSet<SessionUi>();
const sessionUisReattachingQuietly = new WeakSet<SessionUi>();
const sessionUisReconnectingWhenShown = new WeakSet<SessionUi>();
const sessionUisWithoutTerminal = new WeakSet<SessionUi>();

function hasNoTerminal(ui: SessionUi): boolean {
  return ui.hasTerminal === false || sessionUisWithoutTerminal.has(ui);
}

type TerminalDrainKind = 'none' | 'reset-snapshot' | 'catchup';
type OutputFlowState = 'paused' | 'resuming' | 'flowing';
type SnapshotScrollTarget = 'bottom' | 'preserve' | number;
const CATCHUP_HIDE_MIN_BYTES = 4096;
const ERASE_SCROLLBACK_SEQUENCE = '\x1b[3J';
const ERASE_SCREEN_SEQUENCE = '\x1b[2J';
const FULL_RESET_SEQUENCE = '\x1bc';

interface PendingSnapshotDrain {
  count: number;
  scrollTarget: SnapshotScrollTarget;
}

const pendingSnapshotDrainBySessionUi = new WeakMap<SessionUi, PendingSnapshotDrain>();

function classifyTerminalDrain(frameText: string, isAwaitingResumeCatchup: boolean): TerminalDrainKind {
  if (frameText.startsWith(SCREEN_RESET)) return 'reset-snapshot';
  const clearsScrollback = frameText.includes(ERASE_SCROLLBACK_SEQUENCE);
  if (clearsScrollback && frameText.length >= CATCHUP_HIDE_MIN_BYTES) return 'catchup';
  if (!isAwaitingResumeCatchup) return 'none';
  if (frameText.length >= CATCHUP_HIDE_MIN_BYTES || clearsScrollback || frameText.includes(ERASE_SCREEN_SEQUENCE) || frameText.includes(FULL_RESET_SEQUENCE)) return 'catchup';
  return 'none';
}

function isSnapshotDraining(ui: SessionUi): boolean {
  return (pendingSnapshotDrainBySessionUi.get(ui)?.count ?? 0) > 0;
}

function beginSnapshotDrain(ui: SessionUi, drainKind: Exclude<TerminalDrainKind, 'none'>, incomingTarget: SnapshotScrollTarget) {
  const existing = pendingSnapshotDrainBySessionUi.get(ui);
  const nextCount = (existing?.count ?? 0) + 1;
  const scrollTarget = drainKind === 'reset-snapshot' || !existing ? incomingTarget : existing.scrollTarget;
  pendingSnapshotDrainBySessionUi.set(ui, { count: nextCount, scrollTarget });
  ui.card.dataset.snapshotLoading = 'true';
}

function clearSnapshotDrain(ui: SessionUi) {
  pendingSnapshotDrainBySessionUi.delete(ui);
  delete ui.card.dataset.snapshotLoading;
}

function finishSnapshotDrain(ui: SessionUi, term: Terminal) {
  const existing = pendingSnapshotDrainBySessionUi.get(ui);
  if (!existing) return;
  const remainingCount = existing.count - 1;
  if (remainingCount > 0) {
    pendingSnapshotDrainBySessionUi.set(ui, { count: remainingCount, scrollTarget: existing.scrollTarget });
    return;
  }
  const { scrollTarget } = existing;
  clearSnapshotDrain(ui);
  if (typeof scrollTarget === 'number') term.scrollToLine(Math.max(0, term.buffer.active.length - scrollTarget));
  if (scrollTarget === 'bottom') panTerminalOnSnapshotDrain(ui.termWrap, term);
  term.refresh(0, term.rows - 1);
  refreshJumpToLatest(ui, term);
}

function rememberScrollOffsetForReattach(ui: SessionUi, term: Terminal) {
  if (isSnapshotDraining(ui)) return;
  if (deepHistoryLinesFromBottomBySessionUi.has(ui)) return;
  if (!isScrolledAwayFromLatest(term)) return;
  const buffer = term.buffer.active;
  const linesFromBottom = buffer.length - buffer.viewportY;
  if (sessionUisWithDeepHistory.has(ui)) {
    deepHistoryLinesFromBottomBySessionUi.set(ui, linesFromBottom);
    return;
  }
  restoredLinesFromBottomBySessionUi.set(ui, linesFromBottom);
}

function requestDeepHistoryAtTop(ui: SessionUi, sessionId: string, viewportTopLine: number) {
  if (isSnapshotDraining(ui)) return;
  const term = ui.term;
  if (!term) return;
  const shouldRequest = shouldRequestDeepHistory({
    viewportTopLine,
    scrollbackLineCount: term.buffer.active.baseY,
    isDeepHistoryLoadedOrPending: sessionUisWithDeepHistory.has(ui),
  });
  if (!shouldRequest) return;
  sessionUisWithDeepHistory.add(ui);
  sessionUisReattachingQuietly.add(ui);
  deepHistoryLinesFromBottomBySessionUi.set(ui, term.buffer.active.length - viewportTopLine);
  reconnectDataWs(sessionId);
}

const outputFlowBySocket = new WeakMap<WebSocket, OutputFlowState>();

function isTerminalOutputWanted(sessionId: string) {
  return document.visibilityState === 'visible' && isCardBorrowed(sessionId);
}

function syncTerminalOutputFlow(ui: SessionUi | null | undefined, sessionId: string) {
  if (ui && reconnectIfDeferredAndShown(ui, sessionId)) return;
  const socket = ui?.dataWs;
  if (!ui || socket?.readyState !== WebSocket.OPEN) return;
  const isWanted = isTerminalOutputWanted(sessionId);
  const currentFlow = outputFlowBySocket.get(socket);
  const isAlreadyFlowing = currentFlow === 'flowing' || currentFlow === 'resuming';
  if (currentFlow !== undefined && isAlreadyFlowing === isWanted) return;
  outputFlowBySocket.set(socket, isWanted ? 'resuming' : 'paused');
  socket.send(JSON.stringify({ type: isWanted ? 'resume-output' : 'pause-output' }));
}

function syncEveryTerminalOutputFlow() {
  for (const [sessionId, ui] of sessionUIs) syncTerminalOutputFlow(ui, sessionId);
}

document.addEventListener('visibilitychange', syncEveryTerminalOutputFlow);
uiState.subscribe((_state, changedKeys) => {
  if (changedKeys.includes('borrowedCardId') || changedKeys.includes('borrowedShellCardId')) syncEveryTerminalOutputFlow();
});

function isStillCurrentAndDetached(sessionId: string, ui: SessionUi) {
  return sessionUIs.get(sessionId) === ui && !ui.dataWs;
}

function findConnectingOverlay(termWrap: HTMLElement) {
  return termWrap.querySelector(':scope > .terminal-connecting');
}

function buildConnectingMark() {
  const mark = createSvgShape('svg', { class: 'loading-mark', viewBox: BRAND_MARK_VIEWBOX, 'aria-hidden': 'true' });
  for (const { side, d } of BRAND_MARK_BRACKETS) mark.append(createSvgShape('path', { class: 'loading-mark-bracket', 'data-side': side, d }));
  return mark;
}

const RECONNECTING_TEXT = 'Reconnecting';

const buildConnectingPart = (className: string, text = '') => el('div', className, text);

function buildConnectionLost(termWrap: HTMLElement) {
  const connectionLost = buildConnectingPart('terminal-connection-lost');
  const headline = buildConnectingPart('terminal-connection-lost-headline', CONNECTION_LOST_TEXT);
  headline.setAttribute('role', 'alert');
  connectionLost.append(
    headline,
    buildConnectingPart('terminal-connection-lost-next-try', RECONNECTING_TEXT),
    button({ variant: 'secondary', label: 'Reconnect', onClick: () => reconnectNow(termWrap) }),
  );
  return connectionLost;
}

function ensureConnectingOverlay(termWrap: HTMLElement) {
  if (findConnectingOverlay(termWrap)) return;
  const overlay = el('div', 'terminal-connecting');
  overlay.append(buildConnectingMark(), buildConnectingPart('terminal-connecting-label', 'Connecting'), buildConnectionLost(termWrap));
  termWrap.append(overlay);
}

function reconnectNow(termWrap: HTMLElement) {
  replaceControlSocketOf(serverOfSession(termWrap.closest<HTMLElement>('[data-id]')?.dataset.id ?? ''));
  reconnectShownTerminals();
  if (!isPhoneLayout()) termWrap.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus();
}

const terminalLinkSubscribers = new Set<() => void>();

const sessionUisAwaitingXterm = new WeakSet<SessionUi>();

function onTerminalLinkChange(notify: () => void) {
  terminalLinkSubscribers.add(notify);
  return () => terminalLinkSubscribers.delete(notify);
}

function countShownConnectingTerminals() {
  let shownConnectingTerminalCount = 0;
  for (const [sessionId, ui] of sessionUIs) {
    if (ui.card.dataset.link === 'connecting' && isTerminalOutputWanted(sessionId)) shownConnectingTerminalCount++;
  }
  return shownConnectingTerminalCount;
}

function refreshTerminalLink(ui: SessionUi) {
  const decidedLinkState = decideTerminalLinkState({
    hasTerminal: !hasNoTerminal(ui) && (ui.term !== null || sessionUisAwaitingXterm.has(ui)),
    isSocketOpen: ui.dataWs?.readyState === WebSocket.OPEN,
    isInputHeld: isInputHeldForWakeCheck,
  });
  const isQuietReattach = decidedLinkState === 'connecting' && !isInputHeldForWakeCheck && sessionUisReattachingQuietly.has(ui);
  const linkState = isQuietReattach ? 'live' : decidedLinkState;
  if (linkState === 'none') {
    delete ui.card.dataset.link;
    paintCloneOverlay(ui, ensureConnectingOverlay);
    notifyTerminalLinkSubscribers();
    return;
  }
  ui.card.dataset.link = linkState;
  paintCloneOverlay(ui, ensureConnectingOverlay);
  notifyTerminalLinkSubscribers();
}

function notifyTerminalLinkSubscribers() {
  for (const notify of terminalLinkSubscribers) notify();
}

const terminalHandshakeOverdueSubscribers = new Set<() => void>();

function onTerminalHandshakeOverdue(notify: () => void) {
  terminalHandshakeOverdueSubscribers.add(notify);
}

const handshakeRaceBySessionUi = new WeakMap<SessionUi, HandshakeRace<WebSocket>>();

function handshakeRaceOf(ui: SessionUi): HandshakeRace<WebSocket> {
  const existingRace = handshakeRaceBySessionUi.get(ui);
  if (existingRace) return existingRace;
  const race = createHandshakeRace<WebSocket>((attempt) => attempt.close());
  handshakeRaceBySessionUi.set(ui, race);
  return race;
}

function detachDataWs(sessionId: string, ui: SessionUi, term: Terminal) {
  handshakeRaceOf(ui).closeAll();
  rememberScrollOffsetForReattach(ui, term);
  clearSnapshotDrain(ui);
  renderScheduler.unregister(sessionId);
  ui.dataWs = null;
  delete ui._dataWsId;
  resetTerminalInputInFlight(ui);
  refreshTerminalLink(ui);
  ui._resetGridClaim?.();
}

interface PendingRetry {
  timer: ReturnType<typeof setTimeout>;
  dueAtMs: number;
}

const pendingRetryBySessionUi = new WeakMap<SessionUi, PendingRetry>();

function cancelPendingRetry(ui: SessionUi) {
  clearTimeout(pendingRetryBySessionUi.get(ui)?.timer);
  pendingRetryBySessionUi.delete(ui);
  paintNextTry(ui);
}

function scheduleRetry(ui: SessionUi, delayMs: number, retry: () => void) {
  cancelPendingRetry(ui);
  const timer = setTimeout(() => {
    cancelPendingRetry(ui);
    retry();
  }, delayMs);
  pendingRetryBySessionUi.set(ui, { timer, dueAtMs: clock.nowMs() + delayMs });
  paintNextTry(ui);
}

function nextTryText(ui: SessionUi) {
  const dueAtMs = pendingRetryBySessionUi.get(ui)?.dueAtMs ?? 0;
  const secondsUntilNextTry = Math.ceil((dueAtMs - clock.nowMs()) / 1000);
  if (secondsUntilNextTry <= 0) return RECONNECTING_TEXT;
  return `${RECONNECTING_TEXT} in ${secondsUntilNextTry} s`;
}

function paintNextTry(ui: SessionUi) {
  const nextTry = ui.termWrap.querySelector(':scope > .terminal-connecting .terminal-connection-lost-next-try');
  if (nextTry) nextTry.textContent = nextTryText(ui);
}

watchCloneOverlays(ensureConnectingOverlay);

onSessionTick(() => {
  for (const ui of sessionUIs.values()) {
    paintCloneOverlay(ui, ensureConnectingOverlay);
    if (pendingRetryBySessionUi.has(ui)) paintNextTry(ui);
  }
});

function takeRetryDelayMs(ui: SessionUi): number {
  ui._dataWsRetryAttempt = (ui._dataWsRetryAttempt || 0) + 1;
  return nextReconnectDelayMs(ui._dataWsRetryAttempt - 1);
}

function detachThenReconnect(sessionId: string, ui: SessionUi, term: Terminal, delayMs: number) {
  detachDataWs(sessionId, ui, term);
  cancelPendingRetry(ui);
  if (delayMs === 0 && pageToken(ui.server)) {
    connectDataWs(sessionId, ui, term);
    return;
  }
  scheduleRetry(ui, delayMs, () => {
    if (!isStillCurrentAndDetached(sessionId, ui)) return;
    void loadPageToken(ui.server).catch(() => {}).then(() => {
      if (!isStillCurrentAndDetached(sessionId, ui)) return;
      if (ui.server !== HOME_SERVER && !pageToken(ui.server)) return detachThenReconnect(sessionId, ui, term, takeRetryDelayMs(ui));
      connectDataWs(sessionId, ui, term);
    });
  });
}

function reconnectIfDeferredAndShown(ui: SessionUi, sessionId: string) {
  if (hasNoTerminal(ui)) return false;
  const isDeferred = sessionUisReconnectingWhenShown.has(ui);
  const isWaitingOnRetry = !ui.dataWs && sessionUIs.get(sessionId) === ui;
  if (!(isDeferred || isWaitingOnRetry) || !ui.term || !isTerminalOutputWanted(sessionId)) return false;
  sessionUisReconnectingWhenShown.delete(ui);
  ui._dataWsRetryAttempt = 0;
  detachThenReconnect(sessionId, ui, ui.term, 0);
  return true;
}

function detachUntilShown(sessionId: string, ui: SessionUi, term: Terminal) {
  endTerminalOutage(ui, sessionId, 'terminal hidden');
  detachDataWs(sessionId, ui, term);
  cancelPendingRetry(ui);
  sessionUisReconnectingWhenShown.add(ui);
}

interface PrewarmedDataSocket {
  socket: WebSocket;
  attachPath: string;
  bufferedMessages: MessageEvent[];
  release: () => void;
}

const PREWARM_UNCLAIMED_LIFETIME_MS = 15_000;

const prewarmedDataSocketBySessionId = new Map<string, PrewarmedDataSocket>();

function prewarmDataSocket(sessionId: string) {
  if (!pageToken() || prewarmedDataSocketBySessionId.has(sessionId) || sessionUIs.get(sessionId)?.dataWs) return;
  const attachPath = dataAttachPath(sessionId, false, false);
  const socket = new WebSocket(serverSocketUrl(withPageToken(attachPath)));
  socket.binaryType = 'arraybuffer';
  const bufferedMessages: MessageEvent[] = [];
  const bufferMessage = (event: MessageEvent) => bufferedMessages.push(event);
  const discard = () => discardPrewarmedDataSocket(sessionId, socket);
  socket.addEventListener('message', bufferMessage);
  socket.addEventListener('close', discard);
  const unclaimedTimer = setTimeout(discard, PREWARM_UNCLAIMED_LIFETIME_MS);
  const release = () => {
    socket.removeEventListener('message', bufferMessage);
    socket.removeEventListener('close', discard);
    clearTimeout(unclaimedTimer);
  };
  prewarmedDataSocketBySessionId.set(sessionId, { socket, attachPath, bufferedMessages, release });
}

function discardPrewarmedDataSocket(sessionId: string, socket: WebSocket) {
  const prewarmed = prewarmedDataSocketBySessionId.get(sessionId);
  if (prewarmed?.socket !== socket) return;
  prewarmedDataSocketBySessionId.delete(sessionId);
  prewarmed.release();
  socket.close();
}

function claimPrewarmedDataSocket(sessionId: string, attachPath: string): PrewarmedDataSocket | null {
  const prewarmed = prewarmedDataSocketBySessionId.get(sessionId);
  if (!prewarmed) return null;
  const isStillUsable = prewarmed.socket.readyState === WebSocket.CONNECTING || prewarmed.socket.readyState === WebSocket.OPEN;
  if (prewarmed.attachPath !== attachPath || !isStillUsable) {
    discardPrewarmedDataSocket(sessionId, prewarmed.socket);
    return null;
  }
  prewarmedDataSocketBySessionId.delete(sessionId);
  prewarmed.release();
  return prewarmed;
}

interface TerminalSocketLife {
  sessionId: string;
  attachDescription: string;
  openedAtMs: number | null;
}

interface TerminalOutage {
  startedAtMs: number;
  closeCodes: number[];
  closeCount: number;
  abandonedHandshakeCount: number;
}

const MAX_LOGGED_OUTAGE_CLOSE_CODES = 20;

const terminalOutageBySessionUi = new WeakMap<SessionUi, TerminalOutage>();

function beginTerminalOutage(ui: SessionUi, life: TerminalSocketLife, event: CloseEvent) {
  const ongoingOutage = terminalOutageBySessionUi.get(ui);
  if (ongoingOutage) {
    noteOutageCloseCode(ui, event.code);
    return;
  }
  terminalOutageBySessionUi.set(ui, { startedAtMs: performance.now(), closeCodes: [event.code], closeCount: 1, abandonedHandshakeCount: 0 });
  const openMs = life.openedAtMs === null ? 'never opened' : `open ${Math.round(performance.now() - life.openedAtMs)} ms`;
  reportEveryLineToServerLog('terminal', `outage began, session ${life.sessionId}, code ${event.code}, reason '${event.reason}', ${event.wasClean ? 'clean' : 'unclean'}, ${openMs}, attach ${life.attachDescription}`);
}

function beginTerminalStall(ui: SessionUi, life: TerminalSocketLife) {
  if (terminalOutageBySessionUi.has(ui)) return;
  terminalOutageBySessionUi.set(ui, { startedAtMs: performance.now(), closeCodes: [], closeCount: 0, abandonedHandshakeCount: 0 });
  reportEveryLineToServerLog('terminal', `outage began, session ${life.sessionId}, handshake overdue after ${HANDSHAKE_DEADLINE_MS} ms, attach ${life.attachDescription}`);
}

function noteOutageCloseCode(ui: SessionUi, closeCode: number) {
  const ongoingOutage = terminalOutageBySessionUi.get(ui);
  if (!ongoingOutage) return;
  ongoingOutage.closeCount += 1;
  if (ongoingOutage.closeCodes.length < MAX_LOGGED_OUTAGE_CLOSE_CODES) ongoingOutage.closeCodes.push(closeCode);
}

function noteAbandonedHandshake(ui: SessionUi) {
  const ongoingOutage = terminalOutageBySessionUi.get(ui);
  if (ongoingOutage) ongoingOutage.abandonedHandshakeCount += 1;
}

function endTerminalOutage(ui: SessionUi, sessionId: string, ending: 'reconnected' | 'terminal hidden') {
  const endedOutage = terminalOutageBySessionUi.get(ui);
  if (!endedOutage) return;
  terminalOutageBySessionUi.delete(ui);
  const outageMs = Math.round(performance.now() - endedOutage.startedAtMs);
  reportEveryLineToServerLog('terminal', `outage ended (${ending}) after ${outageMs} ms, session ${sessionId}, ${endedOutage.closeCount} closes (codes ${endedOutage.closeCodes.join(' ')}), abandoned handshakes ${endedOutage.abandonedHandshakeCount}`);
}

function connectDataWs(sessionId: string, ui: SessionUi, term: Terminal) {
  if (hasNoTerminal(ui)) return;
  sessionUisReconnectingWhenShown.delete(ui);
  const deepHistoryLinesFromBottom = deepHistoryLinesFromBottomBySessionUi.get(ui);
  deepHistoryLinesFromBottomBySessionUi.delete(ui);
  const restoredLinesFromBottom = restoredLinesFromBottomBySessionUi.get(ui);
  restoredLinesFromBottomBySessionUi.delete(ui);
  const isDeepAttach = deepHistoryLinesFromBottom !== undefined;
  const linesFromBottomToRestore = deepHistoryLinesFromBottom ?? restoredLinesFromBottom;
  let isAwaitingSnapshotScroll = false;
  const isAttachedFlowing = isTerminalOutputWanted(sessionId);
  const attachPath = dataAttachPath(sessionId, isDeepAttach, !isAttachedFlowing);
  const prewarmed = ui.server === HOME_SERVER ? claimPrewarmedDataSocket(sessionId, attachPath) : null;
  const ws = prewarmed?.socket ?? new WebSocket(serverSocketUrl(withPageToken(attachPath, ui.server), ui.server));
  outputFlowBySocket.set(ws, isAttachedFlowing ? 'flowing' : 'paused');
  ws.binaryType = 'arraybuffer';
  const handshakeRace = handshakeRaceOf(ui);
  handshakeRace.start(ws);
  ui.dataWs = ws;
  if (isAttachedFlowing) noteWakeMark('terminal-connecting');
  refreshTerminalLink(ui);
  let hasEverOpened = false;
  const socketLife: TerminalSocketLife = { sessionId, attachDescription: describeDataAttach({ history: isDeepAttach ? 'deep' : 'screen', isOutputPaused: !isAttachedFlowing }), openedAtMs: null };
  const frameState: DataFrameState = { hasSeenSize: false, lastSeq: 0 };
  const raceAnotherAttempt = () => {
    if (deepHistoryLinesFromBottom !== undefined) deepHistoryLinesFromBottomBySessionUi.set(ui, deepHistoryLinesFromBottom);
    if (restoredLinesFromBottom !== undefined) restoredLinesFromBottomBySessionUi.set(ui, restoredLinesFromBottom);
    connectDataWs(sessionId, ui, term);
  };
  const raceAgainAfterBackoff = () => {
    scheduleRetry(ui, takeRetryDelayMs(ui), () => { if (ui.dataWs === ws) raceAnotherAttempt(); });
  };
  const handshakeTimer = setTimeout(() => {
    if (ws.readyState !== WebSocket.CONNECTING || ui.dataWs !== ws) return;
    if (isAttachedFlowing) {
      noteWakeMark('terminal-raced');
      beginTerminalStall(ui, socketLife);
      for (const notify of terminalHandshakeOverdueSubscribers) notify();
    }
    noteAbandonedHandshake(ui);
    raceAnotherAttempt();
  }, HANDSHAKE_DEADLINE_MS);

  renderScheduler.register(sessionId, (data, cb) => term.write(data, cb));

  const handleMessage = (event: MessageEvent) => {
    if (ui.dataWs !== ws) return;
    const frame = readDataFrame(event.data, frameState);
    if (frame.kind === 'bytes') {
      noteSessionOutput(ui);
      const currentFlow = outputFlowBySocket.get(ws);
      const isAwaitingResumeCatchup = currentFlow === 'resuming';
      if (isAwaitingResumeCatchup) outputFlowBySocket.set(ws, 'flowing');
      if (currentFlow !== 'paused') noteWakeMark('terminal-bytes');
      const drainKind = classifyTerminalDrain(frame.data, isAwaitingResumeCatchup);
      const isSnapshotToRestore = isAwaitingSnapshotScroll && drainKind === 'reset-snapshot';
      if (drainKind === 'reset-snapshot') isAwaitingSnapshotScroll = false;
      const scrollTarget: SnapshotScrollTarget = drainKind === 'reset-snapshot'
        ? (isSnapshotToRestore && linesFromBottomToRestore !== undefined ? linesFromBottomToRestore : 'bottom')
        : (isScrolledAwayFromLatest(term) ? 'preserve' : 'bottom');
      if (drainKind !== 'none') beginSnapshotDrain(ui, drainKind, scrollTarget);
      renderScheduler.enqueue(sessionId, frame.data);
      if (drainKind === 'none') return;
      renderScheduler.enqueueAction(sessionId, () => {
        if (ui.dataWs !== ws) return;
        finishSnapshotDrain(ui, term);
      });
      return;
    }
    if (frame.kind === 'beat') {
      noteSessionOutput(ui);
      return;
    }
    if (frame.kind === 'input-ack') {
      handleTerminalInputAck(ui, frame.seq);
      return;
    }
    if (frame.kind === 'attach-size') {
      isAwaitingSnapshotScroll = linesFromBottomToRestore !== undefined;
      if (!isDeepAttach) sessionUisWithDeepHistory.delete(ui);
      frameState.hasSeenSize = true;
      frameState.lastSeq = frame.seq;
      term.reset();
      ui.ptySize = { cols: frame.cols, rows: frame.rows };
      ui._syncGrid?.();
      return;
    }
    if (frame.kind !== 'size') return;
    frameState.lastSeq = frame.seq;
    const nextSize = { cols: frame.cols, rows: frame.rows };
    renderScheduler.enqueueAction(sessionId, () => {
      ui.ptySize = nextSize;
      ui._syncGrid?.();
    });
  };
  ws.addEventListener('message', handleMessage);

  ws.addEventListener('close', (event) => {
    clearTimeout(handshakeTimer);
    if (hasNoTerminal(ui) || (event.code === 1008 && event.reason === 'Session has no terminal')) {
      sessionUisWithoutTerminal.add(ui);
      sessionUisReattachingQuietly.delete(ui);
      sessionUisReconnectingWhenShown.delete(ui);
      detachDataWs(sessionId, ui, term);
      cancelPendingRetry(ui);
      return;
    }
    const wasRacing = handshakeRace.isRacing(ws);
    if (wasRacing && handshakeRace.drop(ws) > 0) {
      noteOutageCloseCode(ui, event.code);
      if (ui.dataWs === ws) raceAgainAfterBackoff();
      return;
    }
    if (!wasRacing && ui.dataWs !== ws) return;
    if (isAttachedFlowing) noteWakeMark('terminal-closed');
    sessionUisReattachingQuietly.delete(ui);
    if (!hasEverOpened) clearPageToken(ui.server);
    if (!isTerminalOutputWanted(sessionId)) {
      detachUntilShown(sessionId, ui, term);
      return;
    }
    beginTerminalOutage(ui, socketLife, event);
    detachThenReconnect(sessionId, ui, term, takeRetryDelayMs(ui));
  });

  const handleOpen = () => {
    clearTimeout(handshakeTimer);
    if (handshakeRace.adopt(ws) === null) return;
    nextDataSocketId += 1;
    ui.dataWs = ws;
    ui._dataWsId = nextDataSocketId;
    ui._reconnectDataWs = () => reconnectDataWs(sessionId);
    hasEverOpened = true;
    socketLife.openedAtMs = performance.now();
    endTerminalOutage(ui, sessionId, 'reconnected');
    if (isAttachedFlowing) noteWakeMark('terminal-opened');
    ui._dataWsRetryAttempt = 0;
    sessionUisReattachingQuietly.delete(ui);
    refreshTerminalLink(ui);
    syncTerminalOutputFlow(ui, sessionId);

    ui._syncGrid?.({ isActivationEdge: true });
    ui._retryOwedGridClaim?.();
    sendQueuedInput(ui);
  };
  ws.addEventListener('open', handleOpen);

  if (ws.readyState === WebSocket.OPEN) handleOpen();
  for (const bufferedMessage of prewarmed?.bufferedMessages ?? []) handleMessage(bufferedMessage);
}

function reconnectDataWs(id: unknown) {
  const ui = findSessionUi(id);
  if (typeof id !== 'string' || !ui?.term || hasNoTerminal(ui)) return;
  const abandonedSocket = ui.dataWs;
  ui._dataWsRetryAttempt = 0;
  detachThenReconnect(id, ui, ui.term, 0);
  abandonedSocket?.close();
}

function reconnectShownTerminals() {
  for (const [sessionId, ui] of sessionUIs) {
    if (!ui.term) continue;
    if (isTerminalOutputWanted(sessionId)) {
      reconnectDataWs(sessionId);
      continue;
    }
    closeUntilShown(sessionId, ui, ui.term);
  }
}

function closeUntilShown(sessionId: string, ui: SessionUi, term: Terminal) {
  const abandonedSocket = ui.dataWs;
  if (!abandonedSocket && !pendingRetryBySessionUi.has(ui)) return;
  detachUntilShown(sessionId, ui, term);
  abandonedSocket?.close();
}

function closeEveryTerminalUntilShown() {
  for (const [sessionId, ui] of sessionUIs) {
    if (ui.term) closeUntilShown(sessionId, ui, ui.term);
  }
}

function closeDataWs(ui: SessionUi, sessionId: string) {
  cancelPendingRetry(ui);
  sessionUisReconnectingWhenShown.delete(ui);
  handshakeRaceOf(ui).closeAll();
  const closingSocket = ui.dataWs;
  ui.dataWs = null;
  delete ui._dataWsId;
  cleanupTerminalInput(ui);
  clearSnapshotDrain(ui);
  renderScheduler.unregister(sessionId);
  if (closingSocket && closingSocket.readyState <= WebSocket.OPEN) closingSocket.close();
}

export { closeDataWs, closeEveryTerminalUntilShown, connectDataWs, countShownConnectingTerminals, ensureConnectingOverlay, hasNoTerminal, isSnapshotDraining, isStillCurrentAndDetached, onTerminalHandshakeOverdue, onTerminalLinkChange, prewarmDataSocket, reconnectDataWs, reconnectShownTerminals, refreshTerminalLink, requestDeepHistoryAtTop, sessionUisAwaitingXterm, syncTerminalOutputFlow };
