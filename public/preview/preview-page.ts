import { el } from '../dom-helpers.ts';
import { announceSessionPageChange } from '../page-registry.ts';
import type { SessionPage } from '../page-registry.ts';
import { createPressable } from '../ui/pressable.ts';
import { onSessionPreviewsApplied, previewPortOf, sessionIdsWithPreview } from '../state/collections/session-previews.ts';
import { createSandboxedFrame } from '../sandboxed-frame.ts';
import { PREVIEW_ICON_PATH } from '../svg-dom.ts';
import { PREVIEW_ROUTE } from '#shared/contracts/session-previews.ts';

const PREVIEW_PAGE_ID = 'preview';

let previewedSessionIds: string[] = [];
let mountedRoot: HTMLElement | null = null;

function previewPathOf(sessionId: string): string {
  return `${PREVIEW_ROUTE}/${encodeURIComponent(sessionId)}/`;
}

function buildPreview(sessionId: string, port: number): HTMLElement {
  const root = el('div', 'session-preview');
  const bar = el('div', 'session-preview-bar');
  const address = el('span', 'session-preview-address', `localhost:${port}`);
  const frame = createSandboxedFrame({ source: { kind: 'url', url: previewPathOf(sessionId) }, className: 'session-preview-frame', title: `Preview of localhost:${port}`, allowsScripts: true });
  const reloadButton = createPressable('session-preview-reload', 'Reload');
  reloadButton.addEventListener('click', () => { frame.src = previewPathOf(sessionId); });
  const openLink = el('a', 'session-preview-open', 'Open in a tab');
  openLink.setAttribute('href', previewPathOf(sessionId));
  openLink.setAttribute('target', '_blank');
  openLink.setAttribute('rel', 'noopener noreferrer');
  bar.append(address, reloadButton, openLink);
  root.append(bar, frame);
  return root;
}

function announcePreview(sessionId: string) {
  announceSessionPageChange(PREVIEW_PAGE_ID, sessionId);
}

onSessionPreviewsApplied((message) => {
  const previousSessionIds = previewedSessionIds;
  previewedSessionIds = sessionIdsWithPreview();
  if (message.type === 'session-preview-changed') announcePreview(message.id);
  if (message.type !== 'session-previews-snapshot') return;
  for (const sessionId of new Set([...previousSessionIds, ...previewedSessionIds])) announcePreview(sessionId);
});

function unmountPreview() {
  mountedRoot?.remove();
  mountedRoot = null;
}

export const previewPage: SessionPage = {
  id: PREVIEW_PAGE_ID,
  label: 'Preview',
  iconPath: PREVIEW_ICON_PATH,
  isAvailableFor: (sessionId) => previewPortOf(sessionId) !== null,
  hasUnreadFor: () => false,
  mount(host, sessionId) {
    unmountPreview();
    const port = previewPortOf(sessionId);
    if (port === null) return;
    mountedRoot = buildPreview(sessionId, port);
    host.append(mountedRoot);
  },
  unmount: unmountPreview,
  canStepBack: () => false,
  stepBack: () => {},
};
