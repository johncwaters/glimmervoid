import { getBorrowedCardId } from '../card-host.ts';
import { returnTakenFocus } from '../machines/frame-focus-guard.ts';
import { getVisiblePhoneSessionId, isPhoneShellActive } from '../phone/phone-shell-gate.ts';
import { getSelectedId } from '../review/selection.ts';
import { requestSessionOpen } from '../session-actions.ts';
import { findSessionUi } from '../session-card/card-registry.ts';
import { markSessionSeen } from '../session-card/lifecycle.ts';
import { syncGridOnEngagementEdge } from '../session-card/terminal.ts';
import { reloadEveryWebglAddon } from '../session-card/webgl-pool.ts';
import sessionsCollection, { onSessionsServerMessage } from '../state/collections/sessions.ts';
import { STATES } from '#shared/states.ts';

function markShownPhoneSessionSeen() {
  const shownPhoneSessionId = getVisiblePhoneSessionId();
  if (!shownPhoneSessionId) return;
  markSessionSeen(shownPhoneSessionId);
}

function noteViewerFocusEdge() {
  syncGridOnEngagementEdge(findSessionUi(getBorrowedCardId()));
  markShownPhoneSessionSeen();
}

function noteBlur(event: FocusEvent) {
  if (event.target === window) noteViewerFocusEdge();
  returnTakenFocus(event);
}

function shownSessionId() {
  return isPhoneShellActive() ? getVisiblePhoneSessionId() : getSelectedId();
}

function wakeShownSessionSnoozedForMemory() {
  if (document.visibilityState !== 'visible') return;
  const sessionId = shownSessionId();
  if (sessionId === null) return;
  const record = sessionsCollection.state.byId[sessionId];
  if (record?.state !== STATES.DORMANT || record.snoozeCause !== 'memory') return;
  requestSessionOpen(sessionId);
}

const visibilityListeners = new Set<() => void>();

function onDocumentVisibilityChange(listener: () => void): () => void {
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
  };
}

function wireViewerFocus() {
  window.addEventListener('focus', noteViewerFocusEdge);
  window.addEventListener('blur', noteBlur, true);
  document.addEventListener('visibilitychange', () => {
    noteViewerFocusEdge();
    for (const listener of [...visibilityListeners]) listener();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    reloadEveryWebglAddon();
    wakeShownSessionSnoozedForMemory();
  });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    reloadEveryWebglAddon();
  });
  onSessionsServerMessage(wakeShownSessionSnoozedForMemory);
}

export { markShownPhoneSessionSeen, onDocumentVisibilityChange, wireViewerFocus };
