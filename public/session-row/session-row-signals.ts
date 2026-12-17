import type { ActivatableSignal } from '../Signal.tsx';

type SessionRowSignalSource = (sessionId: string) => ActivatableSignal[];
type SessionRowSignalSlot = 'status' | 'links';
const sessionRowSignalSources: { source: SessionRowSignalSource; slot: SessionRowSignalSlot }[] = [];
const signalChangeListeners: (() => void)[] = [];
let isSignalNoticePending = false;

export function addSessionRowSignalSource(source: SessionRowSignalSource, slot: SessionRowSignalSlot = 'status'): void {
  sessionRowSignalSources.push({ source, slot });
}

export function signalsFromSlot(sessionId: string, slot: SessionRowSignalSlot): ActivatableSignal[] {
  return sessionRowSignalSources.filter((registered) => registered.slot === slot).flatMap((registered) => registered.source(sessionId));
}

export function notifySessionRowSignals(): void {
  if (isSignalNoticePending) return;
  isSignalNoticePending = true;
  queueMicrotask(() => {
    isSignalNoticePending = false;
    for (const listener of [...signalChangeListeners]) listener();
  });
}

export function onSessionRowSignals(listener: () => void): () => void {
  signalChangeListeners.push(listener);
  return () => {
    const index = signalChangeListeners.indexOf(listener);
    if (index >= 0) signalChangeListeners.splice(index, 1);
  };
}
