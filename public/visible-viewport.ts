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
  const publishVisibleArea = (): void => {
    const heightWithoutPinchZoomPx = viewport.height * viewport.scale;
    document.documentElement.style.setProperty('--visible-height', `${heightWithoutPinchZoomPx}px`);
    const isPinchZoomed = viewport.scale > 1.01;
    if (isPinchZoomed) return;
    syncSoftKeyboardOpen(viewport);
    document.documentElement.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
  };
  for (const viewportChange of ['resize', 'scroll']) viewport.addEventListener(viewportChange, publishVisibleArea);
  onSoftKeyboardChange(() => syncSoftKeyboardOpen(viewport));
  publishVisibleArea();
}
