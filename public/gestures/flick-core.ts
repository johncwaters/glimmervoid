export interface SizedPoint {
  x: number;
  y: number;
  atMs: number;
  palmWidth: number;
}

const FLICK_MAX_MS = 250;
const MIN_TRAVEL = 1.5;
const SPEED_SPAN_MS = 100;
const STILL_PALM_WIDTHS_PER_SECOND = 1.5;
const MIN_PEAK_SPEED = 6;
const STILL_BEFORE_MS = 150;
const SLOWEST_FRAME_MS = 100;
export const FLICK_TRAIL_MS = FLICK_MAX_MS + STILL_BEFORE_MS + 2 * SLOWEST_FRAME_MS;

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

function hasFlickTravel(start: SizedPoint, end: SizedPoint): boolean {
  const travelX = (end.x - start.x) / end.palmWidth;
  const travelY = (end.y - start.y) / end.palmWidth;
  const travel = Math.hypot(travelX, travelY);
  return travel >= MIN_TRAVEL && -travelY / travel >= 0.8;
}

export function isUpFlick(trail: readonly SizedPoint[]): boolean {
  const latest = trail.at(-1);
  const startIndex = lastStillIndexOf(trail, STILL_BEFORE_MS);
  if (!latest || startIndex < 0) return false;
  const start = trail[startIndex];
  const previous = trail.at(-2);
  if (!previous || !hasFlickTravel(start, previous) || !hasFlickTravel(start, latest)) return false;
  const strokeMs = previous.atMs - trail[startIndex + 1].atMs;
  if (strokeMs > FLICK_MAX_MS) return false;
  return peakSpeedOf(trail.slice(startIndex, -1)) >= MIN_PEAK_SPEED;
}
