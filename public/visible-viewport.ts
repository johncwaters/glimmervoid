import { onSoftKeyboardChange, usesSoftKeyboard } from './form-factor.ts';

const SOFT_KEYBOARD_OPEN_DELTA_PX = 120;

let keyboardClosedBaselineHeightPx = 0;
let baselineViewportWidthPx = 0;
let isSoftKeyboardCurrentlyOpen = false;
let isChromeExpanded = false;
const chromeChangeListeners = new Set<(isExpanded: boolean) => void>();

function setKeyboardChromeExpanded(isExpanded: boolean): void {
  if (isChromeExpanded === isExpanded) return;
  isChromeExpanded = isExpanded;
  if (isExpanded) {
    document.documentElement.dataset.keyboardChrome = 'expanded';
  }
  if (!isExpanded) {
    delete document.documentElement.dataset.keyboardChrome;
  }
  for (const listener of chromeChangeListeners) listener(isExpanded);
}

export function isKeyboardChromeExpanded(): boolean {
  return isChromeExpanded;
}

export function toggleKeyboardChrome(): boolean {
  if (!isSoftKeyboardCurrentlyOpen) return false;
  setKeyboardChromeExpanded(!isChromeExpanded);
  return isChromeExpanded;
}

export function onKeyboardChromeChange(listener: (isExpanded: boolean) => void): () => void {
  chromeChangeListeners.add(listener);
  return () => {
    chromeChangeListeners.delete(listener);
  };
}

function syncSoftKeyboardOpen(viewport: VisualViewport): void {
  if (!usesSoftKeyboard()) {
    isSoftKeyboardCurrentlyOpen = false;
    keyboardClosedBaselineHeightPx = 0;
    baselineViewportWidthPx = 0;
    delete document.documentElement.dataset.keyboard;
    setKeyboardChromeExpanded(false);
    return;
  }
  if (!Number.isFinite(viewport.height) || viewport.height <= 0 || !Number.isFinite(viewport.width) || viewport.width <= 0) {
    return;
  }
  if (viewport.width !== baselineViewportWidthPx) {
    baselineViewportWidthPx = viewport.width;
    keyboardClosedBaselineHeightPx = 0;
  }
  keyboardClosedBaselineHeightPx = Math.max(keyboardClosedBaselineHeightPx, viewport.height);
  const isNowOpen = keyboardClosedBaselineHeightPx - viewport.height > SOFT_KEYBOARD_OPEN_DELTA_PX;
  isSoftKeyboardCurrentlyOpen = isNowOpen;
  if (isNowOpen) {
    document.documentElement.dataset.keyboard = 'open';
    return;
  }
  delete document.documentElement.dataset.keyboard;
  setKeyboardChromeExpanded(false);
}

export function trackVisibleViewport(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  let pendingResyncFrameId: number | null = null;
  const publishVisibleArea = (): void => {
    const heightWithoutPinchZoomPx = viewport.height * viewport.scale;
    if (!Number.isFinite(heightWithoutPinchZoomPx) || heightWithoutPinchZoomPx <= 0) return;
    document.documentElement.style.setProperty('--visible-height', `${heightWithoutPinchZoomPx}px`);
    const isPinchZoomed = viewport.scale > 1.01;
    if (isPinchZoomed) return;
    const wasKeyboardOpen = isSoftKeyboardCurrentlyOpen;
    syncSoftKeyboardOpen(viewport);
    if (wasKeyboardOpen && !isSoftKeyboardCurrentlyOpen && (window.scrollY !== 0 || window.scrollX !== 0)) {
      window.scrollTo(0, 0);
    }
    document.documentElement.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
  };
  const scheduleVisibleAreaResync = (): void => {
    if (pendingResyncFrameId !== null) return;
    pendingResyncFrameId = requestAnimationFrame(() => {
      pendingResyncFrameId = null;
      publishVisibleArea();
    });
  };
  const listeners: ReadonlyArray<readonly [EventTarget, string, EventListener]> = [
    [viewport, 'resize', publishVisibleArea],
    [viewport, 'scroll', publishVisibleArea],
    [window, 'resize', publishVisibleArea],
    [window, 'orientationchange', publishVisibleArea],
    [document, 'focusout', scheduleVisibleAreaResync],
  ];
  for (const [target, eventName, handler] of listeners) target.addEventListener(eventName, handler);
  onSoftKeyboardChange(() => syncSoftKeyboardOpen(viewport));
  publishVisibleArea();
}
