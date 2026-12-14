import type { HandSighting, Pose } from './gesture-types.ts';

const STRAIGHT_FINGER_REACH = 1.45;
const FOLDED_FINGER_REACH = 1.1;
const FIST_THUMB_GAP = 0.75;
const PINCH_CLOSED_GAP = 0.5;
const PINCH_OPEN_GAP = 0.65;
const PINCHING_INDEX_REACH = 0.9;
const SPREAD_THUMB_REACH = 1.35;
const MAX_HAND_UNIT_OF_FRAME = 0.1;
const RAISED_COSINE = 0.5;
const SIDEWAYS_COSINE = 0.7;
const OUTSTRETCHED_THUMB_REACH = 1.25;
const UPRIGHT_COSINE = 0.8;

const WRIST = 0;
const THUMB_KNUCKLE = 2;
const THUMB_TIP = 4;
const INDEX_KNUCKLE = 5;
const INDEX_TIP = 8;
const MIDDLE_KNUCKLE = 9;
const MIDDLE_TIP = 12;
const RING_TIP = 16;
const PINKY_KNUCKLE = 17;
const PINKY_TIP = 20;

interface HandPoint {
  x: number;
  y: number;
  z: number;
}

interface HandPoints {
  screen: readonly HandPoint[];
  world: readonly HandPoint[];
  frameWidth: number;
  frameHeight: number;
}

type FingerBend = 'straight' | 'folded' | 'unsure';

function distanceBetween(first: HandPoint, second: HandPoint): number {
  return Math.hypot(first.x - second.x, first.y - second.y, first.z - second.z);
}

function midpointOf(first: HandPoint, second: HandPoint): HandPoint {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2, z: (first.z + second.z) / 2 };
}

function bendFrom(reach: number): FingerBend {
  if (reach > STRAIGHT_FINGER_REACH) return 'straight';
  return reach < FOLDED_FINGER_REACH ? 'folded' : 'unsure';
}

interface HandMeasures {
  bends: readonly FingerBend[];
  indexReach: number;
  thumbReach: number;
  thumbIndexGap: number;
}

function measureHand(world: readonly HandPoint[]): HandMeasures {
  const palmCentre = midpointOf(world[WRIST], world[MIDDLE_KNUCKLE]);
  const palmWidth = distanceBetween(world[INDEX_KNUCKLE], world[PINKY_KNUCKLE]);
  const reachOf = (tip: number) => distanceBetween(world[tip], palmCentre) / palmWidth;
  return {
    bends: [INDEX_TIP, MIDDLE_TIP, RING_TIP, PINKY_TIP].map((tip) => bendFrom(reachOf(tip))),
    indexReach: reachOf(INDEX_TIP),
    thumbReach: reachOf(THUMB_TIP),
    thumbIndexGap: distanceBetween(world[THUMB_TIP], world[INDEX_TIP]) / palmWidth,
  };
}

function isIndexPointingRight(inPixels: readonly HandPoint[]): boolean {
  const knuckle = inPixels[INDEX_KNUCKLE];
  const tip = inPixels[INDEX_TIP];
  const operatorsRightward = knuckle.x - tip.x;
  return operatorsRightward >= SIDEWAYS_COSINE * distanceBetween(knuckle, tip);
}

function thumbPoseOf(inPixels: readonly HandPoint[]): Pose | null {
  const knuckle = inPixels[THUMB_KNUCKLE];
  const tip = inPixels[THUMB_TIP];
  const upward = knuckle.y - tip.y;
  if (Math.abs(upward) < UPRIGHT_COSINE * distanceBetween(knuckle, tip)) return null;
  return upward > 0 ? 'thumb-up' : 'thumb-down';
}

function poseFrom({ bends, indexReach, thumbReach, thumbIndexGap }: HandMeasures, inPixels: readonly HandPoint[]): Pose | null {
  const [index, , , pinky] = bends;
  const straightCount = bends.filter((bend) => bend === 'straight').length;
  const foldedCount = bends.filter((bend) => bend === 'folded').length;
  if (thumbIndexGap < PINCH_CLOSED_GAP && indexReach >= PINCHING_INDEX_REACH) return 'pinch';
  if (pinky === 'straight' && straightCount === 1 && thumbReach > SPREAD_THUMB_REACH) return 'phone';
  if (foldedCount >= 3 && straightCount === 0 && thumbIndexGap < FIST_THUMB_GAP) return 'fist';
  if (foldedCount === bends.length && thumbReach > OUTSTRETCHED_THUMB_REACH) return thumbPoseOf(inPixels);
  if (index !== 'straight') return null;
  if (straightCount === 1) return foldedCount >= 2 && isIndexPointingRight(inPixels) ? 'point-right' : null;
  return straightCount >= 3 ? 'palm' : null;
}

export function readHandShape({ screen, world, frameWidth, frameHeight }: HandPoints): HandSighting {
  const inPixels = screen.map(({ x, y }): HandPoint => ({ x: x * frameWidth, y: y * frameHeight, z: 0 }));
  const wrist = inPixels[WRIST];
  const middleTip = inPixels[MIDDLE_TIP];
  const palmCentre = midpointOf(wrist, inPixels[MIDDLE_KNUCKLE]);
  const measures = measureHand(world);
  const palmWidth = Math.max(distanceBetween(inPixels[INDEX_KNUCKLE], inPixels[PINKY_KNUCKLE]), distanceBetween(wrist, inPixels[MIDDLE_KNUCKLE]));
  return {
    pose: poseFrom(measures, inPixels),
    areThumbAndIndexApart: measures.thumbIndexGap > PINCH_OPEN_GAP,
    isRaised: wrist.y - middleTip.y >= RAISED_COSINE * distanceBetween(wrist, middleTip),
    x: palmCentre.x,
    y: palmCentre.y,
    palmWidth,
    handUnit: Math.min(palmWidth, MAX_HAND_UNIT_OF_FRAME * frameHeight),
  };
}
