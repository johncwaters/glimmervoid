import type { Terminal } from '@xterm/xterm';
import { usesSoftKeyboard } from '../form-factor.ts';
import type { InertiaState, VelocitySample } from './touch-scroll-core.ts';
import {
  beginInertia,
  cellHeightFromElement,
  isLongPress,
  isScrollGesture,
  isWithinTapSlop,
  MAX_WHEEL_ROWS_PER_STEP,
  pushVelocitySample,
  releaseVelocity,
  scrollLinesForDrag,
  shouldSendWheelReport,
  stepInertia,
} from './touch-scroll-core.ts';
import { hideSelectionMirrorUnlessSelected } from './selection-mirror.ts';
import { openTappedLink } from './terminal-links.ts';
import { SELECTION_MIRROR_HOLD_MS } from './touch-select-core.ts';

const SELECTION_LAYER_SELECTOR = '.terminal-select-mirror';

const DOM_DELTA_LINE = 1;

interface TerminalWithPrivateViewport extends Terminal {
  _core?: { _viewport?: { handleTouchScroll?: unknown } };
}

function hasNativeTouchScroll(term: Terminal) {
  return typeof (term as TerminalWithPrivateViewport)._core?._viewport?.handleTouchScroll === 'function';
}

function findTouch(touchList: TouchList, identifier: number) {
  for (const touch of touchList) {
    if (touch.identifier === identifier) return touch;
  }
  return null;
}

function panOverflowingContainer(termWrap: HTMLElement, deltaYPx: number): boolean {
  const maxScrollTop = termWrap.scrollHeight - termWrap.clientHeight;
  if (maxScrollTop <= 0) return false;
  const previousScrollTop = termWrap.scrollTop;
  const nextScrollTop = Math.max(0, Math.min(maxScrollTop, previousScrollTop - deltaYPx));
  if (nextScrollTop === previousScrollTop) return false;
  termWrap.scrollTop = nextScrollTop;
  return termWrap.scrollTop !== previousScrollTop;
}

const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_SLOP_PX = 30;

interface TerminalTouchHandlers {
  onStillHold: () => void;
  onScrollSentAsArrowKeys: () => void;
  onDoubleTap: () => void;
  onPan?: (deltaYPx: number) => boolean;
  onWheelDispatch?: (dispatch: () => void) => void;
}

interface WheelDispatchRequest {
  term: Terminal;
  scrollLines: number;
  clientX: number;
  clientY: number;
  onScrollSentAsArrowKeys: () => void;
  onWheelDispatch?: (dispatch: () => void) => void;
}

function dispatchTerminalWheelNotches({
  term,
  scrollLines,
  clientX,
  clientY,
  onScrollSentAsArrowKeys,
  onWheelDispatch,
}: WheelDispatchRequest): void {
  const deltaY = scrollLines < 0 ? -1 : 1;
  const isMouseTrackedByApplication = (term.modes?.mouseTrackingMode ?? 'none') !== 'none';
  if (!isMouseTrackedByApplication) onScrollSentAsArrowKeys();
  const sendNotches = () => {
    for (let notch = 0; notch < Math.abs(scrollLines); notch++) {
      term.element?.dispatchEvent(new WheelEvent('wheel', {
        deltaY,
        deltaMode: DOM_DELTA_LINE,
        clientX,
        clientY,
        bubbles: true,
        cancelable: true,
      }));
    }
  };
  if (onWheelDispatch) {
    onWheelDispatch(sendNotches);
    return;
  }
  sendNotches();
}

