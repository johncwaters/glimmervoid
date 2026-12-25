import { displayLinkSessionIdOfUrl } from '#shared/board-link.ts';
import { findSessionUi } from '../session-card/card-registry.ts';
import { displayViewCountsOf } from '../state/collections/session-displays.ts';
import { showDisplayView, shownDisplayItemOf } from './shown-display.ts';

let openDisplayOfSession: (sessionId: string) => void = () => {};

export function setDisplayOpener(open: (sessionId: string) => void): void {
  openDisplayOfSession = open;
}

export function displayLinkSessionIdOf(url: string): string | null {
  return displayLinkSessionIdOfUrl(url, location.host, (sessionId) => Boolean(findSessionUi(sessionId)));
}

export function showLinkedDisplay(sessionId: string): void {
  const isNewestShown = shownDisplayItemOf(sessionId)?.kind === 'display' && displayViewCountsOf(sessionId).newerCount === 0;
  if (!isNewestShown) showDisplayView(sessionId, 'newest');
  openDisplayOfSession(sessionId);
}
