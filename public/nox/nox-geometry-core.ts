import type { CompanionAnchor, CompanionFacing, CompanionNest, CompanionPerch, CompanionPoint } from './companion.d.ts';

export const NOX_COMPANION_SCALE = 0.58;
export const NOX_STAGE_TOP_BLEED_PX = 64;
export const NOX_MIN_TOP_PX = 20;

const NOX_STAGE_LEFT_BLEED_PX = 64;
const NOX_NEST_SCALE_EXPANDED = 0.5;
const NOX_NEST_SCALE_COLLAPSED = 0.42;
const NOX_SCALE_INNER_RADIUS_PX = 16;
const NOX_SCALE_OUTER_RADIUS_PX = 120;
const NOX_SCALE_SMOOTH_RATE = 10;
const NOX_FLIGHT_MIN_DISTANCE_PX = 220;
const NOX_FLIGHT_MEANDER_SPEED_PX = 273;
const NOX_FLIGHT_GLIDE_SPEED_PX = 390;
const NOX_FLIGHT_TAKEOFF_LEAD_PX = 215;
const NOX_FLIGHT_AIR_LEAD_PX = 48;
const NOX_SPEED_CURVE_FLOOR = 0.68;
const NOX_SPEED_CURVE_SWELL = 0.48;
const NOX_SPEED_CURVE_SURGE = 0.08;
const NOX_SPEED_GRAVITY_DIVE = 0.65;
const NOX_SPEED_GRAVITY_CLIMB = 0.24;
const NOX_SPEED_MIN_PX = 175;
const NOX_SPEED_MAX_PX = 680;
const NOX_HOP_STRIDES_PX = [72, 108, 86, 122] as const;
const NOX_HOP_MIN_DISTANCE_PX = 48;
const NOX_HOP_MAX_DISTANCE_PX = 165;
const NOX_HOP_NEST_CLEARANCE_PX = 80;
const NOX_HOP_MAX_VERTICAL_DRIFT_PX = 24;

export type NoxFlightStyle = 'meander' | 'glide';

export interface NoxRafterPerch extends CompanionPerch {
  minX: number;
  maxX: number;
}

export interface NoxFlightPath {
  start: CompanionPoint;
  end: CompanionPerch;
  control: CompanionPoint;
  normal: CompanionPoint;
  wobblePx: number;
  estimatedLengthPx: number;
  speedPxPerSec: number;
}

export interface BoxBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface BubbleLayoutInput {
  head: CompanionPoint;
  viewportWidth: number;
  viewportHeight: number;
  bubbleWidth: number;
  bubbleHeight: number;
}

interface SafeEdgeInput {
  railRight: number;
  mainTop: number;
  viewportWidth: number;
  viewportHeight: number;
}

interface RafterPerchInput extends SafeEdgeInput {
  rafterBounds: readonly BoxBounds[];
  nest: CompanionNest;
}

interface HopTargetInput {
  currentFeet: CompanionPoint;
  rafters: readonly NoxRafterPerch[];
  nest: CompanionNest;
  hopIndex: number;
  viewportWidth: number;
}

interface FlightPathInput {
  start: CompanionPoint;
  end: CompanionPerch;
  style: NoxFlightStyle;
  variant: number;
  viewportWidth: number;
  viewportHeight: number;
}

interface CurveControlInput {
  start: CompanionPoint;
  end: CompanionPerch;
  normal: CompanionPoint;
  arcPx: number;
  variant: number;
  viewportWidth: number;
  viewportHeight: number;
}

function clampNumber(value: number, minimum: number, maximum: number): number {
  if (maximum <= minimum) return minimum;
  return Math.max(minimum, Math.min(maximum, value));
}

function isBoundsVisible(bounds: BoxBounds | null, viewportWidth: number, viewportHeight: number): bounds is BoxBounds {
  if (!bounds) return false;
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  return bounds.bottom > 0 && bounds.top < viewportHeight && bounds.right > 0 && bounds.left < viewportWidth;
}

