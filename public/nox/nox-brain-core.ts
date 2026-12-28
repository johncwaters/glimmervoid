import type { AttentionOwner, SessionState, UnseenOutcome } from '#shared/contracts/session.ts';
import { STATES } from '#shared/states.ts';
import { sessionAttentionTier } from '../attention-core.ts';
import type { CompanionReaction } from './companion.d.ts';

export const NOX_SLEEP_SETTLE_SECONDS = 4;
export const NOX_TICK_INTERVAL_MS = 3_000;
export const NOX_ARRIVAL_FALLBACK_MS = 2_200;

const NOX_ROAM_INTERVAL_MS = 24_000;
const NOX_IDLE_SLEEP_MS = 75_000;
const NOX_BUBBLE_DURATION_MS = 4_800;
const NOX_SHORT_BUBBLE_DURATION_MS = 3_200;
const NOX_MAX_ROAMS_BEFORE_SLEEP = 2;

const WAITING_LINES: readonly string[] = [
  'This one wants a verdict.',
  'Tap, tap. Your turn here.',
  'Holding for your call.',
  'Stopped talking to itself.',
  'Waiting on you over here.',
  'Pecking until you look.',
  'Staring at a blinking cursor.',
  'Needs a ruling from the perch.',
  'Pausing for executive approval.',
  'Your move over here.',
  'Parked and looking at you.',
  'Quietly judging the wait time.',
  'Held up for a second opinion.',
  'A question landed on this branch.',
  'Knock, knock. Input required.',
  'Sitting here with a raised brow.',
  'Will not budge without your say.',
  'Caught a snag. Needs a nod.',
  'Waiting on the tall one.',
];

const FAILED_LINES: readonly string[] = [
  'Bad omen over here.',
  'This one went sideways.',
  'Dropped the shiny thing.',
  'Something is smoking.',
  'Hit a wall over there.',
  'Feathers everywhere on this one.',
  'That branch just snapped.',
  'Rough landing. Come look.',
  'Not my fault. Probably.',
  'Tripped over a loose wire.',
  'Red light on this perch.',
  'Spilled the whole nest.',
  'Crashed into the glass.',
  'This one needs a bandage.',
  'Dark cloud over that tab.',
  'Alarm bells. Worth a glance.',
  'Well, that bent a wing.',
];

const FINISHED_LINES: readonly string[] = [
  'Stuck the landing.',
  'Brought back a shiny.',
  'Wrapped up clean.',
  'That one earned a pebble.',
  'One less fire to watch.',
  'Neat work. Zero loose twigs.',
  'All feathers accounted for.',
  'Shipped it without a squawk.',
  'Tied off and perched.',
  'Clean sweep over here.',
  'Delivered straight to the nest.',
  'Smells like green checks.',
  'Done and dusted.',
  'Another shiny for the hoard.',
  'Landed right on the mark.',
  'Folded wings. Job done.',
  'Checked off. Moving along.',
];

const WAKE_LINES: readonly string[] = [
  'I was resting my eyes.',
  'Awake. Mostly.',
  'Up, up. Who broke what?',
  'Five more minutes... fine.',
  'Eyes open. Feathers ruffled.',
  'On watch. Never doubted me.',
  'Was dreaming of shiny diffs.',
  'Barely blinked. What now?',
  'Wings up. Ready to judge.',
  'Just preening. I saw everything.',
  'Back online. Coffee optional.',
  'Stretching a wing. Talk to me.',
  'Awake and mildly opinionated.',
  'Reporting from the top branch.',
  'Fine, fine. No more naps.',
];

const CALL_HOME_LINES: readonly string[] = [
  'Back to the twigs.',
  'Nest check. Still mine.',
  'Fine. Returning to base.',
  'Claiming the good branch.',
  'Caw. Status report filed.',
  'Home perch looks intact.',
  'Checking the shiny stash.',
  'Right back where I belong.',
  'Patrol complete. Mostly.',
  'Good view from up here.',
  'Settling back into the corner.',
  'Still the best seat in the house.',
  'Counting twigs. All present.',
  'Touchdown on home turf.',
  'Alright, alright. I am here.',
  'High ground reclaimed.',
];

const SLEEP_LINES: readonly string[] = [
  'Tucking wings. Call if it burns.',
  'Quiet shift. Going to roost.',
  'Back to the nest for a nap.',
  'Roosting. Keep the build green.',
  'Nothing moving. Closing one eye.',
  'Wake me when something breaks.',
  'Heading home to fold wings.',
  'Low-power perch mode.',
  'All quiet. Claiming the nest.',
  'Resting beak until further notice.',
  'Going dark in the top corner.',
  'Time for a short roost.',
  'Tucking in. Ping if needed.',
  'Off duty until a bell rings.',
];

type NoxPhase = 'nest' | 'attending' | 'celebrating' | 'alerting' | 'roaming' | 'sleeping';
export type NoxBubbleTone = 'neutral' | 'waiting' | 'complete' | 'failed';

interface NoxSessionLike {
  id: string;
  state: SessionState;
  unseenOutcome: UnseenOutcome | null;
  attentionOwner: AttentionOwner;
}

interface NoxAttentionDigest {
  waitingId: string | null;
  failedId: string | null;
  finishedId: string | null;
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
  lineCursor: number;
}

