import type { CommitSigningAction, CommitSigningStatus } from '#shared/contracts/commit-signing.ts';
import { createActionStatus, requestFailureText } from '../action-status.ts';
import { sendControlRequest } from '../control-ws.ts';
import { onHostReadyChanged } from '../host-ready/host-ready-changes.ts';
import { writeClipboardText } from '../dom-helpers.ts';
import { openExternalUrl } from '../external-link.ts';
import { openConfirmDialog } from '../session-card/modal.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import { commitSigningViewOf, GITHUB_SIGNING_KEY_PAGE } from './commit-signing-core.ts';
import type { CommitSigningControl, CommitSigningView } from './commit-signing-core.ts';

const SIGNING_REQUEST_TIMEOUT_MS = 45_000;
const BUSY_TEXT = { read: '', setup: 'Setting up commit signing.', register: 'Registering the key on GitHub.', remove: 'Removing the key.' } as const;
const CLIPBOARD_BLOCKED_TEXT = 'This browser blocked the clipboard. Select the key text and copy it.';

type SigningState = { status: CommitSigningStatus | null | 'reading'; isRequesting: boolean };

type CommitSigningSection = {
  view: () => CommitSigningView;
  isRequesting: () => boolean;
  statusElement: HTMLElement;
  press: (control: CommitSigningControl) => void;
  start: () => void;
  dispose: () => void;
};

function openRemoveSigningKeyDialog(onConfirm: () => void): void {
  openConfirmDialog({
    title: 'Remove the signing key?',
    message: 'This deletes the key on this host and on GitHub. Commits already signed with it stop showing as Verified.',
    confirmLabel: 'Remove',
    danger: true,
    onConfirm,
  });
}

function createCommitSigningSection({ isShown }: { isShown: () => boolean }): CommitSigningSection {
  const signing = createSyncedSignal<SigningState>({ status: 'reading', isRequesting: false });
  const requestStatus = createActionStatus('settings-vault-test-status');
  let stopHostReadyListening = (): void => {};

  function showProblem(): void {
    const { problem } = commitSigningViewOf(signing.peek().status);
    if (problem !== null) requestStatus.show('error', problem);
  }

  async function copyPublicKey(): Promise<void> {
    const { status } = signing.peek();
    const publicKey = status !== null && status !== 'reading' ? status.publicKey : null;
    const copying = publicKey === null ? null : writeClipboardText(publicKey);
    if (copying === null) return requestStatus.show('error', CLIPBOARD_BLOCKED_TEXT);
    await copying.then(() => requestStatus.show('ok', 'Public key copied.'), () => requestStatus.show('error', CLIPBOARD_BLOCKED_TEXT));
  }

  async function request(action: CommitSigningAction): Promise<void> {
    if (action !== 'read') {
      signing.update((state) => ({ ...state, isRequesting: true }));
      requestStatus.show('busy', BUSY_TEXT[action]);
    }
    try {
      const reply = await sendControlRequest('commit-signing', { action }, { timeoutMs: SIGNING_REQUEST_TIMEOUT_MS });
      if (reply.type !== 'commit-signing-result') throw new Error('The server sent an unexpected reply.');
      signing.update((state) => ({ ...state, status: reply.status }));
      requestStatus.clear();
    } catch (reason) {
      signing.update((state) => ({ ...state, status: state.status === 'reading' ? null : state.status }));
      requestStatus.show('error', requestFailureText(reason, SIGNING_REQUEST_TIMEOUT_MS));
    }
    signing.update((state) => ({ ...state, isRequesting: false }));
    showProblem();
  }

  const pressByControl: Record<CommitSigningControl, () => void> = {
    setup: () => { void request('setup'); },
    register: () => { void request('register'); },
    'open-github': () => { openExternalUrl(GITHUB_SIGNING_KEY_PAGE); },
    copy: () => { void copyPublicKey(); },
    remove: () => { openRemoveSigningKeyDialog(() => { void request('remove'); }); },
  };

  return {
    view: () => commitSigningViewOf(signing.read().status),
    isRequesting: () => signing.read().isRequesting,
    statusElement: requestStatus.element,
    press: (control) => { pressByControl[control](); },
    start: () => {
      void request('read');
      stopHostReadyListening = onHostReadyChanged(() => { if (isShown() && !signing.peek().isRequesting) void request('read'); });
    },
    dispose: () => {
      stopHostReadyListening();
    },
  };
}

export { createCommitSigningSection };
export type { CommitSigningSection };
