import { onSoftKeyboardChange, usesSoftKeyboard } from './form-factor.ts';

const SOFT_KEYBOARD_OPEN_DELTA_PX = 120;
const VIEWPORT_WIDTH_TOLERANCE_PX = 2;

type SoftKeyboardPhase = 'closed' | 'open';
type SoftKeyboardCloseReason = 'dismiss' | 'reset';

let keyboardClosedBaselineHeightPx = 0;
let baselineViewportWidthPx = 0;
let softKeyboardPhase: SoftKeyboardPhase = 'closed';
const softKeyboardOpenListeners = new Set<(isOpen: boolean) => void>();

function blurTerminalTextarea(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.classList.contains('xterm-helper-textarea')) active.blur();
}

function setSoftKeyboardPhase(nextPhase: SoftKeyboardPhase, closeReason: SoftKeyboardCloseReason = 'dismiss'): void {
  if (softKeyboardPhase === nextPhase) return;
  const wasOpen = softKeyboardPhase === 'open';
  softKeyboardPhase = nextPhase;
  if (nextPhase === 'open') {
    document.documentElement.dataset.keyboard = 'open';
  }
  if (nextPhase === 'closed') {
    delete document.documentElement.dataset.keyboard;
    if (wasOpen && closeReason === 'dismiss') blurTerminalTextarea();
  }
  for (const listener of softKeyboardOpenListeners) listener(nextPhase === 'open');
}

export function isSoftKeyboardOpen(): boolean {
  return softKeyboardPhase === 'open';
}

export function onSoftKeyboardOpenChange(listener: (isOpen: boolean) => void): () => void {
  softKeyboardOpenListeners.add(listener);
  return () => {
    softKeyboardOpenListeners.delete(listener);
  };
}

function syncSoftKeyboardOpen(viewport: VisualViewport): void {
  if (!usesSoftKeyboard()) {
    keyboardClosedBaselineHeightPx = 0;
    baselineViewportWidthPx = 0;
    setSoftKeyboardPhase('closed', 'reset');
    return;
  }
  const layoutWidthPx = Math.round(viewport.width * viewport.scale);
  const layoutHeightPx = viewport.height * viewport.scale;
  if (!Number.isFinite(layoutHeightPx) || layoutHeightPx <= 0 || !Number.isFinite(layoutWidthPx) || layoutWidthPx <= 0) {
    return;
  }
  if (Math.abs(layoutWidthPx - baselineViewportWidthPx) > VIEWPORT_WIDTH_TOLERANCE_PX) {
    baselineViewportWidthPx = layoutWidthPx;
    keyboardClosedBaselineHeightPx = layoutHeightPx;
    setSoftKeyboardPhase('closed', 'reset');
    return;
  }
  keyboardClosedBaselineHeightPx = Math.max(keyboardClosedBaselineHeightPx, layoutHeightPx);
  const nextPhase: SoftKeyboardPhase = keyboardClosedBaselineHeightPx - layoutHeightPx > SOFT_KEYBOARD_OPEN_DELTA_PX ? 'open' : 'closed';
  setSoftKeyboardPhase(nextPhase, 'dismiss');
}

export function trackVisibleViewport(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  let pendingResyncFrameId: number | null = null;
  let lastPublishedHeightPx = -1;
  let lastPublishedTopPx = -1;
  const publishVisibleArea = (): void => {
    const heightWithoutPinchZoomPx = viewport.height * viewport.scale;
    if (!Number.isFinite(heightWithoutPinchZoomPx) || heightWithoutPinchZoomPx <= 0) return;
    if (heightWithoutPinchZoomPx !== lastPublishedHeightPx) {
      lastPublishedHeightPx = heightWithoutPinchZoomPx;
      document.documentElement.style.setProperty('--visible-height', `${heightWithoutPinchZoomPx}px`);
    }
    const isPinchZoomed = viewport.scale > 1.01;
    if (isPinchZoomed) return;
    if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
    syncSoftKeyboardOpen(viewport);
    if (viewport.offsetTop !== lastPublishedTopPx) {
      lastPublishedTopPx = viewport.offsetTop;
      document.documentElement.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
    }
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