function isInsidePaddedViewport(point: CompanionPoint, viewportWidth: number, viewportHeight: number): boolean {
  return point.x >= 64 && point.x <= viewportWidth - 64 && point.y >= 72 && point.y <= viewportHeight - 56;
}

function preferredCurveSign(isNearHorizontal: boolean, normalY: number, variant: number): 1 | -1 {
  if (isNearHorizontal) return normalY >= 0 ? 1 : -1;
  return variant % 2 === 0 ? 1 : -1;
}

function pickCurveControl({
  start,
  end,
  normal,
  arcPx,
  variant,
  viewportWidth,
  viewportHeight,
}: CurveControlInput): { control: CompanionPoint; sideSign: 1 | -1 } {
  const midX = (start.x + end.x) * 0.5;
  const midY = (start.y + end.y) * 0.5;
  const chord = Math.hypot(end.x - start.x, end.y - start.y);
  const isNearHorizontal = chord > 0 && Math.abs(end.y - start.y) < chord * 0.45;
  const preferredSign = preferredCurveSign(isNearHorizontal, normal.y, variant);
  const oppositeSign: 1 | -1 = preferredSign === 1 ? -1 : 1;
  const primary = { x: midX + normal.x * arcPx * preferredSign, y: midY + normal.y * arcPx * preferredSign };
  const alternate = { x: midX + normal.x * arcPx * oppositeSign, y: midY + normal.y * arcPx * oppositeSign };
  const shouldFlip =
    !isInsidePaddedViewport(primary, viewportWidth, viewportHeight) &&
    isInsidePaddedViewport(alternate, viewportWidth, viewportHeight);
  const chosen = shouldFlip ? alternate : primary;
  return {
    sideSign: shouldFlip ? oppositeSign : preferredSign,
    control: {
      x: clampNumber(chosen.x, 48, Math.max(48, viewportWidth - 48)),
      y: clampNumber(chosen.y, 56, Math.max(56, viewportHeight - 40)),
    },
  };
}

export function computeNestTarget(bounds: BoxBounds | null, viewportWidth: number): CompanionNest {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return { x: clampNumber(180, 24, Math.max(24, viewportWidth - 24)), y: 28, facing: 'right' };
  }
  const hollowInset = Math.max(6, Math.round(bounds.height * 0.26));
  return {
    x: clampNumber(bounds.left + bounds.width * 0.5, 24, Math.max(24, viewportWidth - 24)),
    y: Math.max(NOX_MIN_TOP_PX, bounds.bottom - hollowInset),
    facing: 'right',
  };
}

export function toStagePoint(point: CompanionPoint): CompanionPoint {
  return { x: point.x + NOX_STAGE_LEFT_BLEED_PX, y: point.y + NOX_STAGE_TOP_BLEED_PX };
}

export function toStageNest(nest: CompanionNest): CompanionNest {
  return { ...nest, x: nest.x + NOX_STAGE_LEFT_BLEED_PX, y: nest.y + NOX_STAGE_TOP_BLEED_PX };
}

export function toStagePerch(perch: CompanionPerch): CompanionPerch {
  return { ...perch, x: perch.x + NOX_STAGE_LEFT_BLEED_PX, y: perch.y + NOX_STAGE_TOP_BLEED_PX };
}

export function toViewportPoint(point: CompanionPoint): CompanionPoint {
  return { x: point.x - NOX_STAGE_LEFT_BLEED_PX, y: point.y - NOX_STAGE_TOP_BLEED_PX };
}

