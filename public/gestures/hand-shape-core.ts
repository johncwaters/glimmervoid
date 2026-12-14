import type { FingerBend, HandMeasures, HandSighting, Pose } from './gesture-types.ts';

const STRAIGHT_FINGER_REACH = 1.45;
const FOLDED_FINGER_REACH = 1.1;
const FIST_THUMB_GAP = 0.75;
export const PINCH_CLOSED_GAP = 0.3;
export const PINCH_OPEN_GAP = 0.4;
const PALM_LENGTH_PER_WIDTH = 1.45;
const PINCHING_INDEX_REACH = 0.9;
const SPREAD_THUMB_REACH = 1.35;
const MAX_HAND_UNIT_OF_FRAME = 0.1;
const RAISED_COSINE = 0.5;
const SIDEWAYS_COSINE = 0.7;
const OUTSTRETCHED_THUMB_REACH = 1.25;
const CLEARLY_OUTSTRETCHED_THUMB_REACH = 1.5;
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

function measureHand(world: readonly HandPoint[], inPixels: readonly HandPoint[], handSizeInPixels: number): HandMeasures {
  const palmCentre = midpointOf(world[WRIST], world[MIDDLE_KNUCKLE]);
  const palmLength = distanceBetween(world[WRIST], world[MIDDLE_KNUCKLE]);
  const palmWidth = Math.max(distanceBetween(world[INDEX_KNUCKLE], world[PINKY_KNUCKLE]), palmLength / PALM_LENGTH_PER_WIDTH);
  const reachOf = (tip: number) => distanceBetween(world[tip], palmCentre) / palmWidth;
  const fingerReaches = [INDEX_TIP, MIDDLE_TIP, RING_TIP, PINKY_TIP].map(reachOf);
  return {
    bends: fingerReaches.map(bendFrom),
    fingerReaches,
    thumbReach: reachOf(THUMB_TIP),
    fistThumbGap: distanceBetween(world[THUMB_TIP], world[INDEX_TIP]) / palmWidth,
    fingertipGap: distanceBetween(inPixels[THUMB_TIP], inPixels[INDEX_TIP]) / handSizeInPixels,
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

function poseFrom({ bends, fingerReaches: [indexReach], thumbReach, fistThumbGap, fingertipGap }: HandMeasures, inPixels: readonly HandPoint[]): Pose | null {
  const [index, , , pinky] = bends;
  const straightCount = bends.filter((bend) => bend === 'straight').length;
  const foldedCount = bends.filter((bend) => bend === 'folded').length;
  if (fingertipGap < PINCH_CLOSED_GAP && indexReach >= PINCHING_INDEX_REACH) return 'pinch';
  if (pinky === 'straight' && straightCount === 1 && thumbReach > SPREAD_THUMB_REACH) return 'phone';
  if (straightCount === 0 && bends.at(-1) === 'folded' && thumbReach > CLEARLY_OUTSTRETCHED_THUMB_REACH) return thumbPoseOf(inPixels);
  if (foldedCount >= 3 && straightCount === 0 && fistThumbGap < FIST_THUMB_GAP) return 'fist';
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
  const palmWidth = Math.max(distanceBetween(inPixels[INDEX_KNUCKLE], inPixels[PINKY_KNUCKLE]), distanceBetween(wrist, inPixels[MIDDLE_KNUCKLE]));
  const measures = measureHand(world, inPixels, palmWidth);
  return {
    measures,
    points: inPixels.map(({ x, y }) => ({ x, y })),
    pose: poseFrom(measures, inPixels),
    areThumbAndIndexApart: measures.fingertipGap > PINCH_OPEN_GAP,
    isRaised: wrist.y - middleTip.y >= RAISED_COSINE * distanceBetween(wrist, middleTip),
    x: palmCentre.x,
    y: palmCentre.y,
    palmWidth,
    handUnit: Math.min(palmWidth, MAX_HAND_UNIT_OF_FRAME * frameHeight),
  };
}
