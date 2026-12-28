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

function clampNumber(value: number, minimum: number, maximum: number): number {
  if (maximum <= minimum) return minimum;
  return Math.max(minimum, Math.min(maximum, value));
}

function isBoundsVisible(bounds: BoxBounds | null, viewportWidth: number, viewportHeight: number): bounds is BoxBounds {
  if (!bounds) return false;
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  return bounds.bottom > 0 && bounds.top < viewportHeight && bounds.right > 0 && bounds.left < viewportWidth;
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

export function computeScaledHeadPoint(anchor: CompanionAnchor, scale: number): CompanionPoint {
  const feetViewport = toViewportPoint(anchor.feet);
  const headViewport = toViewportPoint(anchor.head);
  return {
    x: feetViewport.x + (headViewport.x - feetViewport.x) * scale,
    y: feetViewport.y + (headViewport.y - feetViewport.y) * scale,
  };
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
      x: clampNumber(nest.x + 24, 36, viewportWidth - 36),
      y: clampNumber(nest.y + 18, 52, viewportHeight - 36),
    },
    facing: 'right',
  };
}

export function computeSafeEdgePerches({
  railRight,
  mainTop,
  viewportWidth,
  viewportHeight,
}: SafeEdgeInput): CompanionPerch[] {
  const safeRailX = clampNumber(railRight + 16, 72, viewportWidth - 64);
  const safeTopY = clampNumber(mainTop + 54, 52, viewportHeight - 48);
  const safeRightX = clampNumber(viewportWidth - 72, 120, viewportWidth - 48);
  const safeBottomY = clampNumber(viewportHeight - 28, 96, viewportHeight - 20);
  return [
    { x: safeRailX, y: safeTopY, facing: 'right' },
    { x: safeRightX, y: safeTopY, facing: 'left' },
    { x: safeRightX, y: safeBottomY, facing: 'left' },
  ];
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
