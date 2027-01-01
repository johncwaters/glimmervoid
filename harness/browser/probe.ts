import { HEARTBEAT_DEADLINE_MS, HEARTBEAT_INTERVAL_MS, SERVER_UNREACHABLE_HINT_DELAY_MS } from '../../public/connection-supervisor-core.ts';

export const CARD_REGISTRY_URL = '/session-card/card-registry.ts';

const OUTAGE_REPAINT_MS = 5_000;
const LIVE_RACE_CEILING_MS = HEARTBEAT_INTERVAL_MS;
export const OUTAGE_DETAIL_TIMEOUT_MS = HEARTBEAT_INTERVAL_MS + HEARTBEAT_DEADLINE_MS + LIVE_RACE_CEILING_MS + SERVER_UNREACHABLE_HINT_DELAY_MS + OUTAGE_REPAINT_MS;

export interface GridReading {
  cols: number;
  rows: number;
  ptySize: { cols: number; rows: number } | null;
  dataGrid: string | null;
  link: string | null;
  isSnapshotLoading: boolean;
  dataWsState: number | null;
  bufferLength: number;
  viewportY: number;
  proposedCols: number | null;
  proposedRows: number | null;
  screenLeft: number;
  screenRight: number;
  viewportWidth: number;
  lines: string[];
}

export interface LayoutReading {
  layout: string | null;
  keyboard: string | null;
  appReady: boolean;
}

export interface ReadGridRequest {
  sessionId: string;
  registryUrl: string;
}

interface ProbedBufferLine {
  translateToString(trimRight: boolean): string;
}

interface ProbedBuffer {
  length: number;
  viewportY: number;
  getLine(index: number): ProbedBufferLine | undefined;
}

interface ProbedTerminal {
  cols: number;
  rows: number;
  buffer: { active: ProbedBuffer };
  element?: HTMLElement;
  write(data: string | Uint8Array, callback?: () => void): void;
  scrollToTop(): void;
  harnessWriteCount?: number;
  harnessIsWriteCounted?: boolean;
}

interface ProbedSessionUi {
  fitAddon?: {
    proposeDimensions(): { cols: number; rows: number } | undefined;
    harnessMeasurement?: () => { cols: number; rows: number } | undefined;
  } | null;
  term?: ProbedTerminal | null;
  ptySize?: { cols: number; rows: number } | null;
  dataWs?: { readyState: number; close(): void; harnessIsWatched?: boolean } | null;
  card?: { dataset: { grid?: string; link?: string; snapshotLoading?: string } } | null;
}

export async function readGrid({ sessionId, registryUrl }: ReadGridRequest): Promise<GridReading | null> {
  const imported: unknown = await import(registryUrl);
  if (typeof imported !== 'object' || imported === null) return null;
  const registryModule = imported as { sessionUIs?: unknown };
  const sessionUIs = registryModule.sessionUIs;
  if (!(sessionUIs instanceof Map)) return null;
  const found: unknown = sessionUIs.get(sessionId);
  if (typeof found !== 'object' || found === null) return null;
  const sessionUi = found as ProbedSessionUi;
  const term = sessionUi.term;
  const card = sessionUi.card;
  if (!term || !card) return null;
  const buffer = term.buffer.active;
  const screenBounds = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect();
  const lines: string[] = [];
  for (let offset = 0; offset < term.rows; offset += 1) {
    lines.push(buffer.getLine(buffer.viewportY + offset)?.translateToString(true) ?? '');
  }
  return {
    cols: term.cols,
    rows: term.rows,
    ptySize: sessionUi.ptySize ?? null,
    dataGrid: card.dataset.grid ?? null,
    link: card.dataset.link ?? null,
    isSnapshotLoading: card.dataset.snapshotLoading === 'true',
    dataWsState: sessionUi.dataWs ? sessionUi.dataWs.readyState : null,
    bufferLength: buffer.length,
    viewportY: buffer.viewportY,
    proposedCols: sessionUi.fitAddon?.proposeDimensions()?.cols ?? null,
    proposedRows: sessionUi.fitAddon?.proposeDimensions()?.rows ?? null,
    screenLeft: screenBounds?.left ?? -1,
    screenRight: screenBounds?.right ?? -1,
    viewportWidth: window.innerWidth,
    lines,
  };
}