export function computeTargetNestScale(
  feetViewport: CompanionPoint,
  nestViewport: CompanionNest,
  isRailCollapsed: boolean,
): number {
  const nestedScale = isRailCollapsed ? NOX_NEST_SCALE_COLLAPSED : NOX_NEST_SCALE_EXPANDED;
  const distance = Math.hypot(feetViewport.x - nestViewport.x, feetViewport.y - nestViewport.y);
  if (distance <= NOX_SCALE_INNER_RADIUS_PX) return nestedScale;
  if (distance >= NOX_SCALE_OUTER_RADIUS_PX) return 1;
  const progress = (distance - NOX_SCALE_INNER_RADIUS_PX) / (NOX_SCALE_OUTER_RADIUS_PX - NOX_SCALE_INNER_RADIUS_PX);
  const easedProgress = progress * progress * (3 - 2 * progress);
  return nestedScale + (1 - nestedScale) * easedProgress;
}

export function stepNestScale(currentScale: number, targetScale: number, elapsedMs: number): number {
  if (Math.abs(targetScale - currentScale) < 0.002) return targetScale;
  const elapsedSeconds = clampNumber(elapsedMs / 1000, 0, 0.1);
  const blend = 1 - Math.exp(-NOX_SCALE_SMOOTH_RATE * elapsedSeconds);
  return currentScale + (targetScale - currentScale) * blend;
}

export function computeScaledAnchorPoint(
  feetStage: CompanionPoint,
  pointStage: CompanionPoint,
  scale: number,
): CompanionPoint {
  const feetViewport = toViewportPoint(feetStage);
  const pointViewport = toViewportPoint(pointStage);
  return {
    x: feetViewport.x + (pointViewport.x - feetViewport.x) * scale,
    y: feetViewport.y + (pointViewport.y - feetViewport.y) * scale,
  };
}

export function computePokeHitCenter(anchor: CompanionAnchor, scale: number): CompanionPoint {
  const feetViewport = toViewportPoint(anchor.feet);
  const headViewport = computeScaledAnchorPoint(anchor.feet, anchor.head, scale);
  return {
    x: (feetViewport.x + headViewport.x) * 0.5,
    y: (feetViewport.y + headViewport.y) * 0.5,
  };
}

export function createFlightPath({
  start,
  end,
  style,
  variant,
  viewportWidth,
  viewportHeight,
}: FlightPathInput): NoxFlightPath | null {
  const deltaX = end.x - start.x;
  const deltaY = end.y - start.y;
  const chord = Math.hypot(deltaX, deltaY);
  if (chord <= NOX_FLIGHT_MIN_DISTANCE_PX) return null;

  const isMeander = style === 'meander';
  const unitNormal = { x: -deltaY / chord, y: deltaX / chord };
  const arcPx = isMeander ? clampNumber(chord * 0.28, 95, 220) : clampNumber(chord * 0.14, 40, 105);
  const wobblePx = isMeander ? clampNumber(chord * 0.08, 28, 60) : 0;
  const { control, sideSign } = pickCurveControl({
    start,
    end,
    normal: unitNormal,
    arcPx,
    variant,
    viewportWidth,
    viewportHeight,
  });
  const normal = { x: unitNormal.x * sideSign, y: unitNormal.y * sideSign };
  const hullLength = Math.hypot(control.x - start.x, control.y - start.y) + Math.hypot(end.x - control.x, end.y - control.y);
  const estimatedLengthPx = Math.max(chord, (chord + hullLength) * 0.5 + wobblePx * 1.2);
  return {
    start: { ...start },
    end: { ...end },
    control,
    normal,
    wobblePx,
    estimatedLengthPx,
    speedPxPerSec: isMeander ? NOX_FLIGHT_MEANDER_SPEED_PX : NOX_FLIGHT_GLIDE_SPEED_PX,
  };
}

