import { isRealInputOwningKey } from './dom-helpers.ts';
import { isModalOpen } from './ui/modal-state.ts';
export { createSessionPageButtons } from './SessionPageButtons.tsx';

export type SessionPagePlacement = 'overlay' | 'screen';

export interface SessionPage {
  id: string;
  label: string;
  iconPath: string;
  isAvailableFor(sessionId: string): boolean;
  hasUnreadFor(sessionId: string): boolean;
  mount(host: HTMLElement, sessionId: string, options: { placement: SessionPagePlacement; target: string | null }): void;
  unmount(): void;
  canStepBack(): boolean;
  stepBack(): void;
  attachButton?(button: HTMLElement, style: ButtonStyle): void;
}

export interface SessionPageHost {
  placement: SessionPagePlacement;
  sessionId(): string | null;
  elementFor(page: SessionPage): HTMLElement;
  didShow(page: SessionPage): void;
  didHide(page: SessionPage): void;
}

export type ButtonStyle = 'header' | 'phone';
type PageChangeListener = (pageId: string, sessionId: string | null) => void;

interface OpenPage {
  page: SessionPage;
  sessionId: string;
}

const pages: SessionPage[] = [];
const changeListeners = new Set<PageChangeListener>();
const hostsWithEscape = new WeakSet<HTMLElement>();
let host: SessionPageHost | null = null;
let openPage: OpenPage | null = null;

export function registerSessionPage(page: SessionPage) {
  if (pages.some((registered) => registered.id === page.id)) return;
  pages.push(page);
  announceSessionPageChange(page.id, null);
}

export function sessionPages(): readonly SessionPage[] {
  return pages;
}

export function announceSessionPageChange(pageId: string, sessionId: string | null) {
  for (const listener of changeListeners) listener(pageId, sessionId);
}

export function onSessionPageChange(listener: PageChangeListener) {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

export function setSessionPageHost(nextHost: SessionPageHost) {
  if (nextHost === host) return;
  closeSessionPage();
  host = nextHost;
}

export function releaseSessionPageHost(hostToRelease: SessionPageHost) {
  if (host !== hostToRelease) return;
  closeSessionPage();
  host = null;
}

export function isSessionPageOpen(pageId: string, sessionId: string) {
  return openPage?.page.id === pageId && openPage.sessionId === sessionId;
}

function canOpenSessionPage(pageId: string, sessionId: string) {
  const page = pages.find((registered) => registered.id === pageId);
  return !!page && host?.sessionId() === sessionId && page.isAvailableFor(sessionId);
}

export function toggleSessionPage(pageId: string, sessionId: string) {
  if (isSessionPageOpen(pageId, sessionId)) {
    closeSessionPage();
    return;
  }
  openSessionPage(pageId, sessionId);
}

export function openSessionPage(pageId: string, sessionId: string, target: string | null = null) {
  const page = pages.find((registered) => registered.id === pageId);
  if (!page || !host || !canOpenSessionPage(pageId, sessionId)) return;
  if (isSessionPageOpen(pageId, sessionId) && target === null) return;
  closeSessionPage();
  const pageHost = host;
  const element = pageHost.elementFor(page);
  listenForEscape(element);
  openPage = { page, sessionId };
  page.mount(element, sessionId, { placement: pageHost.placement, target });
  pageHost.didShow(page);
  announceSessionPageChange(page.id, sessionId);
}

export function closeSessionPage() {
  if (!openPage) return;
  const { page, sessionId } = openPage;
  openPage = null;
  page.unmount();
  host?.didHide(page);
  announceSessionPageChange(page.id, sessionId);
}

export function canStepBackInSessionPage() {
  return openPage?.page.canStepBack() ?? false;
}

export function stepBackInSessionPage() {
  if (!openPage) return false;
  if (openPage.page.canStepBack()) {
    openPage.page.stepBack();
    return true;
  }
  closeSessionPage();
  return true;
}

function listenForEscape(element: HTMLElement) {
  if (hostsWithEscape.has(element)) return;
  hostsWithEscape.add(element);
  element.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || isRealInputOwningKey(event) || isModalOpen()) return;
    if (!openPage) return;
    stepBackInSessionPage();
    event.preventDefault();
  });
}
