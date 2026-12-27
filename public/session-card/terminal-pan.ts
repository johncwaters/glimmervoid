import type { Terminal } from '@xterm/xterm';
import { isSoftKeyboardOpen } from '../visible-viewport.ts';
import { targetScrollTopForRow } from './grid-core.ts';

const TERMINAL_PAN_CSS_VAR = '--terminal-pan-y';
const PAN_FOLLOW_TOLERANCE_PX = 2;
const NON_TYPING_TERMINAL_REPLY_PATTERN = /^\x1b(?:\[(?:<\d+;\d+;\d+[Mm]|M|[?>]?\d+(?:;\d+)*[cR]|[IO])|\])/;

const panYByWrap = new WeakMap<HTMLElement, number>();
const manuallyPannedWraps = new WeakSet<HTMLElement>();
let wheelDispatchDepth = 0;

interface TerminalWithCoreService extends Terminal {
  _core?: { coreService?: { isCursorHidden?: boolean } };
}

function isTransformPanActive(termWrap: HTMLElement): boolean {
  if (!isSoftKeyboardOpen()) return false;
  return termWrap.closest('.session-card')?.getAttribute('data-grid') !== 'following';
}

function terminalContentHeightOf(termWrap: HTMLElement, term: Terminal): number {
  const xtermHeight = term.element?.offsetHeight ?? 0;
  return xtermHeight > 0 ? xtermHeight : termWrap.scrollHeight;
}

function setTransformPanY(termWrap: HTMLElement, nextPanPx: number): void {
  if (nextPanPx <= 0) {
    panYByWrap.delete(termWrap);
    termWrap.style.removeProperty(TERMINAL_PAN_CSS_VAR);
    return;
  }
  panYByWrap.set(termWrap, nextPanPx);
  termWrap.style.setProperty(TERMINAL_PAN_CSS_VAR, `${nextPanPx}px`);
}

function lowestNonBlankViewportRow(term: Terminal): number {
  const buffer = term.buffer.active;
  for (let row = term.rows - 1; row >= 0; row -= 1) {
    const line = buffer.getLine(buffer.baseY + row);
    if (line && line.translateToString(true).trim() !== '') return row;
  }
  return 0;
}

function activeCursorRowOf(term: Terminal): number {
  const isCursorHidden = (term as TerminalWithCoreService)._core?.coreService?.isCursorHidden === true;
  if (isCursorHidden) return lowestNonBlankViewportRow(term);
  return term.buffer.active.cursorY;
}

export function panTerminalToCursor(termWrap: HTMLElement | undefined, term: Terminal | null | undefined): void {
  if (!termWrap || !term) return;
  manuallyPannedWraps.delete(termWrap);
  if (!isTransformPanActive(termWrap)) {
    setTransformPanY(termWrap, 0);
    termWrap.scrollTop = targetScrollTopForRow({
      row: activeCursorRowOf(term),
      totalRows: term.rows,
      scrollHeight: termWrap.scrollHeight,
      clientHeight: termWrap.clientHeight,
      currentScrollTop: termWrap.scrollTop,
    });
    return;
  }
  const nextPanPx = targetScrollTopForRow({
    row: activeCursorRowOf(term),
    totalRows: term.rows,
    scrollHeight: terminalContentHeightOf(termWrap, term),
    clientHeight: termWrap.clientHeight,
    currentScrollTop: panYByWrap.get(termWrap) ?? 0,
  });
  setTransformPanY(termWrap, nextPanPx);
}

export function panTerminalToCursorIfFollowing(termWrap: HTMLElement | undefined, term: Terminal | null | undefined): void {
  if (!termWrap || !term) return;
  const buffer = term.buffer.active;
  if (buffer.viewportY !== buffer.baseY) return;
  if (manuallyPannedWraps.has(termWrap)) {
    if (isTransformPanActive(termWrap)) {
      const maxPanPx = Math.max(0, terminalContentHeightOf(termWrap, term) - termWrap.clientHeight);
      setTransformPanY(termWrap, Math.min(panYByWrap.get(termWrap) ?? 0, maxPanPx));
    }
    return;
  }
  panTerminalToCursor(termWrap, term);
}

export function panTerminalOnSnapshotDrain(termWrap: HTMLElement | undefined, term: Terminal): void {
  term.scrollToBottom();
  if (isSoftKeyboardOpen()) panTerminalToCursorIfFollowing(termWrap, term);
}

export function panTerminalByTouchDelta(termWrap: HTMLElement, term: Terminal, deltaYPx: number): boolean {
  if (!isTransformPanActive(termWrap)) return false;
  const buffer = term.buffer.active;
  if (deltaYPx < 0 && buffer.viewportY < buffer.baseY) return false;
  const contentHeight = terminalContentHeightOf(termWrap, term);
  const maxPanPx = Math.max(0, contentHeight - termWrap.clientHeight);
  if (maxPanPx <= 0) return false;
  const currentPanPx = Math.min(panYByWrap.get(termWrap) ?? 0, maxPanPx);
  const nextPanPx = Math.max(0, Math.min(maxPanPx, currentPanPx - deltaYPx));
  if (nextPanPx === currentPanPx) return false;
  setTransformPanY(termWrap, nextPanPx);
  const cursorTargetPx = targetScrollTopForRow({
    row: activeCursorRowOf(term),
    totalRows: term.rows,
    scrollHeight: contentHeight,
    clientHeight: termWrap.clientHeight,
    currentScrollTop: nextPanPx,
  });
  if (Math.abs(nextPanPx - cursorTargetPx) <= PAN_FOLLOW_TOLERANCE_PX) {
    manuallyPannedWraps.delete(termWrap);
    return true;
  }
  manuallyPannedWraps.add(termWrap);
  return true;
}

export function resetTerminalPan(termWrap: HTMLElement | undefined): void {
  if (!termWrap) return;
  manuallyPannedWraps.delete(termWrap);
  setTransformPanY(termWrap, 0);
  if (termWrap.scrollHeight <= termWrap.clientHeight) termWrap.scrollTop = 0;
}

export function runWithWheelPanSuppressed(action: () => void): void {
  wheelDispatchDepth += 1;
  try {
    action();
  } finally {
    wheelDispatchDepth -= 1;
  }
}

export function shouldPanOnTerminalInput(inputBytes: string): boolean {
  if (wheelDispatchDepth > 0) return false;
  return !NON_TYPING_TERMINAL_REPLY_PATTERN.test(inputBytes);
}
