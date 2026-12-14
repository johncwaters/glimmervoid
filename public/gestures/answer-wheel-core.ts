import type { TrackedPoint } from './grip-core.ts';
import type { HandSighting, TerminalQuestion, WaitingPrompt } from './gesture-types.ts';

const REACH_HAND_UNITS = 2;
const CENTRE_REACH = 0.4;
const STAY_IN_CENTRE_REACH = 0.3;
const OPENING_DRIFT_REACH = 0.35;
const STAY_PAST_EDGE_DEGREES = 8;
const FIRST_WEDGE_START_DEGREES = -90;

const WEDGE_OUTER_RADIUS = 92;
const WEDGE_INNER_RADIUS = 58;
const WEDGE_OUTER_GAP_DEGREES = 1.2;
const WEDGE_INNER_GAP_DEGREES = 1.9;
const LEANED_WEDGE_SHIFT = 5;
const HAND_REACH_RADIUS = 30;
const LABEL_REACH = 86;
const CENTRED_LABEL_REACH = 40;
const MAX_LABELS_AT_THEIR_WEDGE = 3;
const VOICE_LABEL = 'Answer by voice';

interface Lean {
  x: number;
  y: number;
}

export interface WheelAim {
  origin: Lean;
  lean: Lean;
  leanedIndex: number | null;
  heldIndex: number | null;
}

interface WheelChoice {
  label: string;
  path: string;
  shift: Lean;
  side: 'left' | 'right';
  labelOffset: number;
  labelGrows: 'down' | 'up' | 'both';
  look: 'plain' | 'leaned' | 'held';
}

export interface AnswerWheelView {
  question: string;
  choices: readonly WheelChoice[];
  hand: Lean;
  isHolding: boolean;
  foot: string;
}

export function questionOf(prompt: WaitingPrompt | null): TerminalQuestion | null {
  return prompt !== null && prompt !== 'by-hand' && prompt.kind === 'question' ? prompt : null;
}

export function isVoiceChoice({ options }: TerminalQuestion, index: number): boolean {
  return index === options.length;
}

function choiceCountOf({ options }: TerminalQuestion): number {
  return options.length + 1;
}

function middleDegreesOf(index: number, choiceCount: number): number {
  return FIRST_WEDGE_START_DEGREES + (index + 0.5) * 360 / choiceCount;
}

function wedgeLeanedOn({ x, y }: Lean, choiceCount: number, leanedIndex: number | null): number | null {
  if (Math.hypot(x, y) < (leanedIndex === null ? CENTRE_REACH : STAY_IN_CENTRE_REACH)) return null;
  const wedgeDegrees = 360 / choiceCount;
  const degrees = Math.atan2(y, x) * 180 / Math.PI;
  if (leanedIndex !== null) {
    const degreesFromMiddle = Math.abs((degrees - middleDegreesOf(leanedIndex, choiceCount) + 900) % 360 - 180);
    if (degreesFromMiddle <= wedgeDegrees / 2 + STAY_PAST_EDGE_DEGREES) return leanedIndex;
  }
  return Math.floor((degrees - FIRST_WEDGE_START_DEGREES + 360) % 360 / wedgeDegrees);
}

export function wheelAround({ x, y }: TrackedPoint): WheelAim {
  return { origin: { x, y }, lean: { x: 0, y: 0 }, leanedIndex: null, heldIndex: null };
}

function reachPxOf({ handUnit }: HandSighting): number {
  return handUnit * REACH_HAND_UNITS;
}

export function leanWheel(wheel: WheelAim, question: TerminalQuestion, hand: HandSighting, place: TrackedPoint): WheelAim {
  const reachPx = reachPxOf(hand);
  const rawLean = { x: (wheel.origin.x - place.x) / reachPx, y: (place.y - wheel.origin.y) / reachPx };
  const overreach = Math.max(Math.hypot(rawLean.x, rawLean.y), 1);
  const lean = { x: rawLean.x / overreach, y: rawLean.y / overreach };
  const origin = { x: place.x + lean.x * reachPx, y: place.y - lean.y * reachPx };
  return { ...wheel, origin, lean, leanedIndex: wedgeLeanedOn(lean, choiceCountOf(question), wheel.leanedIndex) };
}

export function holdWheel(wheel: WheelAim, hand: HandSighting, place: TrackedPoint): WheelAim {
  const reachPx = reachPxOf(hand);
  return { ...wheel, origin: { x: place.x + wheel.lean.x * reachPx, y: place.y - wheel.lean.y * reachPx }, heldIndex: wheel.leanedIndex };
}

