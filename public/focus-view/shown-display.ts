import type { DisplayViewMove } from '#shared/contracts/session-displays.ts';
import sessionDisplayCloseAction from '../state/actions/session-display-close.ts';
import sessionDisplayReopenAction from '../state/actions/session-display-reopen.ts';
import { displayClosedAtOf, displayOf, displayViewCountsOf } from '../state/collections/session-displays.ts';
import { sessionDocsOf } from '../state/collections/session-docs.ts';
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