export async function dropDataSocket({ sessionId, registryUrl }: ReadGridRequest): Promise<boolean> {
  const imported: unknown = await import(registryUrl);
  if (typeof imported !== 'object' || imported === null) return false;
  const registryModule = imported as { sessionUIs?: unknown };
  const sessionUIs = registryModule.sessionUIs;
  if (!(sessionUIs instanceof Map)) return false;
  const found: unknown = sessionUIs.get(sessionId);
  if (typeof found !== 'object' || found === null) return false;
  const sessionUi = found as ProbedSessionUi;
  const socket = sessionUi.dataWs;
  if (!socket) return false;
  socket.close();
  return true;
}

export interface TopOfScrollbackReading {
  topLine: string;
  linesFromBottom: number;
  bufferLength: number;
}

export interface TerminalWatchReading {
  writeCount: number;
  isSameDataSocket: boolean;
}

export async function watchTerminal({ sessionId, registryUrl }: ReadGridRequest): Promise<boolean> {
  const imported = await import(registryUrl) as { sessionUIs: Map<string, ProbedSessionUi> };
  const sessionUi = imported.sessionUIs.get(sessionId);
  const term = sessionUi?.term;
  const socket = sessionUi?.dataWs;
  if (!term || !socket) return false;
  if (!term.harnessIsWriteCounted) {
    const writeToTerminal = term.write.bind(term);
    term.write = (data, callback) => {
      term.harnessWriteCount = (term.harnessWriteCount ?? 0) + 1;
      writeToTerminal(data, callback);
    };
    term.harnessIsWriteCounted = true;
  }
  term.harnessWriteCount = 0;
  socket.harnessIsWatched = true;
  return true;
}

export async function readTerminalWatch({ sessionId, registryUrl }: ReadGridRequest): Promise<TerminalWatchReading | null> {
  const imported = await import(registryUrl) as { sessionUIs: Map<string, ProbedSessionUi> };
  const sessionUi = imported.sessionUIs.get(sessionId);
  const term = sessionUi?.term;
  if (!term) return null;
  return { writeCount: term.harnessWriteCount ?? 0, isSameDataSocket: sessionUi?.dataWs?.harnessIsWatched === true };
}

export async function scrollTerminalToTop({ sessionId, registryUrl }: ReadGridRequest): Promise<TopOfScrollbackReading | null> {
  const imported = await import(registryUrl) as { sessionUIs: Map<string, ProbedSessionUi> };
  const term = imported.sessionUIs.get(sessionId)?.term;
  if (!term) return null;
  term.scrollToTop();
  const buffer = term.buffer.active;
  return {
    topLine: buffer.getLine(buffer.viewportY)?.translateToString(true) ?? '',
    linesFromBottom: buffer.length - buffer.viewportY,
    bufferLength: buffer.length,
  };
}

export async function setFitMeasurement({ sessionId, registryUrl, available }: ReadGridRequest & { available: boolean }): Promise<boolean> {
  const imported = await import(registryUrl) as { sessionUIs: Map<string, ProbedSessionUi> };
  const fitAddon = imported.sessionUIs.get(sessionId)?.fitAddon;
  if (!fitAddon) return false;
  if (!available) {
    fitAddon.harnessMeasurement ??= fitAddon.proposeDimensions.bind(fitAddon);
    fitAddon.proposeDimensions = () => undefined;
    return true;
  }
  if (!fitAddon.harnessMeasurement) return false;
  fitAddon.proposeDimensions = fitAddon.harnessMeasurement;
  delete fitAddon.harnessMeasurement;
  return true;
}