export function openOverWheel(wheel: WheelAim, question: TerminalQuestion, hand: HandSighting, place: TrackedPoint): WheelAim {
  const opened = leanWheel(wheel, question, hand, place);
  return Math.hypot(opened.lean.x - wheel.lean.x, opened.lean.y - wheel.lean.y) <= OPENING_DRIFT_REACH ? wheel : opened;
}

function pointAt(radius: number, degrees: number): Lean {
  const radians = degrees * Math.PI / 180;
  return { x: Number((radius * Math.cos(radians)).toFixed(2)), y: Number((radius * Math.sin(radians)).toFixed(2)) };
}

function wedgePathOf(index: number, choiceCount: number): string {
  const fromDegrees = FIRST_WEDGE_START_DEGREES + index * 360 / choiceCount;
  const toDegrees = fromDegrees + 360 / choiceCount;
  const corner = (radius: number, degrees: number) => {
    const { x, y } = pointAt(radius, degrees);
    return `${x} ${y}`;
  };
  return `M${corner(WEDGE_OUTER_RADIUS, fromDegrees + WEDGE_OUTER_GAP_DEGREES)} A${WEDGE_OUTER_RADIUS} ${WEDGE_OUTER_RADIUS} 0 0 1 ${corner(WEDGE_OUTER_RADIUS, toDegrees - WEDGE_OUTER_GAP_DEGREES)} L${corner(WEDGE_INNER_RADIUS, toDegrees - WEDGE_INNER_GAP_DEGREES)} A${WEDGE_INNER_RADIUS} ${WEDGE_INNER_RADIUS} 0 0 0 ${corner(WEDGE_INNER_RADIUS, fromDegrees + WEDGE_INNER_GAP_DEGREES)} Z`;
}

function sideOf(index: number, choiceCount: number): 'left' | 'right' {
  return pointAt(1, middleDegreesOf(index, choiceCount)).x < 0 ? 'left' : 'right';
}

function labelOffsetOf(index: number, choiceCount: number): number {
  const heightOf = (wedge: number) => pointAt(LABEL_REACH, middleDegreesOf(wedge, choiceCount)).y;
  const heightsOnSide = Array.from({ length: choiceCount }, (_, wedge) => wedge)
    .filter((wedge) => sideOf(wedge, choiceCount) === sideOf(index, choiceCount))
    .map(heightOf)
    .toSorted((upper, lower) => upper - lower);
  if (heightsOnSide.length <= MAX_LABELS_AT_THEIR_WEDGE) return heightOf(index);
  return Math.round(LABEL_REACH * (2 * heightsOnSide.indexOf(heightOf(index)) / (heightsOnSide.length - 1) - 1));
}

function labelGrowthAt(labelOffset: number): WheelChoice['labelGrows'] {
  if (Math.abs(labelOffset) < CENTRED_LABEL_REACH) return 'both';
  return labelOffset < 0 ? 'down' : 'up';
}

function footOf({ leanedIndex, heldIndex }: WheelAim, notice: string): string {
  if (heldIndex !== null) return leanedIndex === heldIndex ? 'Let go to answer' : 'Let go to cancel';
  if (leanedIndex !== null) return 'Pinch to take it';
  return notice || 'Lean toward an answer';
}

const UNTOUCHED_WHEEL = wheelAround({ x: 0, y: 0, atMs: 0 });

export function answerWheelViewOf(question: TerminalQuestion, aim: WheelAim | null, notice: string): AnswerWheelView {
  const wheel = aim ?? UNTOUCHED_WHEEL;
  const { leanedIndex, heldIndex, lean } = wheel;
  const choiceCount = choiceCountOf(question);
  const lookOf = (index: number) => {
    if (leanedIndex !== index) return 'plain';
    return heldIndex === index ? 'held' : 'leaned';
  };
  return {
    question: question.question,
    choices: [...question.options, VOICE_LABEL].map((label, index): WheelChoice => {
      const labelOffset = labelOffsetOf(index, choiceCount);
      return {
        label,
        path: wedgePathOf(index, choiceCount),
        shift: pointAt(LEANED_WEDGE_SHIFT, middleDegreesOf(index, choiceCount)),
        side: sideOf(index, choiceCount),
        labelOffset,
        labelGrows: labelGrowthAt(labelOffset),
        look: lookOf(index),
      };
    }),
    hand: { x: Math.round(lean.x * HAND_REACH_RADIUS), y: Math.round(lean.y * HAND_REACH_RADIUS) },
    isHolding: heldIndex !== null,
    foot: footOf(wheel, notice),
  };
}