export function wireTouchScroll(termWrap: HTMLElement, term: Terminal, { onStillHold, onScrollSentAsArrowKeys, onDoubleTap, onPan, onWheelDispatch }: TerminalTouchHandlers) {
  if (hasNativeTouchScroll(term)) return;

  let activeTouchId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let touchStartedAtMs = 0;
  let stillHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let previousTap: { x: number; y: number; atMs: number } | null = null;
  let isMirrorUpForTouch = false;
  let isScrolling = false;
  let pendingPx = 0;
  let velocitySamples: VelocitySample[] = [];
  let inertiaState: InertiaState | null = null;
  let inertiaFrame: number | null = null;

  const cancelInertia = () => {
    if (inertiaFrame !== null) cancelAnimationFrame(inertiaFrame);
    inertiaFrame = null;
    inertiaState = null;
  };

  const routesToApplication = () =>
    shouldSendWheelReport(term.buffer?.active?.type, term.modes?.mouseTrackingMode);

  const measureCellHeight = () => {
    const screen = term.element?.querySelector('.xterm-screen');
    return cellHeightFromElement(screen?.clientHeight || term.element?.clientHeight || 0, term.rows);
  };

  const cancelStillHold = () => {
    if (stillHoldTimer !== null) clearTimeout(stillHoldTimer);
    stillHoldTimer = null;
  };

  const fireStillHold = () => {
    stillHoldTimer = null;
    if (activeTouchId === null || isScrolling || !usesSoftKeyboard()) return;
    const heldMs = performance.now() - touchStartedAtMs;
    if (!isLongPress({ deltaXPx: lastX - startX, deltaYPx: lastY - startY, heldMs, longPressMs: SELECTION_MIRROR_HOLD_MS })) return;
    isMirrorUpForTouch = true;
    onStillHold();
  };

  const releaseMirrorUnlessSelected = () => {
    if (!isMirrorUpForTouch) return false;
    isMirrorUpForTouch = false;
    return hideSelectionMirrorUnlessSelected(termWrap);
  };

  const endGesture = () => {
    cancelStillHold();
    activeTouchId = null;
    isScrolling = false;
    pendingPx = 0;
    velocitySamples = [];
  };

  const completesDoubleTap = (tappedAtMs: number) => {
    const firstTap = previousTap;
    previousTap = { x: lastX, y: lastY, atMs: tappedAtMs };
    if (!firstTap || tappedAtMs - firstTap.atMs > DOUBLE_TAP_WINDOW_MS) return false;
    if (Math.hypot(lastX - firstTap.x, lastY - firstTap.y) > DOUBLE_TAP_SLOP_PX) return false;
    previousTap = null;
    return true;
  };

  const runInertiaFrame = () => {
    inertiaFrame = null;
    if (!inertiaState) return;
    if (!termWrap.isConnected || !usesSoftKeyboard() || routesToApplication()) {
      cancelInertia();
      return;
    }

    const viewportBefore = term.buffer?.active?.viewportY;
    const { scrollLines, state } = stepInertia(inertiaState, performance.now());
    inertiaState = state;
    if (scrollLines !== 0) term.scrollLines(scrollLines);
    if (!inertiaState) return;
    if (scrollLines !== 0 && term.buffer?.active?.viewportY === viewportBefore) {
      cancelInertia();
      return;
    }
    inertiaFrame = requestAnimationFrame(runInertiaFrame);
  };

  const startInertia = (velocityPxPerMs: number, startedAtMs: number, carriedPx: number) => {
    inertiaState = beginInertia({
      velocityPxPerMs,
      startedAtMs,
      cellHeightPx: measureCellHeight(),
      pendingPx: carriedPx,
    });
    if (!inertiaState) return;
    inertiaFrame = requestAnimationFrame(runInertiaFrame);
  };

  termWrap.addEventListener('contextmenu', (event) => {
    if (activeTouchId === null) return;
    event.stopPropagation();
  }, true);

  termWrap.addEventListener('touchstart', (event) => {
    cancelInertia();

    isMirrorUpForTouch = false;
    const isSelectionKept = hideSelectionMirrorUnlessSelected(termWrap);
    const startsOnSelectionLayer = isSelectionKept && event.target instanceof Element && event.target.closest(SELECTION_LAYER_SELECTOR) !== null;
    if (!usesSoftKeyboard() || event.touches.length !== 1 || startsOnSelectionLayer) {
      endGesture();
      return;
    }
    const touch = event.touches[0];
    activeTouchId = touch.identifier;
    startX = touch.clientX;
    startY = touch.clientY;
    lastX = touch.clientX;
    lastY = touch.clientY;
    touchStartedAtMs = performance.now();
    stillHoldTimer = setTimeout(fireStillHold, SELECTION_MIRROR_HOLD_MS);
    isScrolling = false;
    pendingPx = 0;
    velocitySamples = [];
  }, { passive: true });

  termWrap.addEventListener('touchmove', (event) => {
    if (activeTouchId === null || !usesSoftKeyboard()) return;
    const touch = findTouch(event.touches, activeTouchId);
    if (!touch) return;

    if (!isScrolling) {
      lastX = touch.clientX;
      lastY = touch.clientY;
      if (!isWithinTapSlop(touch.clientX - startX, touch.clientY - startY)) {
        cancelStillHold();
        if (releaseMirrorUnlessSelected()) {
          endGesture();
          return;
        }
      }
      if (!isScrollGesture(touch.clientX - startX, touch.clientY - startY)) return;
      isScrolling = true;

      lastY = touch.clientY;
      pendingPx = 0;
      velocitySamples = pushVelocitySample([], touch.clientY, event.timeStamp);
    }

    if (event.cancelable) event.preventDefault();

    const deltaYPx = touch.clientY - lastY;
    lastY = touch.clientY;
    if (panOverflowingContainer(termWrap, deltaYPx) || onPan?.(deltaYPx) === true) { velocitySamples = []; pendingPx = 0; return; }
    pendingPx += deltaYPx;
    velocitySamples = pushVelocitySample(velocitySamples, touch.clientY, event.timeStamp);

    const sendsToApplication = routesToApplication();
    const { scrollLines, remainderPx } = scrollLinesForDrag(pendingPx, measureCellHeight(), sendsToApplication ? MAX_WHEEL_ROWS_PER_STEP : undefined);
    pendingPx = remainderPx;
    if (scrollLines === 0) return;
    if (sendsToApplication) {
      dispatchTerminalWheelNotches({ term, scrollLines, clientX: touch.clientX, clientY: touch.clientY, onScrollSentAsArrowKeys, onWheelDispatch });
      return;
    }
    term.scrollLines(scrollLines);
  }, { passive: false });

  termWrap.addEventListener('touchend', (event) => {
    if (isMirrorUpForTouch) {
      const isSelectionKept = releaseMirrorUnlessSelected();
      if (isSelectionKept && event.cancelable) event.preventDefault();
      endGesture();
      return;
    }
    const isTap = activeTouchId !== null && !isScrolling && isWithinTapSlop(lastX - startX, lastY - startY);
    if (isTap && event.cancelable && openTappedLink(term, event.target, { clientX: lastX, clientY: lastY })) {
      event.preventDefault();
      endGesture();
      return;
    }
    if (isTap && event.target instanceof Node && term.element?.contains(event.target) && completesDoubleTap(event.timeStamp)) onDoubleTap();
    if (!isScrolling || routesToApplication()) {
      endGesture();
      return;
    }

    velocitySamples = pushVelocitySample(velocitySamples, lastY, event.timeStamp);
    const velocityPxPerMs = releaseVelocity(velocitySamples);
    const carriedPx = pendingPx;
    endGesture();
    if (velocityPxPerMs === 0) return;

    startInertia(velocityPxPerMs, performance.now(), carriedPx);
  }, { passive: false });

  termWrap.addEventListener('touchcancel', () => {
    cancelInertia();
    endGesture();
    requestAnimationFrame(() => requestAnimationFrame(() => releaseMirrorUnlessSelected()));
  }, { passive: true });
}