function sampleFlightPath(
  path: NoxFlightPath,
  progress: number,
  viewportWidth: number,
  viewportHeight: number,
): CompanionPoint {
  if (progress >= 1) return { x: path.end.x, y: path.end.y };
  const clampedProgress = clampNumber(progress, 0, 1);
  const inverse = 1 - clampedProgress;
  const baseX = inverse * inverse * path.start.x + 2 * inverse * clampedProgress * path.control.x + clampedProgress * clampedProgress * path.end.x;
  const baseY = inverse * inverse * path.start.y + 2 * inverse * clampedProgress * path.control.y + clampedProgress * clampedProgress * path.end.y;
  const wobble = Math.sin(clampedProgress * Math.PI * 2) * Math.sin(clampedProgress * Math.PI) * path.wobblePx;
  return {
    x: clampNumber(baseX + path.normal.x * wobble, 40, Math.max(40, viewportWidth - 40)),
    y: clampNumber(baseY + path.normal.y * wobble, NOX_MIN_TOP_PX + 12, Math.max(NOX_MIN_TOP_PX + 12, viewportHeight - 32)),
  };
}

export function computeFlightCarrot(
  path: NoxFlightPath,
  progress: number,
  isCruising: boolean,
  viewportWidth: number,
  viewportHeight: number,
): CompanionPerch {
  const leadPx = isCruising ? NOX_FLIGHT_AIR_LEAD_PX : NOX_FLIGHT_TAKEOFF_LEAD_PX;
  let carrotProgress = Math.min(1, progress + leadPx / Math.max(1, path.estimatedLengthPx));
  let point = sampleFlightPath(path, carrotProgress, viewportWidth, viewportHeight);
  if (!isCruising) {
    while (carrotProgress < 1 && Math.hypot(point.x - path.start.x, point.y - path.start.y) < NOX_FLIGHT_TAKEOFF_LEAD_PX) {
      carrotProgress = Math.min(1, carrotProgress + 0.02);
      point = sampleFlightPath(path, carrotProgress, viewportWidth, viewportHeight);
    }
  }
  return {
    x: point.x,
    y: point.y,
    facing: carrotProgress >= 1 ? path.end.facing : undefined,
  };
}

function flightVerticalSlope(path: NoxFlightPath, clampedProgress: number): number {
  const inverse = 1 - clampedProgress;
  const baseDerivX = 2 * inverse * (path.control.x - path.start.x) + 2 * clampedProgress * (path.end.x - path.control.x);
  const baseDerivY = 2 * inverse * (path.control.y - path.start.y) + 2 * clampedProgress * (path.end.y - path.control.y);
  const wobbleDeriv =
    path.wobblePx === 0
      ? 0
      : (2 * Math.PI * Math.cos(clampedProgress * Math.PI * 2) * Math.sin(clampedProgress * Math.PI) +
          Math.PI * Math.sin(clampedProgress * Math.PI * 2) * Math.cos(clampedProgress * Math.PI)) *
        path.wobblePx;
  const tangentX = baseDerivX + path.normal.x * wobbleDeriv;
  const tangentY = baseDerivY + path.normal.y * wobbleDeriv;
  const tangentMag = Math.hypot(tangentX, tangentY);
  if (tangentMag < 1e-6) return 0;
  return clampNumber(tangentY / tangentMag, -1, 1);
}

function flightSpeedMultiplier(progress: number): number {
  const clamped = clampNumber(progress, 0, 1);
  return (
    NOX_SPEED_CURVE_FLOOR +
    NOX_SPEED_CURVE_SWELL * Math.sin(clamped * Math.PI) +
    NOX_SPEED_CURVE_SURGE * Math.sin(clamped * Math.PI * 2)
  );
}

function computeInstantFlightSpeed(path: NoxFlightPath, progress: number): number {
  const clamped = clampNumber(progress, 0, 1);
  const verticalSlope = flightVerticalSlope(path, clamped);
  const gravityFactor =
    verticalSlope >= 0
      ? 1 + NOX_SPEED_GRAVITY_DIVE * verticalSlope
      : 1 + NOX_SPEED_GRAVITY_CLIMB * verticalSlope;
  return clampNumber(path.speedPxPerSec * flightSpeedMultiplier(clamped) * gravityFactor, NOX_SPEED_MIN_PX, NOX_SPEED_MAX_PX);
}