export type NoxCommand =
  | { kind: 'peck-session'; sessionId: string; bubble: string; tone: 'waiting'; durationMs: number }
  | { kind: 'alert-session'; sessionId: string; bubble: string; tone: 'failed'; reaction: CompanionReaction; durationMs: number }
  | { kind: 'celebrate-session'; sessionId: string; bubble: string; tone: 'complete'; reaction: CompanionReaction; durationMs: number }
  | { kind: 'roam-edge'; edgeIndex: number }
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

interface MutableDigestSlots {
  waitingId: string | null;
  failedId: string | null;
  finishedId: string | null;
}

function pickLine(lines: readonly string[], cursor: number): string {
  return lines[cursor % lines.length] ?? '';
}

function isFailedRecord(record: NoxSessionLike): boolean {
  return record.state === STATES.FAILED || record.unseenOutcome === 'failed';
}

function isFinishedRecord(record: NoxSessionLike): boolean {
  return record.unseenOutcome === 'finished';
}

function recordIntoDigest(slots: MutableDigestSlots, record: NoxSessionLike): boolean {
  if (record.attentionOwner !== 'operator') return false;
  if (!slots.waitingId && sessionAttentionTier(record) === 'now') slots.waitingId = record.id;
  if (!slots.failedId && isFailedRecord(record)) slots.failedId = record.id;
  if (!slots.finishedId && isFinishedRecord(record)) slots.finishedId = record.id;
  return slots.waitingId !== null && slots.failedId !== null && slots.finishedId !== null;
}

export function isNoxEligible({ isEnabled, isPhone, hasReducedMotion }: NoxEligibilityInput): boolean {
  return isEnabled && !isPhone && !hasReducedMotion;
}

export function digestNoxSessions(
  order: readonly string[],
  byId: Readonly<Record<string, NoxSessionLike | undefined>>,
): NoxAttentionDigest {
  const slots: MutableDigestSlots = { waitingId: null, failedId: null, finishedId: null };

  for (const sessionId of order) {
    const record = byId[sessionId];
    if (!record) continue;
    if (recordIntoDigest(slots, record)) break;
  }

  return {
    ...slots,
    key: `${slots.waitingId ?? ''}|${slots.failedId ?? ''}|${slots.finishedId ?? ''}`,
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
    lineCursor: 0,
  };
}

function attendWaiting(
  baseState: NoxBrainState,
  sessionId: string,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand } {
  return {
    state: {
      ...baseState,
      phase: 'attending',
      activeSessionId: sessionId,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
      lineCursor: baseState.lineCursor + 1,
    },
    command: {
      kind: 'peck-session',
      sessionId,
      bubble: pickLine(WAITING_LINES, baseState.lineCursor),
      tone: 'waiting',
      durationMs: NOX_BUBBLE_DURATION_MS,
    },
  };
}

function alertFailed(
  baseState: NoxBrainState,
  sessionId: string,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand } {
  return {
    state: {
      ...baseState,
      phase: 'alerting',
      activeSessionId: sessionId,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
      lineCursor: baseState.lineCursor + 1,
    },
    command: {
      kind: 'alert-session',
      sessionId,
      bubble: pickLine(FAILED_LINES, baseState.lineCursor),
      tone: 'failed',
      reaction: 'croak',
      durationMs: NOX_BUBBLE_DURATION_MS,
    },
  };
}

function celebrateFinished(
  baseState: NoxBrainState,
  sessionId: string,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand } {
  const reaction: CompanionReaction = baseState.celebrationCount % 2 === 0 ? 'ruffle' : 'croak';
  return {
    state: {
      ...baseState,
      phase: 'celebrating',
      activeSessionId: sessionId,
      lastEventMs: nowMs,
      lastRoamMs: nowMs,
      roamsSinceActivity: 0,
      celebrationCount: baseState.celebrationCount + 1,
      lineCursor: baseState.lineCursor + 1,
    },
    command: {
      kind: 'celebrate-session',
      sessionId,
      bubble: pickLine(FINISHED_LINES, baseState.lineCursor),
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
    lastWaitingId: digest.waitingId,
    lastFailedId: digest.failedId,
    lastFinishedId: digest.finishedId,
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
  if (!digest.waitingId) return { state: seededState, command: null };
  return attendWaiting(seededState, digest.waitingId, nowMs);
}

function stepSessionsEvent(
  state: NoxBrainState,
  digest: NoxAttentionDigest,
  nowMs: number,
): { state: NoxBrainState; command: NoxCommand | null } {
  if (!state.isInitialized) return stepInitialSessions(state, digest, nowMs);

  const baseState = withObservedIds(state, digest);
  if (digest.waitingId && digest.waitingId !== state.lastWaitingId) return attendWaiting(baseState, digest.waitingId, nowMs);
  if (digest.failedId && digest.failedId !== state.lastFailedId) return alertFailed(baseState, digest.failedId, nowMs);
  if (digest.finishedId && digest.finishedId !== state.lastFinishedId) return celebrateFinished(baseState, digest.finishedId, nowMs);
  if (state.phase === 'attending' && !digest.waitingId) return settleToNest(baseState, nowMs);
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
      lineCursor: state.lineCursor + 1,
    },
    command: {
      kind: 'call-home',
      bubble: pickLine(wasSleeping ? WAKE_LINES : CALL_HOME_LINES, state.lineCursor),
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
        lineCursor: state.lineCursor + 1,
      },
      command: {
        kind: 'sleep-at-nest',
        bubble: pickLine(SLEEP_LINES, state.lineCursor),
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
