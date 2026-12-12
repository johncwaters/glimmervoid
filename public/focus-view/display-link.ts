import { displayLinkSessionIdOfUrl } from '#shared/board-link.ts';
import { findSessionUi } from '../session-card/card-registry.ts';
import sessionDisplayReopenAction from '../state/actions/session-display-reopen.ts';
import { sessionDocsOf } from '../state/collections/session-docs.ts';
import { displayClosedAtOf, displayOf } from '../state/collections/session-displays.ts';
import { paneItemOf } from './display-pane-core.ts';

let openDisplayOfSession: (sessionId: string) => void = () => {};

export function setDisplayOpener(open: (sessionId: string) => void): void {
  openDisplayOfSession = open;
}

export function displayLinkSessionIdOf(url: string): string | null {
  return displayLinkSessionIdOfUrl(url, location.host, (sessionId) => Boolean(findSessionUi(sessionId)));
}

export function showLinkedDisplay(sessionId: string): void {
  const shownItem = paneItemOf(displayOf(sessionId), sessionDocsOf(sessionId), displayClosedAtOf(sessionId));
  if (shownItem?.kind !== 'display') void sessionDisplayReopenAction({ sessionId });
  openDisplayOfSession(sessionId);
}
