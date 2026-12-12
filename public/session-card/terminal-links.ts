import type { IBuffer, IBufferCellPosition, IBufferRange, ILink, ILinkHandler, ILinkProvider, Terminal } from '@xterm/xterm';
import { findUrls } from '#shared/link-detect-core.ts';
import type { TerminalLinkPopup } from './terminal-link-popup.ts';

const MAX_WRAPPED_ROWS = 50;
const LINK_UNDER_POINTER_CLASS = 'xterm-cursor-pointer';

function readSingleRowText(term: Terminal, range: IBufferRange) {
  if (range.start.y !== range.end.y) return null;
  const line = term.buffer.active.getLine(range.start.y - 1);
  return line?.translateToString(true, range.start.x - 1, range.end.x) ?? null;
}

function isLinkClick(term: Terminal, event: MouseEvent, range: IBufferRange) {
  if (event.button === 2) return false;
  const selection = term.getSelectionPosition();
  if (!selection) return true;
  const firstLinkRow = range.start.y - 1;
  const lastLinkRow = range.end.y - 1;
  return selection.end.y < firstLinkRow || selection.start.y > lastLinkRow;
}

export function osc8LinkHandler(term: Terminal, linkPopup: TerminalLinkPopup): ILinkHandler {
  return {
    activate(event: MouseEvent, uri: string, range: IBufferRange) {
      if (!isLinkClick(term, event, range)) return;
      linkPopup.pressLink({ url: uri, linkText: readSingleRowText(term, range), anchor: range });
    },
    hover(_event: MouseEvent, uri: string, range: IBufferRange) {
      linkPopup.enterLink({ url: uri, linkText: readSingleRowText(term, range), anchor: range });
    },
    leave() {
      linkPopup.leaveLink();
    },
    allowNonHttpProtocols: false,
  };
}

function collectLogicalLine(buffer: IBuffer, bufferLineNumber: number) {
  let startIdx = bufferLineNumber - 1;
  while (startIdx > 0 && buffer.getLine(startIdx)?.isWrapped && bufferLineNumber - 1 - startIdx < MAX_WRAPPED_ROWS) {
    startIdx--;
  }
  let endIdx = bufferLineNumber - 1;
  while (buffer.getLine(endIdx + 1)?.isWrapped && endIdx - (bufferLineNumber - 1) < MAX_WRAPPED_ROWS) {
    endIdx++;
  }

  let text = '';
  const cellAt: IBufferCellPosition[] = [];
  for (let y = startIdx; y <= endIdx; y++) {
    const line = buffer.getLine(y);
    if (!line) break;
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell) break;
      if (cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      for (let k = 0; k < chars.length; k++) {
        text += chars[k];
        cellAt.push({ x: x + 1, y: y + 1 });
      }
    }
  }
  return { text, cellAt };
}

export function registerUrlLinkProvider(term: Terminal, linkPopup: TerminalLinkPopup) {
  const provider: ILinkProvider = {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void) {
      const buffer = term.buffer?.active;
      if (!buffer) return callback(undefined);
      const { text, cellAt } = collectLogicalLine(buffer, bufferLineNumber);
      const links: ILink[] = [];
      for (const { start, end, url } of findUrls(text)) {
        const from = cellAt[start];
        const to = cellAt[end - 1];
        if (!from || !to) continue;
        const range = { start: from, end: to };
        links.push({
          range,
          text: url,
          activate(event: MouseEvent, matched: string) {
            if (!isLinkClick(term, event, range)) return;
            linkPopup.pressLink({ url: matched, linkText: null, anchor: range });
          },
          hover() {
            linkPopup.enterLink({ url, linkText: null, anchor: range });
          },
          leave() {
            linkPopup.leaveLink();
          },
        });
      }
      callback(links.length ? links : undefined);
    },
  };
  const providerRegistration = term.registerLinkProvider(provider);
  const repaintRecheck = recheckLinksUnderPointerOnRepaint(term);
  return {
    dispose() {
      repaintRecheck.dispose();
      providerRegistration.dispose();
    },
  };
}

interface ScreenPoint { clientX: number; clientY: number }

function sendToLinkifier(screen: HTMLElement, type: 'mousemove' | 'mousedown' | 'mouseup', { clientX, clientY }: ScreenPoint) {
  screen.dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: false }));
}

function detectLinkAt(screen: HTMLElement, point: ScreenPoint, adjacentRowOffset: number) {
  sendToLinkifier(screen, 'mousemove', { clientX: point.clientX, clientY: point.clientY + adjacentRowOffset });
  sendToLinkifier(screen, 'mousemove', point);
}

export function openTappedLink(term: Terminal, tapTarget: EventTarget | null, point: ScreenPoint): boolean {
  const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
  if (!screen || !(tapTarget instanceof Node) || !screen.contains(tapTarget)) return false;
  const screenBounds = screen.getBoundingClientRect();
  const rowHeight = screenBounds.height / term.rows;
  const isFirstRow = point.clientY - screenBounds.top < rowHeight;
  detectLinkAt(screen, point, isFirstRow ? rowHeight : -rowHeight);
  if (!screen.classList.contains(LINK_UNDER_POINTER_CLASS)) return false;
  sendToLinkifier(screen, 'mousedown', point);
  sendToLinkifier(screen, 'mouseup', point);
  return true;
}

function recheckLinksUnderPointerOnRepaint(term: Terminal) {
  const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
  if (!screen) return { dispose() {} };
  let lastPointer: ScreenPoint | null = null;
  const rememberPointer = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    lastPointer = { clientX: event.clientX, clientY: event.clientY };
  };
  const forgetPointer = () => { lastPointer = null; };
  screen.addEventListener('mousemove', rememberPointer);
  screen.addEventListener('mouseleave', forgetPointer);
  const renderSubscription = term.onRender(({ start, end }) => {
    if (!lastPointer) return;
    if (screen.classList.contains(LINK_UNDER_POINTER_CLASS)) return;
    const screenBounds = screen.getBoundingClientRect();
    const rowHeight = screenBounds.height / term.rows;
    if (!(rowHeight > 0)) return;
    const pointerRow = Math.floor((lastPointer.clientY - screenBounds.top) / rowHeight);
    if (pointerRow < start || pointerRow > end) return;
    detectLinkAt(screen, lastPointer, pointerRow === 0 ? rowHeight : -rowHeight);
  });
  return {
    dispose() {
      renderSubscription.dispose();
      screen.removeEventListener('mousemove', rememberPointer);
      screen.removeEventListener('mouseleave', forgetPointer);
    },
  };
}
