import type { DisplayViewMove } from '#shared/contracts/session-displays.ts';
import sessionDisplayCloseAction from '../state/actions/session-display-close.ts';
import sessionDisplayReopenAction from '../state/actions/session-display-reopen.ts';
import { onSecretsApplied, secretCardOf } from '../state/collections/secrets.ts';
import { displayClosedAtOf, displayOf, displayViewCountsOf, onSessionDisplaysApplied } from '../state/collections/session-displays.ts';
import { onSessionDocsApplied, sessionDocsOf } from '../state/collections/session-docs.ts';
import { paneItemOf } from './display-pane-core.ts';
import type { DisplayPaneItem } from './display-pane-core.ts';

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
  return shownDisplayItemOf(sessionId) !== null || secretCardOf(sessionId) !== null;
}

export function onDisplayPaneContentApplied(listener: () => void): void {
  onSessionDisplaysApplied(listener);
  onSessionDocsApplied(listener);
  onSecretsApplied(listener);
}
