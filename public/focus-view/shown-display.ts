import { clock } from '#shared/clock.ts';
import { ESCALATION_INTERVAL_MS } from '#shared/notification-states.ts';
import { STATES } from '#shared/states.ts';
import { onSessionTick } from '../session-card/session-tick.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { DisplayViewMove } from '#shared/contracts/session-displays.ts';
import sessionDisplayCloseAction from '../state/actions/session-display-close.ts';
import sessionDisplayReopenAction from '../state/actions/session-display-reopen.ts';
import { onSecretsApplied, secretCardOf } from '../state/collections/secrets.ts';
import { displayClosedAtOf, displayOf, displayViewCountsOf, onSessionDisplaysApplied } from '../state/collections/session-displays.ts';
import { onSessionDocsApplied, sessionDocsOf } from '../state/collections/session-docs.ts';
import { paneItemOf } from './display-pane-core.ts';
import type { DisplayPaneItem } from './display-pane-core.ts';

const tick = createSyncedSignal(clock.nowMs());
onSessionTick(() => tick.update(clock.nowMs()));

export function displayQuestionOf(sessionId: string | null) {
  const row = sessionId === null ? undefined : sessionsCollection.state.byId[sessionId];
  if (row?.state !== STATES.WAITING || row.attentionOwner !== 'operator' || row.terminalPrompt?.kind !== 'question') return null;
  return tick.read() - row.stateSince >= ESCALATION_INTERVAL_MS ? row.terminalPrompt : null;
}

export function shownDisplayItemOf(sessionId: string): DisplayPaneItem | null {
  return paneItemOf(displayOf(sessionId), sessionDocsOf(sessionId), displayClosedAtOf(sessionId));
}

export function closeShownDisplay(sessionId: string): void {
  const shownItem = shownDisplayItemOf(sessionId);
  if (shownItem) void sessionDisplayCloseAction({ sessionId, shownAt: shownItem.at });
}

export function hasHiddenDisplay(sessionId: string): boolean {
  const { olderCount, newerCount } = displayViewCountsOf(sessionId);
  return shownDisplayItemOf(sessionId) === null && (displayOf(sessionId) !== null || olderCount + newerCount > 0);
}

export function showDisplayView(sessionId: string, view: DisplayViewMove): void {
  void sessionDisplayReopenAction({ sessionId, view });
}

export function hasDisplayPaneContent(sessionId: string): boolean {
  return shownDisplayItemOf(sessionId) !== null || secretCardOf(sessionId) !== null || displayQuestionOf(sessionId) !== null;
}

const questionListeners = new Set<() => void>();

export function noteDisplayQuestionChange(): void {
  for (const listener of questionListeners) listener();
}

export function onDisplayPaneContentApplied(listener: () => void): void {
  questionListeners.add(listener);
  onSessionDisplaysApplied(listener);
  onSessionDocsApplied(listener);
  onSecretsApplied(listener);
}
