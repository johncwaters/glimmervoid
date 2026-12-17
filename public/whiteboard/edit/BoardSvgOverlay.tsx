import type { SnapGuide } from '../board-snap-core.ts';

export function createInkDraftLine(): SVGPolylineElement {
  return (<polyline class="wb-ink-draft" />) as SVGPolylineElement;
}

export function createEraserTrailLine(): SVGPolylineElement {
  return (<polyline class="wb-eraser-trail" />) as SVGPolylineElement;
}

export function createMarqueeOutline(): SVGRectElement {
  return (<rect class="wb-wire-line wb-dashed wb-wire-draft" />) as SVGRectElement;
}

export function createSnapGuideLine(guide: SnapGuide): SVGLineElement {
  const x1 = String(guide.axis === 'x' ? guide.at : guide.from);
  const y1 = String(guide.axis === 'x' ? guide.from : guide.at);
  const x2 = String(guide.axis === 'x' ? guide.at : guide.to);
  const y2 = String(guide.axis === 'x' ? guide.to : guide.at);
  return (<line class="wb-snap-guide" x1={x1} y1={y1} x2={x2} y2={y2} />) as SVGLineElement;
}
