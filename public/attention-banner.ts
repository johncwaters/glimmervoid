export const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';

const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');

export function canAnimate(element: HTMLElement) {
  return !document.hidden && typeof element.animate === 'function' && element.getClientRects().length > 0;
}

export function prefersReducedMotion() {
  return reducedMotion?.matches === true || document.documentElement.hasAttribute('data-lite-mode');
}

export function eased(frames: Keyframe[]) {
  return frames.map((frame) => ({ easing: EASE_OUT_EXPO, ...frame }));
}
