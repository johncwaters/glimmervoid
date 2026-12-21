import type { CommitSigningAction } from '#shared/contracts/commit-signing.ts';
import type { HostReady, HostReadyFix } from '#shared/contracts/host-ready.ts';
import { sendControlRequest } from '../control-ws.ts';

const HOST_READY_READ_TIMEOUT_MS = 20_000;
const HOST_READY_SIGNING_TIMEOUT_MS = 45_000;
const SIGNING_ACTION_BY_FIX: Readonly<Record<Exclude<HostReadyFix, 'connect-github'>, CommitSigningAction>> = Object.freeze({
  'set-up-signing': 'setup',
  'register-signing': 'register',
});

const hostReadyChangeListeners = new Set<() => void>();

function onHostReadyChanged(listener: () => void): () => void {
  hostReadyChangeListeners.add(listener);
  return () => { hostReadyChangeListeners.delete(listener); };
}

function announceHostReadyChanged(): void {
  for (const listener of [...hostReadyChangeListeners]) listener();
}

function refreshWhileShown(element: HTMLElement, refresh: () => void): void {
  const stopListening = onHostReadyChanged(() => {
    if (element.isConnected) return refresh();
    stopListening();
  });
}

async function requestHostReady(): Promise<HostReady | null> {
  const reply = await sendControlRequest('host-ready', {}, { timeoutMs: HOST_READY_READ_TIMEOUT_MS });
  if (reply.type !== 'host-ready-result') throw new Error('The server sent an unexpected reply.');
  return reply.hostReady;
}

async function requestCommitSigningFix(fix: Exclude<HostReadyFix, 'connect-github'>): Promise<void> {
  const reply = await sendControlRequest('commit-signing', { action: SIGNING_ACTION_BY_FIX[fix] }, { timeoutMs: HOST_READY_SIGNING_TIMEOUT_MS });
  if (reply.type !== 'commit-signing-result') throw new Error('The server sent an unexpected reply.');
}

export {
  HOST_READY_READ_TIMEOUT_MS,
  HOST_READY_SIGNING_TIMEOUT_MS,
  announceHostReadyChanged,
  onHostReadyChanged,
  refreshWhileShown,
  requestCommitSigningFix,
  requestHostReady,
};
