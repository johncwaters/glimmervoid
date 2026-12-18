export type FlickDirection = 'right' | 'left' | 'up';

export interface SizedPoint {
  x: number;
  y: number;
  atMs: number;
  palmWidth: number;
  wasLostWhileStill: boolean;
}

interface FlickRule {
  direction: FlickDirection;
  axisX: number;
  axisY: number;
  travelPalmWidths: number;
  peakPalmWidthsPerSecond: number;
  minCosine: number;
  stillBeforeMs: number;
  mustStop: boolean;
}

const FLICK_MAX_MS = 250;
const STOP_WITHIN_MS = 150;
const SPEED_SPAN_MS = 100;
const STILL_PALM_WIDTHS_PER_SECOND = 1.5;
const STOPPED_PALM_WIDTHS_PER_SECOND = 2;
const LONGEST_STILL_BEFORE_MS = 150;
const SLOWEST_FRAME_MS = 100;
export const FLICK_TRAIL_MS = FLICK_MAX_MS + STOP_WITHIN_MS + LONGEST_STILL_BEFORE_MS + 2 * SLOWEST_FRAME_MS;

const FLICK_RULES: readonly FlickRule[] = [
  { direction: 'right', axisX: -1, axisY: 0, travelPalmWidths: 1.5, peakPalmWidthsPerSecond: 6, minCosine: 0.8, stillBeforeMs: 100, mustStop: false },
  { direction: 'up', axisX: 0, axisY: -1, travelPalmWidths: 1.5, peakPalmWidthsPerSecond: 6, minCosine: 0.8, stillBeforeMs: LONGEST_STILL_BEFORE_MS, mustStop: false },
  { direction: 'left', axisX: 1, axisY: 0, travelPalmWidths: 2, peakPalmWidthsPerSecond: 7, minCosine: 0.85, stillBeforeMs: LONGEST_STILL_BEFORE_MS, mustStop: true },
];

function speedBetween(from: SizedPoint, to: SizedPoint): number {
  const elapsedSeconds = (to.atMs - from.atMs) / 1000;
  if (elapsedSeconds <= 0) return 0;
  return Math.hypot(to.x - from.x, to.y - from.y) / to.palmWidth / elapsedSeconds;
}

export function palmSpeedOf(trail: readonly SizedPoint[]): number {
  const latest = trail.at(-1);
  const before = trail.at(-2);
  return latest && before ? speedBetween(before, latest) : 0;
}

function isStillThrough(trail: readonly SizedPoint[], endIndex: number, stillMs: number, allowShorter = false): boolean {
  const end = trail[endIndex];
  const start = trail.findLastIndex((point) => end.atMs - point.atMs >= stillMs);
  if (start < 0 && !allowShorter) return false;
  const firstIndex = Math.max(0, start);
  const elapsedSeconds = (end.atMs - trail[firstIndex].atMs) / 1000;
  const radius = end.palmWidth * STILL_PALM_WIDTHS_PER_SECOND * elapsedSeconds;
  for (let i = firstIndex; i < endIndex; i++) {
    if (Math.hypot(trail[i].x - end.x, trail[i].y - end.y) >= radius) return false;
  }
  return true;
}

export function isPalmStill(trail: readonly SizedPoint[]): boolean {
  return trail.length > 0 && isStillThrough(trail, trail.length - 1, SPEED_SPAN_MS, true);
}

function lastStillIndexOf(trail: readonly SizedPoint[], stillMs: number): number {
  for (let index = trail.length - 2; index >= 0; index -= 1) {
    if (isStillThrough(trail, index, stillMs)) return index;
  }
  return -1;
}

function peakSpeedOf(stroke: readonly SizedPoint[]): number {
  return stroke.reduce((peak, point, index) => {
    const spanStart = stroke.slice(0, index).find((earlier) => point.atMs - earlier.atMs <= SPEED_SPAN_MS) ?? stroke[index - 1];
    return spanStart ? Math.max(peak, speedBetween(spanStart, point)) : peak;
  }, 0);
}

function isAlongAxis(start: SizedPoint, end: SizedPoint, rule: FlickRule): boolean {
  const travelX = end.x - start.x;
  const travelY = end.y - start.y;
  return travelX * rule.axisX + travelY * rule.axisY >= rule.minCosine * Math.hypot(travelX, travelY);
}

function hasFlickTravel(start: SizedPoint, end: SizedPoint, rule: FlickRule): boolean {
  return Math.hypot(end.x - start.x, end.y - start.y) / end.palmWidth >= rule.travelPalmWidths && isAlongAxis(start, end, rule);
}

function matchesRule(trail: readonly SizedPoint[], rule: FlickRule): boolean {
  const latest = trail.at(-1);
  const startIndex = lastStillIndexOf(trail, rule.stillBeforeMs);
  if (!latest || startIndex < 0) return false;
  const start = trail[startIndex];
  const previous = trail.at(-2);
  if (!previous || !hasFlickTravel(start, previous, rule) || !hasFlickTravel(start, latest, rule)) return false;
  const firstMoving = trail[startIndex + 1];
  const lossIndex = trail.findLastIndex((point) => point.wasLostWhileStill);
  const isStrokeStartUnseen = lossIndex > startIndex;
  if (isStrokeStartUnseen && (lossIndex !== startIndex + 1 || !isAlongAxis(firstMoving, previous, rule))) return false;
  const strokeStartedAtMs = isStrokeStartUnseen ? Math.min(start.atMs + SLOWEST_FRAME_MS, firstMoving.atMs) : firstMoving.atMs;
  if (previous.atMs - strokeStartedAtMs > FLICK_MAX_MS + (rule.mustStop ? STOP_WITHIN_MS : 0)) return false;
  const seenStroke = trail.slice(isStrokeStartUnseen ? lossIndex : startIndex, -1);
  if (peakSpeedOf(seenStroke) < rule.peakPalmWidthsPerSecond) return false;
  return !rule.mustStop || palmSpeedOf(trail) < STOPPED_PALM_WIDTHS_PER_SECOND;
}

export function flickOf(trail: readonly SizedPoint[]): FlickDirection | null {
  return FLICK_RULES.find((rule) => matchesRule(trail, rule))?.direction ?? null;
}
