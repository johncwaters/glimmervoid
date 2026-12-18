import type { HandSighting } from './gesture-types.ts';

const HAND_UNITS_PER_ROW = 0.8;
const EXACT_REACH_HAND_UNITS = 1;
const ROWS_PER_SQUARED_FAR_REACH = 3;
const TURN_BACK_HAND_UNITS = 0.25;
const STEADY_PLACE_COUNT = 3;
const OPENING_DRIFT_MS = 200;

export interface ListRoom {
  above: number;
  below: number;
}

export interface TrackedPoint {
  x: number;
  y: number;
  atMs: number;
}

interface EnteredRow {
  row: number;
  atMs: number;
}

export interface Grip {
  anchorY: number;
  anchorRow: number;
  farthestY: number;
  handUnit: number;
  y: number;
  framesHeld: number;
  openedAtMs: number | null;
  row: number;
  lean: number;
  recentRows: readonly EnteredRow[];
}

interface GripMove {
  grip: Grip;
  step: number;
}

export function gripFrom({ handUnit }: HandSighting, place: TrackedPoint): Grip {
  return { anchorY: place.y, anchorRow: 0, farthestY: place.y, handUnit, y: place.y, framesHeld: STEADY_PLACE_COUNT, openedAtMs: null, row: 0, lean: 0, recentRows: [{ row: 0, atMs: place.atMs }] };
}

function rowsReached(distanceInHandUnits: number): number {
  const reach = Math.abs(distanceInHandUnits);
  const farReach = Math.max(reach - EXACT_REACH_HAND_UNITS, 0);
  return Math.sign(distanceInHandUnits) * (reach / HAND_UNITS_PER_ROW + ROWS_PER_SQUARED_FAR_REACH * farReach ** 2);
}

function startExactFrom(grip: Grip, anchorY: number, anchorRow: number): Grip {
  return { ...grip, anchorY, anchorRow, farthestY: anchorY };
}

function isBackFromFarthest({ anchorY, farthestY }: Grip, { y }: TrackedPoint): boolean {
  return (farthestY - y) * Math.sign(farthestY - anchorY) > 0;
}

function yPastFarthest(grip: Grip, place: TrackedPoint): number {
  return isBackFromFarthest(grip, place) ? grip.farthestY : place.y;
}

function afterTurningBack(grip: Grip, place: TrackedPoint): Grip {
  if (!isBackFromFarthest(grip, place)) return { ...grip, farthestY: place.y };
  const hasTurnedBack = Math.abs(place.y - grip.farthestY) > TURN_BACK_HAND_UNITS * grip.handUnit;
  return hasTurnedBack ? { ...startExactFrom(grip, grip.farthestY, grip.row), farthestY: place.y } : grip;
}

function middleOf(values: readonly number[]): number {
  return values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)];
}

export function withLatestPlace(places: readonly TrackedPoint[], latest: TrackedPoint): readonly TrackedPoint[] {
  return [...places.slice(1 - STEADY_PLACE_COUNT), latest];
}

export function steadyPlaceOf(places: readonly TrackedPoint[]): TrackedPoint | null {
  const latest = places.at(-1);
  if (!latest || places.length < STEADY_PLACE_COUNT) return null;
  return { x: middleOf(places.map(({ x }) => x)), y: middleOf(places.map(({ y }) => y)), atMs: latest.atMs };
}

function holdRowsAt(grip: Grip, { y }: TrackedPoint): Grip {
  const shiftY = y - grip.y;
  return { ...grip, anchorY: grip.anchorY + shiftY, farthestY: grip.farthestY + shiftY, y, openedAtMs: null };
}

export function noteOpening(grip: Grip, atMs: number): Grip {
  return { ...grip, openedAtMs: grip.openedAtMs ?? atMs };
}

export function keepHolding(grip: Grip, places: readonly TrackedPoint[], room: ListRoom, wasHeldLastFrame: boolean): GripMove {
  const steadyPlace = steadyPlaceOf(places);
  const framesHeld = wasHeldLastFrame ? grip.framesHeld + 1 : 1;
  const held = { ...grip, framesHeld };
  if (framesHeld < STEADY_PLACE_COUNT || !steadyPlace) return { grip: held, step: 0 };
  if (framesHeld === STEADY_PLACE_COUNT) return { grip: holdRowsAt(held, steadyPlace), step: 0 };
  const shift = steadyPlace.y - grip.y;
  if (Math.abs(shift) > grip.handUnit && places.some(({ y }) => (y - grip.y) * Math.sign(shift) <= grip.handUnit)) {
    return { grip: held, step: 0 };
  }
  return moveGrip(held, steadyPlace, room);
}

function rowFor(position: number, row: number): number {
  if (position - row >= 1) return Math.floor(position);
  return row - position >= 1 ? Math.ceil(position) : row;
}

function rowsSince(recentRows: readonly EnteredRow[], sinceMs: number): readonly EnteredRow[] {
  const lastSettledIndex = recentRows.findLastIndex(({ atMs }) => atMs <= sinceMs);
  return recentRows.slice(Math.max(lastSettledIndex, 0));
}

function moveGrip(grip: Grip, place: TrackedPoint, { above, below }: ListRoom): GripMove {
  const aimed = afterTurningBack(grip, place);
  const reached = aimed.anchorRow + rowsReached((yPastFarthest(aimed, place) - aimed.anchorY) / aimed.handUnit);
  const position = Math.min(Math.max(reached, grip.row - above), grip.row + below);
  const row = rowFor(position, grip.row);
  const recentRows = rowsSince(grip.recentRows, place.atMs - OPENING_DRIFT_MS);
  return {
    grip: {
      ...(position === reached ? aimed : startExactFrom(aimed, place.y, position)),
      y: place.y,
      row,
      lean: position - row,
      recentRows: row === grip.row ? recentRows : [...recentRows, { row, atMs: place.atMs }],
    },
    step: row - grip.row,
  };
}

export function stepBackToSettledRow({ recentRows, row, openedAtMs }: Grip): number {
  if (openedAtMs === null) return 0;
  const [settled] = rowsSince(recentRows, openedAtMs - OPENING_DRIFT_MS);
  return (settled?.row ?? row) - row;
}

interface Press {
  atMs: number;
  y: number;
  isConfirmed: boolean;
}

export interface RowSelection {
  originY: number;
  row: number;
  press: Press | null;
}

export function selectRow(selection: RowSelection | null, hand: HandSighting, place: TrackedPoint, room: ListRoom): RowSelection {
  if (!selection) return { originY: place.y, row: 0, press: null };
  const reach = (place.y - selection.originY) / hand.handUnit;
  const step = rowFor(rowsReached(reach), selection.row);
  return { ...selection, row: Math.max(-room.above, Math.min(room.below, step)), press: null };
}
