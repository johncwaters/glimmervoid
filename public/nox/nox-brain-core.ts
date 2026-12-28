import type { AttentionOwner, SessionState, UnseenOutcome } from '#shared/contracts/session.ts';
import { STATES } from '#shared/states.ts';
import { sessionAttentionTier } from '../attention-core.ts';
import type { CompanionFacing, CompanionNest, CompanionPerch, CompanionPoint, CompanionReaction } from './companion.d.ts';

export const NOX_COMPANION_SCALE = 0.58;
export const NOX_MIN_TOP_PX = 42;
export const NOX_SLEEP_SETTLE_SECONDS = 4;
export const NOX_TICK_INTERVAL_MS = 3_000;
export const NOX_ARRIVAL_FALLBACK_MS = 2_200;

const NOX_ROAM_INTERVAL_MS = 24_000;
const NOX_IDLE_SLEEP_MS = 75_000;
const NOX_BUBBLE_DURATION_MS = 4_800;
const NOX_SHORT_BUBBLE_DURATION_MS = 3_200;
const NOX_MAX_ROAMS_BEFORE_SLEEP = 2;

type NoxPhase = 'nest' | 'attending' | 'celebrating' | 'alerting' | 'roaming' | 'sleeping';
export type NoxBubbleTone = 'neutral' | 'waiting' | 'complete' | 'failed';

export interface BoxBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface NoxSessionLike {
  id: string;
  name: string;
  taskTitle: string | null;
  state: SessionState;
  unseenOutcome: UnseenOutcome | null;
  attentionOwner: AttentionOwner;
}

interface NoxSessionCandidate {
  id: string;
  label: string;
}

interface NoxAttentionDigest {
  waiting: NoxSessionCandidate | null;
  failed: NoxSessionCandidate | null;
  finished: NoxSessionCandidate | null;
  key: string;
}

export interface NoxBrainState {
  phase: NoxPhase;
  isInitialized: boolean;
  lastWaitingId: string | null;
  lastFailedId: string | null;
  lastFinishedId: string | null;
  activeSessionId: string | null;
  lastEventMs: number;
  lastRoamMs: number;
  roamStep: number;
  roamsSinceActivity: number;
  celebrationCount: number;
}

export type NoxCommand =
  | { kind: 'peck-session'; sessionId: string; bubble: string; tone: 'waiting'; durationMs: number }
  | { kind: 'alert-session'; sessionId: string; bubble: string; tone: 'failed'; reaction: CompanionReaction; durationMs: number }
  | { kind: 'celebrate-session'; sessionId: string; bubble: string; tone: 'complete'; reaction: CompanionReaction; durationMs: number }
  | { kind: 'roam-edge'; edgeIndex: number; bubble: string | null; durationMs: number }
  | { kind: 'call-home'; bubble: string | null; tone: 'neutral'; shouldWake: boolean; reaction: CompanionReaction | null; durationMs: number }
  | { kind: 'sleep-at-nest'; bubble: string; tone: 'neutral'; durationMs: number };

type NoxBrainEvent =
  | { kind: 'sessions'; digest: NoxAttentionDigest; nowMs: number }
  | { kind: 'nest-clicked'; nowMs: number }
  | { kind: 'sleep-sync'; isSleeping: boolean; nowMs: number }
  | { kind: 'tick'; nowMs: number };

