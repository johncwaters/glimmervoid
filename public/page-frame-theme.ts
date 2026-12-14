import { BOARD_PAGE_THEME_MESSAGE } from '#shared/contracts/whiteboard.ts';

const PAGE_THEME_VARIABLE_BY_COLOR = { background: '--bg-card', text: '--text', accent: '--accent', line: '--border', 'page-inset': '--page-inset' } as const;

const themeSourceByFrame = new Map<HTMLIFrameElement, Element>();
let isWatchingTheme = false;

function themeColorsOf(styleSource: Element): Record<string, string> {
  const style = getComputedStyle(styleSource);
  return Object.fromEntries(Object.entries(PAGE_THEME_VARIABLE_BY_COLOR).flatMap(([color, variable]) => {
    const value = style.getPropertyValue(variable).trim();
    return value ? [[color, value]] : [];
  }));
}

function postTheme(frame: HTMLIFrameElement, styleSource: Element): void {
  const isSeeThrough = frame.closest('.is-transparent') !== null;
  const colors = { ...themeColorsOf(styleSource), ...(isSeeThrough ? { 'page-background': 'transparent' } : {}) };
  frame.contentWindow?.postMessage({ type: BOARD_PAGE_THEME_MESSAGE, colors }, '*');
}

function forgetDetachedFrames(): void {
  for (const frame of themeSourceByFrame.keys()) {
    if (!frame.isConnected) themeSourceByFrame.delete(frame);
  }
}

function watchThemeFor(frame: HTMLIFrameElement, styleSource: Element): void {
  forgetDetachedFrames();
  themeSourceByFrame.set(frame, styleSource);
  if (isWatchingTheme) return;
  isWatchingTheme = true;
  const themeWatcher = new MutationObserver(() => {
    forgetDetachedFrames();
    for (const [watchedFrame, watchedStyleSource] of themeSourceByFrame) postTheme(watchedFrame, watchedStyleSource);
  });
  themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
}

export function themePageOnLoad(frame: HTMLIFrameElement, styleSource: Element, afterTheme: () => void = () => {}): void {
  frame.addEventListener('load', () => {
    postTheme(frame, styleSource);
    afterTheme();
    watchThemeFor(frame, styleSource);
  });
}

export function repostTheme(frame: HTMLIFrameElement): void {
  const styleSource = themeSourceByFrame.get(frame);
  if (styleSource) postTheme(frame, styleSource);
}
