export interface StripFrame {
  width: number;
  height: number;
  scaleMaxPct: number;
}

export interface StripLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

type StripTextAnchor = 'start' | 'middle' | 'end';

export interface StripText {
  x: number;
  y: number;
  text: string;
  anchor: StripTextAnchor;
}

export interface ChartStripGeometry {
  width: number;
  height: number;
  paper: { x: number; y: number; width: number; height: number };
  holes?: readonly { cx: number; cy: number }[];
  minorLines?: readonly StripLine[];
  majorLines?: readonly StripLine[];
  axisLabels?: readonly StripText[];
  dayLabels?: readonly StripText[];
  valueLabels?: readonly StripText[];
  limitLine?: StripLine;
  inkPath: string;
  pacePath?: string;
  outLine?: StripLine;
  outLabel?: StripText;
  carriage?: StripLine;
  penPath?: string;
}

export interface PlotBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const MINOR_LINES_PER_MAJOR = 4;
const SPROCKET_SPACING_PX = 24;
const STRIP_TEXT_MAX_SCALE = 1.4;

function roundedCoordinate(value: number): number {
  return Math.round(value * 100) / 100;
}

function clampShare(share: number): number {
  return Math.min(Math.max(share, 0), 1);
}

export function plotScales(box: PlotBox, scaleMax: number): { xOf: (share: number) => number; yOf: (value: number) => number } {
  return {
    xOf: (share) => roundedCoordinate(box.left + clampShare(share) * (box.right - box.left)),
    yOf: (value) => roundedCoordinate(box.bottom - clampShare(value / scaleMax) * (box.bottom - box.top)),
  };
}

export function pathThrough(points: readonly (readonly [number, number])[]): string {
  return points.map(([x, y], pointIndex) => `${pointIndex === 0 ? 'M' : 'L'} ${roundedCoordinate(x)} ${roundedCoordinate(y)}`).join(' ');
}

export function sprocketHoles(box: PlotBox, holeY: number): { cx: number; cy: number }[] {
  const holes: { cx: number; cy: number }[] = [];
  for (let holeX = box.left + 10; holeX < box.right; holeX += SPROCKET_SPACING_PX) holes.push({ cx: holeX, cy: holeY });
  return holes;
}

export function verticalGrid(box: PlotBox, divisionCount: number): { minorLines: StripLine[]; majorLines: StripLine[] } {
  const minorLines: StripLine[] = [];
  const majorLines: StripLine[] = [];
  for (let division = 0; division <= divisionCount; division += 1) {
    const gridX = roundedCoordinate(box.left + (division / divisionCount) * (box.right - box.left));
    const line = { x1: gridX, y1: box.top, x2: gridX, y2: box.bottom };
    if (division % MINOR_LINES_PER_MAJOR === 0) {
      majorLines.push(line);
      continue;
    }
    minorLines.push(line);
  }
  return { minorLines, majorLines };
}

export function penMarkPath(penX: number, penY: number, size: number): string {
  return `M ${roundedCoordinate(penX)} ${roundedCoordinate(penY)} l ${size} ${-size / 2} l 0 ${size} z`;
}

export function stripTextScaleOf(drawnWidth: number, shownWidthPx: number): number {
  if (shownWidthPx <= 0) return 1;
  return Math.min(drawnWidth / shownWidthPx, STRIP_TEXT_MAX_SCALE);
}