export function advanceFlightProgress(path: NoxFlightPath, progress: number, elapsedMs: number): number {
  const elapsedSeconds = clampNumber(elapsedMs / 1000, 0, 0.1);
  const currentSpeedPxPerSec = computeInstantFlightSpeed(path, progress);
  return Math.min(1, progress + (currentSpeedPxPerSec * elapsedSeconds) / Math.max(1, path.estimatedLengthPx));
}

export function computeSessionTarget(
  rowBounds: BoxBounds | null,
  bannerBounds: BoxBounds | null,
  nest: CompanionNest,
  viewportWidth: number,
  viewportHeight: number,
): { point: CompanionPoint; facing: CompanionFacing } {
  if (isBoundsVisible(rowBounds, viewportWidth, viewportHeight)) {
    return {
      point: {
        x: clampNumber(rowBounds.right - 14, 36, viewportWidth - 36),
        y: clampNumber(rowBounds.top + 16, 48, viewportHeight - 36),
      },
      facing: 'right',
    };
  }
  if (isBoundsVisible(bannerBounds, viewportWidth, viewportHeight)) {
    return {
      point: {
        x: clampNumber(bannerBounds.right - 16, 36, viewportWidth - 36),
        y: clampNumber(bannerBounds.top + 18, 48, viewportHeight - 36),
      },
      facing: 'right',
    };
  }
  return {
    point: {
      x: clampNumber(nest.x + 68, 36, viewportWidth - 36),
      y: clampNumber(nest.y + 38, 52, viewportHeight - 36),
    },
    facing: 'right',
  };
}

function computeSafeEdgePerches({
  railRight,
  mainTop,
  viewportWidth,
  viewportHeight,
}: SafeEdgeInput): NoxRafterPerch[] {
  const safeRailX = clampNumber(railRight + 16, 72, viewportWidth - 64);
  const safeTopY = clampNumber(mainTop + 54, 52, viewportHeight - 48);
  const safeRightX = clampNumber(viewportWidth - 72, 120, viewportWidth - 48);
  const safeBottomY = clampNumber(viewportHeight - 28, 96, viewportHeight - 20);
  const spanMinX = Math.min(safeRailX, safeRightX);
  const spanMaxX = Math.max(safeRailX, safeRightX);
  return [
    { x: safeRailX, y: safeTopY, facing: 'right', minX: spanMinX, maxX: spanMaxX },
    { x: safeRightX, y: safeTopY, facing: 'left', minX: spanMinX, maxX: spanMaxX },
    { x: safeRightX, y: safeBottomY, facing: 'left', minX: spanMinX, maxX: spanMaxX },
  ];
}

function perchForRafter(
  bounds: BoxBounds,
  railRight: number,
  viewportWidth: number,
  viewportHeight: number,
): NoxRafterPerch | null {
  if (!isBoundsVisible(bounds, viewportWidth, viewportHeight)) return null;
  const visibleLeft = Math.max(0, bounds.left);
  const visibleRight = Math.min(viewportWidth, bounds.right);
  if (visibleRight - visibleLeft < 110 || bounds.height < 16 || bounds.bottom < 24) return null;
  const maxSafeX = Math.max(56, viewportWidth - 56);
  const isSidebarRafter = visibleRight <= railRight + 24;
  const edgeInset = isSidebarRafter ? 26 : 48;
  const minX = clampNumber(visibleLeft + edgeInset, 56, maxSafeX);
  const maxX = clampNumber(visibleRight - edgeInset, minX, maxSafeX);
  const perchX = isSidebarRafter
    ? clampNumber(visibleRight - 26, minX, maxX)
    : clampNumber(visibleRight - 76, minX, maxX);
  const perchY = clampNumber(bounds.bottom, 52, viewportHeight - 32);
  return { x: perchX, y: perchY, facing: isSidebarRafter ? 'right' : 'left', minX, maxX };
}

