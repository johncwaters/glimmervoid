import type { HandSighting, Pose } from './gesture-types.ts';

const STRAIGHT_FINGER_REACH = 1.45;
const FOLDED_FINGER_REACH = 1.1;
const TUCKED_THUMB_REACH = 0.75;
const RAISED_COSINE = 0.5;

const WRIST = 0;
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

function poseFrom(world: readonly HandPoint[]): Pose | null {
  const palmCentre = midpointOf(world[WRIST], world[MIDDLE_KNUCKLE]);
  const palmWidth = distanceBetween(world[INDEX_KNUCKLE], world[PINKY_KNUCKLE]);
  const bends = [INDEX_TIP, MIDDLE_TIP, RING_TIP, PINKY_TIP].map((tip) => bendFrom(distanceBetween(world[tip], palmCentre) / palmWidth));
  const [index, middle, ring, pinky] = bends;
  const straightCount = bends.filter((bend) => bend === 'straight').length;
  const foldedCount = bends.filter((bend) => bend === 'folded').length;
  if (foldedCount >= 3 && straightCount === 0) {
    const thumbReach = distanceBetween(world[THUMB_TIP], world[INDEX_TIP]) / palmWidth;
    return thumbReach < TUCKED_THUMB_REACH ? 'fist' : null;
  }
  if (index !== 'straight') return null;
  if (straightCount === 1) return foldedCount >= 2 ? 'point' : null;
  if (middle !== 'straight') return null;
  if (straightCount >= 3) return 'palm';
  return ring === 'folded' || pinky === 'folded' ? 'victory' : null;
}

export function readHandShape({ screen, world, frameWidth, frameHeight }: HandPoints): HandSighting {
  const inPixels = screen.map(({ x, y }): HandPoint => ({ x: x * frameWidth, y: y * frameHeight, z: 0 }));
  const wrist = inPixels[WRIST];
  const middleTip = inPixels[MIDDLE_TIP];
  const palmCentre = midpointOf(wrist, inPixels[MIDDLE_KNUCKLE]);
  return {
    pose: poseFrom(world),
    isRaised: wrist.y - middleTip.y >= RAISED_COSINE * distanceBetween(wrist, middleTip),
    x: palmCentre.x,
    y: palmCentre.y,
    palmWidth: Math.max(distanceBetween(inPixels[INDEX_KNUCKLE], inPixels[PINKY_KNUCKLE]), distanceBetween(wrist, inPixels[MIDDLE_KNUCKLE])),
  };
}
