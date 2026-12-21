import { clampColumnWidth, fitColumnBounds, keyboardWidthDelta } from './column-width-core.ts';
import type { ColumnWidthBounds } from './column-width-core.ts';

interface ColumnResizerOptions {
  resizer: HTMLElement;
  column: HTMLElement;
  widthHost: HTMLElement;
  widthProperty: string;
  bounds: ColumnWidthBounds;
  keyStepPx: number;
  getStoredWidth: () => number | null;
  setStoredWidth: (px: number | null) => void;
  growsLeftward?: boolean;
  reservePx?: number;
}

function observeColumnWidth({ resizer, column, widthHost, widthProperty, bounds, getStoredWidth, reservePx }: ColumnResizerOptions) {
  resizer.setAttribute('aria-valuemin', String(bounds.minPx));
  resizer.setAttribute('aria-valuemax', String(bounds.maxPx));

  const currentBounds = () => (reservePx === undefined ? bounds : fitColumnBounds(bounds, widthHost.getBoundingClientRect().width, reservePx));

  let appliedWidthPx: number | null = null;

  const applyWidth = (px: number) => {
    const fittedBounds = currentBounds();
    resizer.setAttribute('aria-valuemax', String(fittedBounds.maxPx));
    const width = clampColumnWidth(px, fittedBounds);
    if (width === null) return null;
    appliedWidthPx = width;
    widthHost.style.setProperty(widthProperty, `${width}px`);
    resizer.setAttribute('aria-valuenow', String(width));
    return width;
  };

  const reportWidth = () => {
    const shownWidth = Math.round(column.getBoundingClientRect().width);
    if (shownWidth > 0) resizer.setAttribute('aria-valuenow', String(shownWidth));
  };
  const restoreDefault = () => {
    widthHost.style.removeProperty(widthProperty);
    appliedWidthPx = null;
    reportWidth();
  };
  const applyStoredWidth = () => {
    const storedWidth = getStoredWidth();
    if (storedWidth === null) return reportWidth();
    applyWidth(storedWidth);
  };
  applyStoredWidth();
  const sizeObserver = new ResizeObserver(() => {
    if (resizer.dataset.dragging === 'true') return;
    if (reservePx === undefined) return reportWidth();
    applyStoredWidth();
  });
  if (reservePx !== undefined) sizeObserver.observe(widthHost);
  sizeObserver.observe(column);

  return { applyWidth, restoreDefault, readAppliedWidth: () => appliedWidthPx };
}

export function wireColumnResizer(options: ColumnResizerOptions): void {
  const { resizer, column, keyStepPx, setStoredWidth, growsLeftward } = options;
  const { applyWidth, restoreDefault, readAppliedWidth } = observeColumnWidth(options);
  const growthDirection = growsLeftward ? -1 : 1;
  let dragStartX = 0;
  let dragStartWidth = 0;
  let wasAutomatic = false;
  resizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    wasAutomatic = readAppliedWidth() === null;
    dragStartX = event.clientX;
    dragStartWidth = column.getBoundingClientRect().width;
    resizer.setPointerCapture(event.pointerId);
    resizer.dataset.dragging = 'true';
    event.preventDefault();
  });
  resizer.addEventListener('pointermove', (event) => {
    if (!resizer.hasPointerCapture(event.pointerId)) return;
    applyWidth(dragStartWidth + growthDirection * (event.clientX - dragStartX));
  });
  const releaseDrag = (event: PointerEvent) => {
    resizer.releasePointerCapture(event.pointerId);
    delete resizer.dataset.dragging;
  };
  resizer.addEventListener('pointerup', (event) => {
    if (!resizer.hasPointerCapture(event.pointerId)) return;
    releaseDrag(event);
    setStoredWidth(applyWidth(dragStartWidth + growthDirection * (event.clientX - dragStartX)));
  });
  resizer.addEventListener('pointercancel', (event) => {
    if (!resizer.hasPointerCapture(event.pointerId)) return;
    releaseDrag(event);
    if (wasAutomatic) return restoreDefault();
    applyWidth(dragStartWidth);
  });
  resizer.addEventListener('dblclick', () => {
    restoreDefault();
    setStoredWidth(null);
  });
  resizer.addEventListener('keydown', (event) => {
    const delta = keyboardWidthDelta(event.key, keyStepPx);
    if (delta === null) return;
    event.preventDefault();
    const width = applyWidth((readAppliedWidth() ?? column.getBoundingClientRect().width) + growthDirection * delta);
    if (width !== null) setStoredWidth(width);
  });
}