function isDistinctPerch(candidate: CompanionPerch, existing: readonly CompanionPerch[], nest: CompanionNest): boolean {
  if (Math.hypot(candidate.x - nest.x, candidate.y - nest.y) < 90) return false;
  return existing.every((other) => Math.hypot(candidate.x - other.x, candidate.y - other.y) >= 80);
}

export function computeRafterPerches({
  rafterBounds,
  nest,
  railRight,
  mainTop,
  viewportWidth,
  viewportHeight,
}: RafterPerchInput): NoxRafterPerch[] {
  const perches: NoxRafterPerch[] = [];
  for (const bounds of rafterBounds) {
    const candidate = perchForRafter(bounds, railRight, viewportWidth, viewportHeight);
    if (!candidate || !isDistinctPerch(candidate, perches, nest)) continue;
    perches.push(candidate);
  }
  if (perches.length >= 2) return perches;
  for (const fallback of computeSafeEdgePerches({ railRight, mainTop, viewportWidth, viewportHeight })) {
    if (isDistinctPerch(fallback, perches, nest)) perches.push(fallback);
  }
  return perches;
}

export function computeHopTarget({ currentFeet, rafters, nest, hopIndex, viewportWidth }: HopTargetInput): CompanionPerch | null {
  const rafter = rafters.find(
    (candidate) =>
      Math.abs(candidate.y - currentFeet.y) <= NOX_HOP_MAX_VERTICAL_DRIFT_PX &&
      currentFeet.x >= candidate.minX - NOX_HOP_MAX_VERTICAL_DRIFT_PX &&
      currentFeet.x <= candidate.maxX + NOX_HOP_MAX_VERTICAL_DRIFT_PX,
  );
  if (!rafter) return null;
  const maxSafeX = Math.max(56, viewportWidth - 56);
  const minX = clampNumber(rafter.minX, 56, maxSafeX);
  const maxX = clampNumber(rafter.maxX, minX, maxSafeX);
  if (maxX - minX < NOX_HOP_MIN_DISTANCE_PX) return null;

  const stride = NOX_HOP_STRIDES_PX[Math.abs(hopIndex) % NOX_HOP_STRIDES_PX.length] ?? 86;
  const preferredDir: 1 | -1 = hopIndex % 2 === 0 ? -1 : 1;
  const directions: readonly (1 | -1)[] = [preferredDir, preferredDir === 1 ? -1 : 1];

  for (const dir of directions) {
    const targetX = clampNumber(currentFeet.x + dir * stride, minX, maxX);
    const horizontalDistance = Math.abs(targetX - currentFeet.x);
    const totalDistance = Math.hypot(targetX - currentFeet.x, rafter.y - currentFeet.y);
    if (horizontalDistance < NOX_HOP_MIN_DISTANCE_PX || totalDistance > NOX_HOP_MAX_DISTANCE_PX) continue;
    if (Math.hypot(targetX - nest.x, rafter.y - nest.y) < NOX_HOP_NEST_CLEARANCE_PX) continue;
    return { x: targetX, y: rafter.y, facing: targetX >= currentFeet.x ? 'right' : 'left' };
  }
  return null;
}

export function computeBubblePosition({
  head,
  viewportWidth,
  viewportHeight,
  bubbleWidth,
  bubbleHeight,
}: BubbleLayoutInput): CompanionPoint {
  const aboveTop = head.y - bubbleHeight - 12;
  const rawTop = aboveTop < 8 ? head.y + 18 : aboveTop;
  const isNearLeftEdge = head.x < 240;
  const rawLeft = isNearLeftEdge ? head.x + 26 : head.x - bubbleWidth * 0.5;
  return {
    x: Math.round(clampNumber(rawLeft, 10, Math.max(10, viewportWidth - bubbleWidth - 10))),
    y: Math.round(clampNumber(rawTop, 8, Math.max(8, viewportHeight - bubbleHeight - 8))),
  };
}