interface NoxEligibilityInput {
  isEnabled: boolean;
  isPhone: boolean;
  hasReducedMotion: boolean;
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

interface MutableDigestSlots {
  waiting: NoxSessionCandidate | null;
  failed: NoxSessionCandidate | null;
  finished: NoxSessionCandidate | null;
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

function truncateSessionLabel(rawLabel: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) return 'Session';
  if (trimmed.length <= 24) return trimmed;
  return `${trimmed.slice(0, 21)}...`;
}

function candidateFromRecord(record: NoxSessionLike): NoxSessionCandidate {
  const preferredName = record.taskTitle?.trim() || record.name;
  return { id: record.id, label: truncateSessionLabel(preferredName) };
}

function isFailedRecord(record: NoxSessionLike): boolean {
  return record.state === STATES.FAILED || record.unseenOutcome === 'failed';
}

function isFinishedRecord(record: NoxSessionLike): boolean {
  return record.unseenOutcome === 'finished';
}

function recordIntoDigest(slots: MutableDigestSlots, record: NoxSessionLike): boolean {
  if (record.attentionOwner !== 'operator') return false;
  if (!slots.waiting && sessionAttentionTier(record) === 'now') slots.waiting = candidateFromRecord(record);
  if (!slots.failed && isFailedRecord(record)) slots.failed = candidateFromRecord(record);
  if (!slots.finished && isFinishedRecord(record)) slots.finished = candidateFromRecord(record);
  return slots.waiting !== null && slots.failed !== null && slots.finished !== null;
}

export function isNoxEligible({ isEnabled, isPhone, hasReducedMotion }: NoxEligibilityInput): boolean {
  return isEnabled && !isPhone && !hasReducedMotion;
}

export function digestNoxSessions(
  order: readonly string[],
  byId: Readonly<Record<string, NoxSessionLike | undefined>>,
): NoxAttentionDigest {
  const slots: MutableDigestSlots = { waiting: null, failed: null, finished: null };

  for (const sessionId of order) {
    const record = byId[sessionId];
    if (!record) continue;
    if (recordIntoDigest(slots, record)) break;
  }

  return {
    ...slots,
    key: `${slots.waiting?.id ?? ''}|${slots.failed?.id ?? ''}|${slots.finished?.id ?? ''}`,
  };
}

export function createInitialNoxBrain(nowMs: number): NoxBrainState {
  return {
    phase: 'nest',
    isInitialized: false,
    lastWaitingId: null,
    lastFailedId: null,
    lastFinishedId: null,
    activeSessionId: null,
    lastEventMs: nowMs,
    lastRoamMs: nowMs,
    roamStep: 0,
    roamsSinceActivity: 0,
    celebrationCount: 0,
  };
}

function attendWaiting(
  baseState: NoxBrainState,
  candidate: NoxSessionCandidate,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand } {
  return {
    state: {
      ...baseState,
      phase: 'attending',
      activeSessionId: candidate.id,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
    },
    command: {
      kind: 'peck-session',
      sessionId: candidate.id,
      bubble: `${candidate.label} needs you.`,
      tone: 'waiting',
      durationMs: NOX_BUBBLE_DURATION_MS,
    },
  };
}

function alertFailed(
  baseState: NoxBrainState,
  candidate: NoxSessionCandidate,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand } {
  return {
    state: {
      ...baseState,
      phase: 'alerting',
      activeSessionId: candidate.id,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
    },
    command: {
      kind: 'alert-session',
      sessionId: candidate.id,
      bubble: `${candidate.label} hit an error.`,
      tone: 'failed',
      reaction: 'croak',
      durationMs: NOX_BUBBLE_DURATION_MS,
    },
  };
}

function celebrateFinished(
  baseState: NoxBrainState,
  candidate: NoxSessionCandidate,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand } {
  const reaction: CompanionReaction = baseState.celebrationCount % 2 === 0 ? 'ruffle' : 'croak';
  return {
    state: {
      ...baseState,
      phase: 'celebrating',
      activeSessionId: candidate.id,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
      celebrationCount: baseState.celebrationCount + 1,
    },
    command: {
      kind: 'celebrate-session',
      sessionId: candidate.id,
      bubble: `${candidate.label} finished.`,
      tone: 'complete',
      reaction,
      durationMs: NOX_BUBBLE_DURATION_MS,
    },
  };
}

function settleToNest(baseState: NoxBrainState, nowMs: number): { state: NoxBrainState; command: NoxCommand } {
  return {
    state: {
      ...baseState,
      phase: 'nest',
      activeSessionId: null,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
    },
    command: {
      kind: 'call-home',
      bubble: null,
      tone: 'neutral',
      shouldWake: false,
      reaction: null,
      durationMs: 0,
    },
  };
}

function withObservedIds(state: NoxBrainState, digest: NoxAttentionDigest): NoxBrainState {
  return {
    ...state,
    lastWaitingId: digest.waiting?.id ?? null,
    lastFailedId: digest.failed?.id ?? null,
    lastFinishedId: digest.finished?.id ?? null,
  };
}

function stepInitialSessions(
  state: NoxBrainState,
  digest: NoxAttentionDigest,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand | null } {
  const seededState: NoxBrainState = {
    ...withObservedIds(state, digest),
    isInitialized: true,
    lastEventMs: nowMs,
    lastRoamMs: nowMs,
  };
  if (!digest.waiting) return { state: seededState, command: null };
  return attendWaiting(seededState, digest.waiting, nowMs);
}

function stepSessionsEvent(
  state: NoxBrainState,
  digest: NoxAttentionDigest,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand | null } {
  if (!state.isInitialized) return stepInitialSessions(state, digest, nowMs);

  const baseState = withObservedIds(state, digest);
  if (digest.waiting && digest.waiting.id !== state.lastWaitingId) return attendWaiting(baseState, digest.waiting, nowMs);
  if (digest.failed && digest.failed.id !== state.lastFailedId) return alertFailed(baseState, digest.failed, nowMs);
  if (digest.finished && digest.finished.id !== state.lastFinishedId) return celebrateFinished(baseState, digest.finished, nowMs);
  if (state.phase === 'attending' && !digest.waiting) return settleToNest(baseState, nowMs);
  return { state: baseState, command: null };
}

function stepNestClicked(state: NoxBrainState, nowMs: number): { state: NoxBrainState; command: NoxCommand } {
  const wasSleeping = state.phase === 'sleeping';
  return {
    state: {
      ...state,
      phase: 'nest',
      activeSessionId: null,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
    },
    command: {
      kind: 'call-home',
      bubble: wasSleeping ? 'Awake and watching.' : 'Back at the nest.',
      tone: 'neutral',
      shouldWake: wasSleeping,
      reaction: wasSleeping ? 'ruffle' : null,
      durationMs: NOX_SHORT_BUBBLE_DURATION_MS,
    },
  };
}

function stepTick(state: NoxBrainState, nowMs: number): { state: NoxBrainState; command: NoxCommand | null } {
  if (state.phase === 'sleeping') return { state, command: null };

  if (nowMs - state.lastEventMs >= NOX_IDLE_SLEEP_MS) {
    return {
      state: {
        ...state,
        phase: 'sleeping',
        activeSessionId: null,
      },
      command: {
        kind: 'sleep-at-nest',
        bubble: 'Heading back to the nest.',
        tone: 'neutral',
        durationMs: NOX_SHORT_BUBBLE_DURATION_MS,
      },
    };
  }

  const canRoam =
    state.phase !== 'attending' &&
    state.roamsSinceActivity < NOX_MAX_ROAMS_BEFORE_SLEEP &&
    nowMs - state.lastRoamMs >= NOX_ROAM_INTERVAL_MS;
  if (!canRoam) return { state, command: null };

  return {
    state: {
      ...state,
      phase: 'roaming',
      activeSessionId: null,
      lastRoamMs: nowMs,
      roamStep: state.roamStep + 1,
      roamsSinceActivity: state.roamsSinceActivity + 1,
    },
    command: {
      kind: 'roam-edge',
      edgeIndex: state.roamStep,
      bubble: null,
      durationMs: 0,
    },
  };
}

function stepSleepSync(
  state: NoxBrainState,
  isSleeping: boolean,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand | null } {
  if (isSleeping) {
    if (state.phase === 'sleeping') return { state, command: null };
    return {
      state: { ...state, phase: 'sleeping', activeSessionId: null },
      command: null,
    };
  }
  if (state.phase !== 'sleeping') return { state, command: null };
  return {
    state: { ...state, phase: 'nest', lastEventMs: nowMs, lastRoamMs: nowMs },
    command: null,
  };
}

export function stepNoxBrain(
  state: NoxBrainState,
  event: NoxBrainEvent,
): { state: NoxBrainState; command: NoxCommand | null } {
  if (event.kind === 'sessions') return stepSessionsEvent(state, event.digest, event.nowMs);
  if (event.kind === 'nest-clicked') return stepNestClicked(state, event.nowMs);
  if (event.kind === 'sleep-sync') return stepSleepSync(state, event.isSleeping, event.nowMs);
  return stepTick(state, event.nowMs);
}

export function computeNestTarget(bounds: BoxBounds | null, viewportWidth: number): CompanionNest {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return { x: clampNumber(180, 24, Math.max(24, viewportWidth - 24)), y: 46, facing: 'right' };
  }
  return {
    x: clampNumber(bounds.left + bounds.width * 0.5, 24, Math.max(24, viewportWidth - 24)),
    y: Math.max(46, bounds.bottom - 4),
    facing: 'right',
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
