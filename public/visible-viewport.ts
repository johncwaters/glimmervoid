export function trackVisibleViewport(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const publishVisibleArea = (): void => {
    const heightWithoutPinchZoomPx = viewport.height * viewport.scale;
    document.documentElement.style.setProperty('--visible-height', `${heightWithoutPinchZoomPx}px`);
    const isPinchZoomed = viewport.scale > 1.01;
    if (isPinchZoomed) return;
    document.documentElement.style.setProperty('--visible-top', `${viewport.offsetTop}px`);
  };
  for (const viewportChange of ['resize', 'scroll']) viewport.addEventListener(viewportChange, publishVisibleArea);
  publishVisibleArea();
}