export function readLayout(): LayoutReading {
  return {
    layout: document.documentElement.dataset.layout ?? null,
    keyboard: document.documentElement.getAttribute('data-keyboard'),
    appReady: document.body.classList.contains('app-ready'),
  };
}

export interface SettingsHistoryReading {
  phoneScreen: string | null;
  settingsScreen: string | null;
  historyLength: number;
  isNestedEntry: boolean;
}

export function readSettingsHistory(): SettingsHistoryReading {
  const shownScreen = [...document.querySelectorAll<HTMLElement>('.phone-screen')].find((screen) => !screen.hidden);
  const historyState: unknown = history.state;
  const isNestedEntry = typeof historyState === 'object' && historyState !== null && 'glimmervoidNested' in historyState && historyState.glimmervoidNested === true;
  return {
    phoneScreen: shownScreen?.dataset.screen ?? null,
    settingsScreen: document.querySelector<HTMLElement>('.settings-view-shell')?.dataset.settingsScreen ?? null,
    historyLength: history.length,
    isNestedEntry,
  };
}

export function holdConfirmedSessionRemovals(): void {
  const sendToServer = WebSocket.prototype.send;
  WebSocket.prototype.send = function sendUnlessConfirmedRemoval(this: WebSocket, frame: Parameters<WebSocket['send']>[0]) {
    const isConfirmedRemoval = typeof frame === 'string' && frame.includes('"type":"remove-session"') && !frame.includes('"checkOnly":true');
    if (isConfirmedRemoval) return;
    sendToServer.call(this, frame);
  };
}

export function boardRowIds(): string[] {
  const found: string[] = [];
  for (const element of document.querySelectorAll('.phone-board-list button.session-row')) {
    const value = element.getAttribute('data-id');
    if (value) found.push(value);
  }
  return found;
}

export function sessionCardIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.session-card[data-id]')].flatMap((card) => (card.dataset.id ? [card.dataset.id] : []));
}

export function pillIds(): string[] {
  const found: string[] = [];
  for (const element of document.querySelectorAll('.focus-rail button.session-row')) {
    const value = element.getAttribute('data-id');
    if (value) found.push(value);
  }
  return found;
}

export interface EngagementReading {
  hasFocus: boolean;
  visibilityState: string;
}

export interface EngagementRequest {
  engaged: boolean;
  quiet: boolean;
}

type EngagementWindow = Window & {
  __glimmervoidHarnessOverridden?: boolean;
  __glimmervoidHarnessFocused?: boolean;
  __glimmervoidHarnessVisible?: boolean;
};

export function setDocumentEngagement({ engaged, quiet }: EngagementRequest): void {
  const host: EngagementWindow = window;
  if (!host.__glimmervoidHarnessOverridden) {
    host.__glimmervoidHarnessOverridden = true;
    host.__glimmervoidHarnessFocused = true;
    host.__glimmervoidHarnessVisible = true;
    Object.defineProperty(document, 'hasFocus', {
      configurable: true,
      value: () => host.__glimmervoidHarnessFocused !== false && host.__glimmervoidHarnessVisible !== false,
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (host.__glimmervoidHarnessVisible === false ? 'hidden' : 'visible'),
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => host.__glimmervoidHarnessVisible === false,
    });
  }
  host.__glimmervoidHarnessFocused = engaged;
  if (quiet) return;
  host.__glimmervoidHarnessVisible = engaged;
  if (engaged) {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    return;
  }
  window.dispatchEvent(new Event('blur'));
  document.dispatchEvent(new Event('visibilitychange'));
}

export function dispatchWindowBlur(): void {
  window.dispatchEvent(new Event('blur'));
}

export function readDocumentEngagement(): EngagementReading {
  return { hasFocus: document.hasFocus(), visibilityState: document.visibilityState };
}

export function readTerminalFocus(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  return active.closest('.terminal-wrap') !== null;
}
