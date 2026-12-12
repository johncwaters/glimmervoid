import { BOARD_PAGE_PANE_QUERY, BoardPageContentHeight, boardPagePath } from '#shared/contracts/whiteboard.ts';
import type { DisplayElement } from '#shared/contracts/session-displays.ts';
import { themePageOnLoad } from '../page-frame-theme.ts';
import { createSandboxedFrame } from '../sandboxed-frame.ts';

type DisplayPage = Extract<DisplayElement, { type: 'page' }>;

const FITTED_HEIGHT_MIN_PX = 40;
const FITTED_HEIGHT_MAX_PX = 4000;

function displayPageUrlOf(source: DisplayPage['source']): string {
  return source.kind === 'port' ? source.basePath : `${boardPagePath(source)}?${BOARD_PAGE_PANE_QUERY}`;
}

export function mountDisplayPage(host: HTMLElement, page: DisplayPage): () => void {
  const frame = createSandboxedFrame({ source: { kind: 'url', url: displayPageUrlOf(page.source) }, className: 'display-page-frame', title: page.alt, allowsScripts: true });
  if (page.height !== undefined) frame.style.height = `${page.height}px`;
  const fitToContent = (event: MessageEvent<unknown>): void => {
    if (event.source !== frame.contentWindow) return;
    const report = BoardPageContentHeight.safeParse(event.data);
    if (report.success) frame.style.height = `${Math.min(Math.max(report.data.contentHeight, FITTED_HEIGHT_MIN_PX), FITTED_HEIGHT_MAX_PX)}px`;
  };
  if (page.height === undefined) window.addEventListener('message', fitToContent);
  themePageOnLoad(frame, host);
  host.append(frame);
  return () => {
    window.removeEventListener('message', fitToContent);
    frame.remove();
  };
}
