import { LinkPreview } from '#shared/contracts/link-preview.ts';
import { isEmbedded, isHomeListening, postToHome } from './embed/embed-frame.ts';
import { isExternalHttpUrl, isNewTabActivation, shouldOpenLinksOnHost } from './external-link-core.ts';
import { serverOfSession } from './control-ws.ts';
import { getSelectedId } from './review/selection.ts';
import { HOME_SERVER, serverUrl } from './server-url.ts';
import type { ServerKey } from './server-url.ts';
import { loadPageToken } from './ws-token.ts';

function opensLinksOnHost(): boolean {
  return shouldOpenLinksOnHost({ userAgent: navigator.userAgent, pageHostname: location.hostname });
}

function serverOfOpenSession(): ServerKey {
  const sessionId = getSelectedId();
  return sessionId === null ? HOME_SERVER : serverOfSession(sessionId);
}

function openInThisBrowser(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function askHostToOpen(url: string): Promise<boolean> {
  try {
    const token = await loadPageToken();
    const response = await fetch(serverUrl('open-external'), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-glimmervoid-page-token': token },
      body: JSON.stringify({ url }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

const MAX_CACHED_LINK_PREVIEWS = 500;
const linkPreviewsByUrl = new Map<string, Promise<LinkPreview>>();

async function requestLinkPreview(url: string, server: ServerKey): Promise<LinkPreview> {
  try {
    const token = await loadPageToken(server);
    const response = await fetch(serverUrl('link-preview', server), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-glimmervoid-page-token': token },
      body: JSON.stringify({ url }),
    });
    if (!response.ok) return {};
    const parsed = LinkPreview.safeParse(await response.json());
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function hasPreviewContent(preview: LinkPreview) {
  return preview.title !== undefined || preview.iconDataUrl !== undefined;
}

export function fetchLinkPreview(url: string): Promise<LinkPreview> {
  const server = serverOfOpenSession();
  const previewKey = `${server} ${url}`;
  const cached = linkPreviewsByUrl.get(previewKey);
  if (cached) return cached;
  const preview = requestLinkPreview(url, server).then((answer) => {
    if (!hasPreviewContent(answer) && linkPreviewsByUrl.get(previewKey) === preview) linkPreviewsByUrl.delete(previewKey);
    return answer;
  });
  linkPreviewsByUrl.set(previewKey, preview);
  if (linkPreviewsByUrl.size > MAX_CACHED_LINK_PREVIEWS) {
    const oldestUrl = linkPreviewsByUrl.keys().next().value;
    if (oldestUrl !== undefined) linkPreviewsByUrl.delete(oldestUrl);
  }
  return preview;
}

export function openExternalUrl(url: string): void {
  if (isHomeListening() && isExternalHttpUrl(url)) {
    postToHome({ type: 'gv-frame-open-link', url });
    return;
  }
  if (!opensLinksOnHost() || !isExternalHttpUrl(url) || serverOfOpenSession() !== HOME_SERVER) {
    openInThisBrowser(url);
    return;
  }
  void askHostToOpen(url).then((openedOnHost) => {
    if (!openedOnHost) openInThisBrowser(url);
  });
}

function leavesThePage(anchor: HTMLAnchorElement): boolean {
  if (anchor.target === '_blank') return true;
  return isHomeListening() && !anchor.href.startsWith(serverUrl(''));
}

function redirectNewTabAnchor(event: MouseEvent): void {
  if (event.defaultPrevented) return;
  if (!opensLinksOnHost() && !isHomeListening()) return;
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!(anchor instanceof HTMLAnchorElement)) return;
  if (!isNewTabActivation({ button: event.button, opensInNewTab: leavesThePage(anchor) })) return;
  if (!isExternalHttpUrl(anchor.href)) return;
  event.preventDefault();
  openExternalUrl(anchor.href);
}

export function routeExternalAnchorsThroughHost(root: Document): void {
  if (!opensLinksOnHost() && !isEmbedded()) return;
  root.addEventListener('click', redirectNewTabAnchor, true);
  root.addEventListener('auxclick', redirectNewTabAnchor, true);
}
