import type { FitAddon } from '@xterm/addon-fit';
import type { WebglAddon } from '@xterm/addon-webgl';
import type { Terminal } from '@xterm/xterm';
import type { AttentionOwner, ParentLink, UnseenOutcome, UsageLimit } from '#shared/contracts/session.ts';
import type { TerminalGrid } from './grid-core.ts';
import type { TerminalInputQueueState } from './terminal-input-core.ts';
import type { DebugOverlayHandle } from './DebugOverlay.tsx';
import type { SessionMenuHandle } from './SessionMenu.tsx';
import type { SessionNameField } from './SessionName.tsx';
import type { TaskTitleField } from './TaskTitle.tsx';
import { createAttentionTally } from '../attention-core.ts';
import { HOME_SERVER } from '../server-url.ts';
import type { ServerKey } from '../server-url.ts';

type SessionCardElement = HTMLDivElement & { _cardHostClass?: string };


export interface SessionUi {
  readonly server: ServerKey;
  term: Terminal | null;
  fitAddon: FitAddon | null;
  webglAddon: WebglAddon | null;
  needsWebGLReload: boolean;
  webglAttachedWithoutLayout: boolean;
  dataWs: WebSocket | null;
  card: SessionCardElement;
  nameEl: HTMLElement;
  nameField: SessionNameField;
  titleField: TaskTitleField;
  taskTitle: string | null;
  taskTitleIsCustom: boolean;
  lentFields?: { name: SessionNameField; title: TaskTitleField };
  path: string;
  parent: ParentLink | null;
  attentionOwner: AttentionOwner;
  stateSince: number;
  workElapsedMs: number;
  workSince: number | null;
  menu: SessionMenuHandle;
  termWrap: HTMLDivElement;
  tags: HTMLDivElement;
  debugOverlay: DebugOverlayHandle | null;
  abortController: AbortController;
  currentState: string;
  agent?: string | null;
  hasTerminal?: boolean;
  isBorrowed: boolean;
  pendingPromptKind: string | null;
  usageLimit?: UsageLimit | null;
  activeAgents?: number;
  awaitingBackgroundTasks?: boolean;
  unseenOutcome?: UnseenOutcome | null;
  resizeObserver?: ResizeObserver;
  ptySize?: TerminalGrid | null;

  _activity?: 'active' | 'quiet' | undefined;
  _activityGate?: number;
  _lastOutputAt?: number;

  _dataWsRetryAttempt?: number;
  _dataWsId?: number;
  _inputQueue?: TerminalInputQueueState;
  _reconnectDataWs?: () => void;
  _syncGrid?: (options?: { isActivationEdge?: boolean }) => void;
  _resetGridClaim?: () => void;
  _retryOwedGridClaim?: () => void;
  _syncGridOnEngagementEdge?: () => void;
  _setActiveViewer?: (isActive: boolean) => void;
  _isActiveViewer?: () => boolean;
  _resetSoftKeyboardBuffer?: () => void;
  _ensureTerminalReady?: () => void;
  _setBorrowed?: (isBorrowed: boolean) => void;
}

export const sessionUIs = new Map<string, SessionUi>();
export const attentionTally = createAttentionTally();

export function sessionCardsOf(server: ServerKey): [string, SessionUi][] {
  return [...sessionUIs].filter(([, ui]) => ui.server === server);
}

export function homeSessionCards(): [string, SessionUi][] {
  return sessionCardsOf(HOME_SERVER);
}

const sessionCardsChangedListeners = new Set<() => void>();

export function onSessionCardsChanged(listener: () => void): () => void {
  sessionCardsChangedListeners.add(listener);
  return () => { sessionCardsChangedListeners.delete(listener); };
}

export function noteSessionCardsChanged(): void {
  for (const listener of [...sessionCardsChangedListeners]) listener();
}

export function sessionName(ui: SessionUi) {
  return ui.card?.dataset.session || ui.nameEl?.textContent || '';
}

export function sessionIdOf(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

export function findSessionUi(value: unknown): SessionUi | undefined {
  return typeof value === 'string' ? sessionUIs.get(value) : undefined;
}

export const container = document.getElementById('sessions-container');
