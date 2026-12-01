import { sendControlMsg } from '../control-ws.ts';
import { SHELL_AGENT_ID } from './agent-core.ts';
import type { SessionUi } from './card-registry.ts';
import { findSessionUi, sessionUIs } from './card-registry.ts';
import { mountDebugOverlay } from './DebugOverlay.tsx';
import type { DebugStatePayload } from './debug-overlay-core.ts';

let _debugMode = false;
const outsideClickByUi = new WeakMap<SessionUi, AbortController>();
const debugModeListeners = new Set<(isEnabled: boolean) => void>();

export function setDebugMode(on: boolean) {
  _debugMode = !!on;
  updateDebugVisibility();
  for (const listener of debugModeListeners) listener(_debugMode);
}

export function onDebugModeChanged(listener: (isEnabled: boolean) => void) {
  debugModeListeners.add(listener);
  return () => debugModeListeners.delete(listener);
}

export function openDebugOverlay(ui: SessionUi, sessionId: string) {
  if (ui.debugOverlay) { closeDebugOverlay(ui); return; }
  ui.debugOverlay = mountDebugOverlay(ui.card, () => closeDebugOverlay(ui));
  closeOnOutsideClick(ui);
  sendControlMsg({ type: 'debug-state', id: sessionId });
}

function closeOnOutsideClick(ui: SessionUi) {
  const listening = new AbortController();
  outsideClickByUi.set(ui, listening);
  document.addEventListener('click', (event) => {
    if (event.composedPath().some((target) => target === ui.card || target === ui.menu.host)) return;
    closeDebugOverlay(ui);
  }, { signal: listening.signal });
}

export function closeDebugOverlay(ui: SessionUi) {
  outsideClickByUi.get(ui)?.abort();
  ui.debugOverlay?.close();
  ui.debugOverlay = null;
}

export function showsDebugItems(ui: SessionUi): boolean {
  return _debugMode && ui.agent !== SHELL_AGENT_ID;
}

function updateDebugVisibility() {
  for (const [, ui] of sessionUIs) {
    ui.menu.refresh();
    if (_debugMode) continue;
    closeDebugOverlay(ui);
  }
}

export function handleDebugStateResponse(msg: Record<string, unknown>) {
  const ui = typeof msg.id === 'string' ? sessionUIs.get(msg.id) : undefined;
  ui?.debugOverlay?.show(msg.payload as DebugStatePayload);
}

export function handleDebugStateRefresh(sessionId: unknown) {
  const ui = findSessionUi(sessionId);
  if (!ui?.debugOverlay) return;
  sendControlMsg({ type: 'debug-state', id: sessionId });
}
