const HIDDEN_DOCUMENT: PropertyDescriptorMap = {
  hidden: { configurable: true, get: () => true },
  visibilityState: { configurable: true, get: () => 'hidden' },
  hasFocus: { configurable: true, value: () => false },
};

let isFrameHidden = false;

function setHomeVisibleHeight(visibleHeightPx: number | null): void {
  if (visibleHeightPx === null) {
    document.body.style.removeProperty('--visible-height');
    return;
  }
  document.body.style.setProperty('--visible-height', `${visibleHeightPx}px`);
}

function setFrameHidden(isHidden: boolean): void {
  if (isFrameHidden === isHidden) return;
  isFrameHidden = isHidden;
  if (isHidden) Object.defineProperties(document, HIDDEN_DOCUMENT);
  if (!isHidden) for (const property of Object.keys(HIDDEN_DOCUMENT)) Reflect.deleteProperty(document, property);
  document.dispatchEvent(new Event('visibilitychange'));
}

export function applyFrameVisibility(isVisible: boolean, visibleHeightPx: number | null): void {
  setHomeVisibleHeight(visibleHeightPx);
  setFrameHidden(!isVisible);
}
