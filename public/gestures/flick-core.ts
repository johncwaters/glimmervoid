export type FlickDirection = 'right' | 'left' | 'up';

export interface SizedPoint {
  x: number;
  y: number;
  atMs: number;
  palmWidth: number;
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

function isStillThrough(trail: readonly SizedPoint[], endIndex: number, stillMs: number): boolean {
  const end = trail[endIndex];
  const firstIndex = trail.findIndex((point) => end.atMs - point.atMs <= stillMs);
  if (firstIndex <= 0 || end.atMs - trail[firstIndex - 1].atMs < stillMs) return false;
  return trail.slice(firstIndex - 1, endIndex + 1).every((point, index, stretch) => index === 0 || speedBetween(stretch[index - 1], point) < STILL_PALM_WIDTHS_PER_SECOND);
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

function matchesRule(trail: readonly SizedPoint[], rule: FlickRule): boolean {
  const latest = trail.at(-1);
  const startIndex = lastStillIndexOf(trail, rule.stillBeforeMs);
  if (!latest || startIndex < 0) return false;
  const start = trail[startIndex];
  const strokeMs = latest.atMs - trail[startIndex + 1].atMs;
  if (strokeMs > FLICK_MAX_MS + (rule.mustStop ? STOP_WITHIN_MS : 0)) return false;
  const travelX = (latest.x - start.x) / latest.palmWidth;
  const travelY = (latest.y - start.y) / latest.palmWidth;
  const travel = Math.hypot(travelX, travelY);
  if (travel < rule.travelPalmWidths || (travelX * rule.axisX + travelY * rule.axisY) / travel < rule.minCosine) return false;
  if (peakSpeedOf(trail.slice(startIndex)) < rule.peakPalmWidthsPerSecond) return false;
  return !rule.mustStop || palmSpeedOf(trail) < STOPPED_PALM_WIDTHS_PER_SECOND;
}

export function flickOf(trail: readonly SizedPoint[]): FlickDirection | null {
  return FLICK_RULES.find((rule) => matchesRule(trail, rule))?.direction ?? null;
}
