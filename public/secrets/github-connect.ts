import type { GithubConnection, GithubConnectionAction } from '#shared/contracts/watcher-link.ts';
import { createActionStatus, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { writeClipboardText } from '../dom-helpers.ts';
import { openExternalUrl } from '../external-link.ts';
import { onHostReadyChanged } from '../host-ready/host-ready-changes.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { clock } from '#shared/clock.ts';
import { githubConnectViewOf } from './github-connect-core.ts';
import type { GithubConnectControl, GithubConnectView } from './github-connect-core.ts';

const CONNECTION_REQUEST_TIMEOUT_MS = 20_000;
const HIDDEN_UNANSWERED_RECHECK_MAX_MS = 60_000;
const FAILED_READ_RETRY_MS = 2_000;
const FAILED_ACTION_TEXT = {
  connect: 'GitHub did not start a sign-in. The server log names why.',
  disconnect: 'Disconnect did not reach this host. The server log names why.',
} as const;
const COPY_DONE_TEXT = 'Copied. Paste it on the GitHub page.';
const COPY_FAILED_TEXT = 'Copy did not work. Type the code on the GitHub page.';
const SIGNED_OUT_STATES: ReadonlySet<GithubConnection['state']> = new Set(['disconnected', 'reconnect-needed']);

type ReadConnection = GithubConnection | null | 'reading';
type GithubConnectOpening = 'read' | 'connect-when-signed-out';
type GithubConnectOptions = { isHiddenWithoutConnect?: boolean; opening?: GithubConnectOpening; onConnectionChange?: (connection: GithubConnection | null) => void };
type ConnectState = { connection: ReadConnection; isRequesting: boolean; hasStatusText: boolean; isCodeAsked: boolean };

type GithubConnectSection = {
  view: () => GithubConnectView;
  isRequesting: () => boolean;
  isHidden: () => boolean;
  isCodeComing: () => boolean;
  isControlRowHidden: () => boolean;
  isUnanswered: () => boolean;
  statusElement: HTMLElement;
  copyStatusElement: HTMLElement;
  press: (control: GithubConnectControl) => void;
  copyCodeAndOpenGithub: () => void;
  start: () => void;
  dispose: () => void;
};

function isConnectOffered(connection: ReadConnection): boolean {
  if (connection === null || connection === 'reading') return false;
  return connection.state !== 'unavailable' || connection.reason !== 'no-app';
}

function userCodeOf(connection: ReadConnection): string | null {
  if (connection === null || connection === 'reading' || connection.state !== 'awaiting-code') return null;
  return connection.userCode;
}

function createGithubConnectSection({ isHiddenWithoutConnect = false, opening = 'read', onConnectionChange = () => {}, isShown }: GithubConnectOptions & { isShown: () => boolean }): GithubConnectSection {
  const connect = createSyncedSignal<ConnectState>({ connection: 'reading', isRequesting: false, hasStatusText: false, isCodeAsked: false });
  const requestStatus = createActionStatus('settings-vault-test-status');
  const copyStatus = createActionStatus('settings-vault-test-status');
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  let hiddenUnansweredRecheckMs = 0;
  let isDisposed = false;
  let stopHostReadyListening = (): void => {};

  function isHiddenFor(connection: ReadConnection): boolean {
    return isHiddenWithoutConnect && !isConnectOffered(connection);
  }

  function isCodeComingFor(connection: ReadConnection, isCodeAsked: boolean): boolean {
    if (isCodeAsked) return true;
    if (opening !== 'connect-when-signed-out' || connection === null) return false;
    return connection === 'reading' || SIGNED_OUT_STATES.has(connection.state);
  }

  function showStatus(tone: 'busy' | 'error', text: string): void {
    requestStatus.show(tone, text);
    connect.update((state) => ({ ...state, hasStatusText: true }));
  }

  function clearStatus(): void {
    requestStatus.clear();
    connect.update((state) => ({ ...state, hasStatusText: false }));
  }

  function openInstallPage(): void {
    const { connection } = connect.peek();
    if (connection !== null && connection !== 'reading' && (connection.state === 'needs-install' || connection.state === 'connected')) openExternalUrl(connection.installUrl);
  }

  function copyCodeAndOpenGithub(): void {
    const { deviceCode } = githubConnectViewOf(connect.peek().connection, clock.nowMs());
    if (deviceCode === null) return;
    const clipboardWrite = writeClipboardText(deviceCode.userCode) ?? Promise.reject(new Error('This browser has no clipboard access.'));
    openExternalUrl(deviceCode.verificationUri);
    clipboardWrite.then(() => copyStatus.show('ok', COPY_DONE_TEXT), () => copyStatus.show('error', COPY_FAILED_TEXT));
  }

  function scheduleRecheck(recheckAfterMs: number | null): void {
    if (recheckTimer !== null) clearTimeout(recheckTimer);
    recheckTimer = null;
    if (recheckAfterMs === null || isDisposed) return;
    recheckTimer = setTimeout(() => { recheckUnlessDetached(recheckAfterMs); }, recheckAfterMs);
  }

  function recheckUnlessDetached(recheckAfterMs: number): void {
    if (isShown()) return void request('read');
    scheduleRecheck(Math.min(HIDDEN_UNANSWERED_RECHECK_MAX_MS, recheckAfterMs * 2));
  }

  function recheckOnceShown(): void {
    if (document.visibilityState !== 'visible' || recheckTimer === null || !isShown()) return;
    void request('read');
  }

  function recheckDelayOf(viewRecheckAfterMs: number | null): number | null {
    const { connection } = connect.peek();
    if (viewRecheckAfterMs === null) return null;
    if (!isHiddenFor(connection)) {
      hiddenUnansweredRecheckMs = 0;
      return viewRecheckAfterMs;
    }
    if (connection !== null) return null;
    hiddenUnansweredRecheckMs = Math.min(HIDDEN_UNANSWERED_RECHECK_MAX_MS, Math.max(viewRecheckAfterMs, hiddenUnansweredRecheckMs * 2));
    return hiddenUnansweredRecheckMs;
  }

  function settle(): void {
    scheduleRecheck(recheckDelayOf(githubConnectViewOf(connect.peek().connection, clock.nowMs()).recheckAfterMs));
  }

  function takeConnection(connection: GithubConnection | null): void {
    if (userCodeOf(connection) !== userCodeOf(connect.peek().connection)) copyStatus.clear();
    const isCodeStillComing = connection === null || connection.state === 'awaiting-code';
    connect.update((state) => ({ ...state, connection, isCodeAsked: state.isCodeAsked && isCodeStillComing }));
  }

  async function request(action: GithubConnectionAction): Promise<void> {
    if (action !== 'read') {
      connect.update((state) => ({ ...state, isRequesting: true, isCodeAsked: state.isCodeAsked || action === 'connect' }));
      showStatus('busy', action === 'connect' ? 'Asking GitHub for a code.' : 'Disconnecting.');
    }
    try {
      const reply = await sendControlRequest('github-connection', { action }, { timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS });
      if (reply.type !== 'github-connection-result') throw new Error('The server sent an unexpected reply.');
      if (action !== 'read' && reply.connection === null) throw new Error(FAILED_ACTION_TEXT[action]);
      takeConnection(reply.connection);
      clearStatus();
      onConnectionChange(reply.connection);
    } catch (reason) {
      connect.update((state) => ({ ...state, isCodeAsked: false }));
      if (connect.peek().connection === 'reading') takeConnection(null);
      if (action === 'read') return scheduleRecheck(FAILED_READ_RETRY_MS);
      showStatus('error', requestFailureText(reason, CONNECTION_REQUEST_TIMEOUT_MS));
    }
    connect.update((state) => ({ ...state, isRequesting: false }));
    settle();
  }

  async function open(): Promise<void> {
    await request('read');
    const { connection } = connect.peek();
    if (opening !== 'connect-when-signed-out' || connection === null || connection === 'reading' || !SIGNED_OUT_STATES.has(connection.state)) return;
    await request('connect');
  }

  const pressByControl: Record<GithubConnectControl, () => void> = {
    connect: () => { void request('connect'); },
    install: openInstallPage,
    'add-accounts': openInstallPage,
    disconnect: () => { void request('disconnect'); },
  };

  const view = (): GithubConnectView => githubConnectViewOf(connect.read().connection, clock.nowMs());

  return {
    view,
    isRequesting: () => connect.read().isRequesting,
    isHidden: () => isHiddenFor(connect.read().connection),
    isCodeComing: () => isCodeComingFor(connect.read().connection, connect.read().isCodeAsked),
    isControlRowHidden: () => opening === 'read' && view().controls.length === 0 && !connect.read().hasStatusText,
    isUnanswered: () => connect.read().connection === 'reading' || connect.read().connection === null,
    statusElement: requestStatus.element,
    copyStatusElement: copyStatus.element,
    press: (control) => { pressByControl[control](); },
    copyCodeAndOpenGithub,
    start: () => {
      void open();
      stopHostReadyListening = onHostReadyChanged(() => { if (isShown() && !connect.peek().isRequesting) void request('read'); });
      document.addEventListener('visibilitychange', recheckOnceShown);
    },
    dispose: () => {
      isDisposed = true;
      scheduleRecheck(null);
      stopHostReadyListening();
      document.removeEventListener('visibilitychange', recheckOnceShown);
    },
  };
}

export { buildGithubConnectSection } from './GithubConnect.tsx';
export { createGithubConnectSection, isConnectOffered };
export type { GithubConnectOptions, GithubConnectSection };
