import type { AttentionOwner, SessionState, UnseenOutcome } from '#shared/contracts/session.ts';
import { STATES } from '#shared/states.ts';
import { sessionAttentionTier } from '../attention-core.ts';
import type { CompanionReaction } from './companion.d.ts';
import { pickNoxLine } from './nox-voice-core.ts';

export const NOX_SLEEP_SETTLE_SECONDS = 4;
export const NOX_TICK_INTERVAL_MS = 3_000;
export const NOX_ARRIVAL_FALLBACK_MS = 2_200;
export const NOX_CELEBRATE_HOLD_MS = 1_600;
const NOX_MAX_NEST_SHINIES = 5;

const NOX_ROAM_INTERVAL_MS = 24_000;
const NOX_HOP_INTERVAL_MS = 8_000;
const NOX_IDLE_SLEEP_MS = 75_000;
const NOX_BUBBLE_DURATION_MS = 4_800;
const NOX_SHORT_BUBBLE_DURATION_MS = 3_200;
const NOX_MAX_ROAMS_BEFORE_SLEEP = 2;
const NOX_MAX_HOPS_PER_PERCH = 2;

const CELEBRATION_REACTIONS: readonly CompanionReaction[] = ['barrel', 'ruffle', 'croak'];
const POKE_REACTIONS: readonly CompanionReaction[] = ['croak', 'ruffle'];
const SHINY_TONE_CYCLE: readonly NoxShinyTone[] = ['violet', 'emerald', 'amber', 'cyan', 'rose'];

type NoxStateId =
  | 'perched_nest'
  | 'sleeping'
  | 'patrol'
  | 'attending'
  | 'alerting'
  | 'celebrating'
  | 'carrying_shiny';

export type NoxBubbleTone = 'neutral' | 'waiting' | 'complete' | 'failed';
export type NoxShinyTone = 'violet' | 'emerald' | 'amber' | 'cyan' | 'rose';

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
  stateId: NoxStateId;
  isInitialized: boolean;
  lastWaitingId: string | null;
  lastFailedId: string | null;
  lastFinishedId: string | null;
  activeSessionId: string | null;
  lastEventMs: number;
  lastRoamMs: number;
  lastHopMs: number | null;
  roamStep: number;
  roamsSinceActivity: number;
  hopStep: number;
  hopsOnPerch: number;
  celebrationCount: number;
  pokeCount: number;
  lineCursor: number;
  carriedShiny: NoxShinyTone | null;
  nestShinies: readonly NoxShinyTone[];
}

export type NoxCommand =
  | { kind: 'peck-session'; sessionId: string; bubble: string; tone: 'waiting'; durationMs: number }
  | { kind: 'alert-session'; sessionId: string; bubble: string; tone: 'failed'; reaction: CompanionReaction; durationMs: number }
  | { kind: 'celebrate-session'; sessionId: string; bubble: string; tone: 'complete'; reaction: CompanionReaction; durationMs: number }
  | { kind: 'carry-shiny-home'; shiny: NoxShinyTone }
  | { kind: 'deposit-shiny'; bubble: string; tone: 'complete'; durationMs: number }
  | { kind: 'roam-rafter'; rafterIndex: number }
  | { kind: 'hop-rafter'; hopIndex: number }
  | { kind: 'poke-reaction'; reaction: CompanionReaction; bubble: string; tone: 'neutral'; durationMs: number }
  | { kind: 'call-home'; bubble: string | null; tone: 'neutral'; shouldWake: boolean; reaction: CompanionReaction | null; durationMs: number }
  | { kind: 'sleep-at-nest'; bubble: string; tone: 'neutral'; durationMs: number };

type NoxBrainEvent =
  | { kind: 'sessions'; digest: NoxAttentionDigest; nowMs: number }
  | { kind: 'nest-clicked'; isAtNest: boolean; nowMs: number }
  | { kind: 'direct-poke'; nowMs: number }
  | { kind: 'flight-arrived'; nowMs: number }
  | { kind: 'sleep-sync'; isSleeping: boolean; nowMs: number }
  | { kind: 'tick'; nowMs: number };

interface NoxStepResult {
  state: NoxBrainState;
  command: NoxCommand | null;
}

interface NoxStateHandler {
  onSessions?: (state: NoxBrainState, digest: NoxAttentionDigest, nowMs: number) => NoxStepResult;
  onTick?: (state: NoxBrainState, nowMs: number) => NoxStepResult;
  onNestClicked?: (state: NoxBrainState, isAtNest: boolean, nowMs: number) => NoxStepResult;
  onDirectPoke?: (state: NoxBrainState, nowMs: number) => NoxStepResult;
  onFlightArrived?: (state: NoxBrainState, nowMs: number) => NoxStepResult;
  onSleepSync?: (state: NoxBrainState, isSleeping: boolean, nowMs: number) => NoxStepResult;
}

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

function recordIntoDigest(slots: MutableDigestSlots, record: NoxSessionLike): boolean {
  if (record.attentionOwner !== 'operator') return false;
  if (!slots.waitingId && sessionAttentionTier(record) === 'now') slots.waitingId = record.id;
  if (!slots.failedId && (record.state === STATES.FAILED || record.unseenOutcome === 'failed')) slots.failedId = record.id;
  if (!slots.finishedId && record.unseenOutcome === 'finished') slots.finishedId = record.id;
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
  return { ...slots, key: `${slots.waitingId ?? ''}|${slots.failedId ?? ''}|${slots.finishedId ?? ''}` };
}

export function createInitialNoxBrain(nowMs: number): NoxBrainState {
  return {
    stateId: 'perched_nest',
    isInitialized: false,
    lastWaitingId: null,
    lastFailedId: null,
    lastFinishedId: null,
    activeSessionId: null,
    lastEventMs: nowMs,
    lastRoamMs: nowMs,
    lastHopMs: null,
    roamStep: 0,
    roamsSinceActivity: 0,
    hopStep: 0,
    hopsOnPerch: 0,
    celebrationCount: 0,
    pokeCount: 0,
    lineCursor: 0,
    carriedShiny: null,
    nestShinies: [],
  };
}

function stayPut(state: NoxBrainState): NoxStepResult {
  return { state, command: null };
}

function withObservedIds(state: NoxBrainState, digest: NoxAttentionDigest): NoxBrainState {
  return { ...state, lastWaitingId: digest.waitingId, lastFailedId: digest.failedId, lastFinishedId: digest.finishedId };
}

function withActivity(state: NoxBrainState, nowMs: number, patch: Partial<NoxBrainState>): NoxBrainState {
  const nextLastHopMs = state.lastHopMs === null ? null : nowMs;
  return { ...state, lastEventMs: nowMs, lastRoamMs: nowMs, lastHopMs: nextLastHopMs, roamsSinceActivity: 0, hopsOnPerch: 0, ...patch };
}

function appendHoardShiny(existing: readonly NoxShinyTone[], shiny: NoxShinyTone): readonly NoxShinyTone[] {
  const combined = [...existing, shiny];
  return combined.length <= NOX_MAX_NEST_SHINIES ? combined : combined.slice(combined.length - NOX_MAX_NEST_SHINIES);
}

function transitionToAttending(baseState: NoxBrainState, sessionId: string, nowMs: number): NoxStepResult {
  return {
    state: withActivity(baseState, nowMs, {
      stateId: 'attending',
      activeSessionId: sessionId,
      carriedShiny: null,
      lineCursor: baseState.lineCursor + 1,
    }),
    command: { kind: 'peck-session', sessionId, bubble: pickNoxLine('waiting', baseState.lineCursor), tone: 'waiting', durationMs: NOX_BUBBLE_DURATION_MS },
  };
}

function transitionToAlerting(baseState: NoxBrainState, sessionId: string, nowMs: number): NoxStepResult {
  return {
    state: withActivity(baseState, nowMs, {
      stateId: 'alerting',
      activeSessionId: sessionId,
      carriedShiny: null,
      lineCursor: baseState.lineCursor + 1,
    }),
    command: { kind: 'alert-session', sessionId, bubble: pickNoxLine('failed', baseState.lineCursor), tone: 'failed', reaction: 'croak', durationMs: NOX_BUBBLE_DURATION_MS },
  };
}

function transitionToCelebrating(baseState: NoxBrainState, sessionId: string, nowMs: number): NoxStepResult {
  const reaction = CELEBRATION_REACTIONS[baseState.celebrationCount % CELEBRATION_REACTIONS.length] ?? 'ruffle';
  return {
    state: withActivity(baseState, nowMs, {
      stateId: 'celebrating',
      activeSessionId: sessionId,
      carriedShiny: null,
      celebrationCount: baseState.celebrationCount + 1,
      lineCursor: baseState.lineCursor + 1,
    }),
    command: { kind: 'celebrate-session', sessionId, bubble: pickNoxLine('finished', baseState.lineCursor), tone: 'complete', reaction, durationMs: NOX_BUBBLE_DURATION_MS },
  };
}

function transitionToSleep(state: NoxBrainState): NoxStepResult {
  return {
    state: { ...state, stateId: 'sleeping', activeSessionId: null, carriedShiny: null, lineCursor: state.lineCursor + 1 },
    command: { kind: 'sleep-at-nest', bubble: pickNoxLine('sleep', state.lineCursor), tone: 'neutral', durationMs: NOX_SHORT_BUBBLE_DURATION_MS },
  };
}

function transitionToPatrol(state: NoxBrainState, nowMs: number): NoxStepResult {
  return {
    state: {
      ...state,
      stateId: 'patrol',
      activeSessionId: null,
      lastRoamMs: nowMs,
      lastHopMs: null,
      roamStep: state.roamStep + 1,
      roamsSinceActivity: state.roamsSinceActivity + 1,
      hopsOnPerch: 0,
    },
    command: { kind: 'roam-rafter', rafterIndex: state.roamStep },
  };
}

function handlePatrolArrived(state: NoxBrainState, nowMs: number): NoxStepResult {
  if (state.lastHopMs !== null) return stayPut(state);
  return stayPut({ ...state, lastRoamMs: nowMs, lastHopMs: nowMs });
}

function handlePatrolTick(state: NoxBrainState, nowMs: number): NoxStepResult {
  const baseStep = handleDefaultTick(state, nowMs);
  if (baseStep.command) return baseStep;
  if (state.lastHopMs === null) return baseStep;
  const canHop = state.hopsOnPerch < NOX_MAX_HOPS_PER_PERCH && nowMs - state.lastHopMs >= NOX_HOP_INTERVAL_MS;
  if (!canHop) return baseStep;
  return {
    state: { ...state, lastHopMs: nowMs, hopStep: state.hopStep + 1, hopsOnPerch: state.hopsOnPerch + 1 },
    command: { kind: 'hop-rafter', hopIndex: state.hopStep },
  };
}

function handlePrioritySessions(state: NoxBrainState, digest: NoxAttentionDigest, nowMs: number): NoxStepResult {
  if (!state.isInitialized) {
    const seeded = withActivity(withObservedIds(state, digest), nowMs, { isInitialized: true });
    if (!digest.waitingId) return stayPut(seeded);
    return transitionToAttending(seeded, digest.waitingId, nowMs);
  }
  const baseState = withObservedIds(state, digest);
  if (digest.waitingId && digest.waitingId !== state.lastWaitingId) return transitionToAttending(baseState, digest.waitingId, nowMs);
  if (digest.failedId && digest.failedId !== state.lastFailedId) return transitionToAlerting(baseState, digest.failedId, nowMs);
  if (digest.finishedId && digest.finishedId !== state.lastFinishedId) return transitionToCelebrating(baseState, digest.finishedId, nowMs);
  return stayPut(baseState);
}

function handleAttendingSessions(state: NoxBrainState, digest: NoxAttentionDigest, nowMs: number): NoxStepResult {
  const priority = handlePrioritySessions(state, digest, nowMs);
  if (priority.command || digest.waitingId) return priority;
  return {
    state: withActivity(priority.state, nowMs, { stateId: 'perched_nest', activeSessionId: null }),
    command: { kind: 'call-home', bubble: null, tone: 'neutral', shouldWake: false, reaction: null, durationMs: 0 },
  };
}

function handleDefaultTick(state: NoxBrainState, nowMs: number): NoxStepResult {
  if (nowMs - state.lastEventMs >= NOX_IDLE_SLEEP_MS) return transitionToSleep(state);
  const canPatrol = state.roamsSinceActivity < NOX_MAX_ROAMS_BEFORE_SLEEP && nowMs - state.lastRoamMs >= NOX_ROAM_INTERVAL_MS;
  if (!canPatrol) return stayPut(state);
  return transitionToPatrol(state, nowMs);
}

function handleSleepOnlyTick(state: NoxBrainState, nowMs: number): NoxStepResult {
  if (nowMs - state.lastEventMs >= NOX_IDLE_SLEEP_MS) return transitionToSleep(state);
  return stayPut(state);
}

function handleRecallHome(state: NoxBrainState, _isAtNest: boolean, nowMs: number): NoxStepResult {
  return {
    state: withActivity(state, nowMs, { stateId: 'perched_nest', activeSessionId: null, carriedShiny: null, lineCursor: state.lineCursor + 1 }),
    command: { kind: 'call-home', bubble: pickNoxLine('callHome', state.lineCursor), tone: 'neutral', shouldWake: false, reaction: null, durationMs: NOX_SHORT_BUBBLE_DURATION_MS },
  };
}

function handleWakeFromSleep(state: NoxBrainState, _isAtNest: boolean, nowMs: number): NoxStepResult {
  return {
    state: withActivity(state, nowMs, { stateId: 'perched_nest', activeSessionId: null, lineCursor: state.lineCursor + 1 }),
    command: { kind: 'call-home', bubble: pickNoxLine('wake', state.lineCursor), tone: 'neutral', shouldWake: true, reaction: 'ruffle', durationMs: NOX_SHORT_BUBBLE_DURATION_MS },
  };
}

function handleNestPokeOrRecall(state: NoxBrainState, isAtNest: boolean, nowMs: number): NoxStepResult {
  if (!isAtNest) return handleRecallHome(state, false, nowMs);
  const reaction = POKE_REACTIONS[state.pokeCount % POKE_REACTIONS.length] ?? 'croak';
  return {
    state: withActivity(state, nowMs, { stateId: 'perched_nest', activeSessionId: null, pokeCount: state.pokeCount + 1, lineCursor: state.lineCursor + 1 }),
    command: { kind: 'poke-reaction', reaction, bubble: pickNoxLine('nestPoke', state.lineCursor), tone: 'neutral', durationMs: NOX_SHORT_BUBBLE_DURATION_MS },
  };
}

function handleDirectPoke(state: NoxBrainState, nowMs: number): NoxStepResult {
  const nextPokeCount = state.pokeCount + 1;
  const isBarrelTurn = nextPokeCount % 3 === 0;
  const reaction: CompanionReaction = isBarrelTurn ? 'barrel' : (POKE_REACTIONS[state.pokeCount % POKE_REACTIONS.length] ?? 'croak');
  return {
    state: withActivity(state, nowMs, { pokeCount: nextPokeCount, lineCursor: state.lineCursor + 1 }),
    command: { kind: 'poke-reaction', reaction, bubble: pickNoxLine(isBarrelTurn ? 'barrelPoke' : 'directPoke', state.lineCursor), tone: 'neutral', durationMs: NOX_SHORT_BUBBLE_DURATION_MS },
  };
}

function handleStartCarryShiny(state: NoxBrainState, nowMs: number): NoxStepResult {
  const shiny = SHINY_TONE_CYCLE[(state.celebrationCount - 1 + SHINY_TONE_CYCLE.length) % SHINY_TONE_CYCLE.length] ?? 'emerald';
  return {
    state: { ...state, stateId: 'carrying_shiny', activeSessionId: null, carriedShiny: shiny, lastEventMs: nowMs, lastRoamMs: nowMs },
    command: { kind: 'carry-shiny-home', shiny },
  };
}

function handleDepositShiny(state: NoxBrainState, nowMs: number): NoxStepResult {
  const nextShinies = state.carriedShiny ? appendHoardShiny(state.nestShinies, state.carriedShiny) : state.nestShinies;
  return {
    state: withActivity(state, nowMs, { stateId: 'perched_nest', activeSessionId: null, carriedShiny: null, nestShinies: nextShinies, lineCursor: state.lineCursor + 1 }),
    command: { kind: 'deposit-shiny', bubble: pickNoxLine('depositShiny', state.lineCursor), tone: 'complete', durationMs: NOX_SHORT_BUBBLE_DURATION_MS },
  };
}

function handleDefaultSleepSync(state: NoxBrainState, isSleeping: boolean, nowMs: number): NoxStepResult {
  if (isSleeping || state.stateId !== 'sleeping') return stayPut(state);
  return stayPut({ ...state, stateId: 'perched_nest', lastEventMs: nowMs, lastRoamMs: nowMs });
}

const NOX_STATE_HANDLERS: Readonly<Record<NoxStateId, NoxStateHandler>> = {
  perched_nest: { onNestClicked: handleNestPokeOrRecall, onDirectPoke: stayPut },
  sleeping: { onTick: stayPut, onNestClicked: handleWakeFromSleep, onDirectPoke: stayPut },
  patrol: { onTick: handlePatrolTick, onFlightArrived: handlePatrolArrived },
  attending: { onSessions: handleAttendingSessions, onTick: handleSleepOnlyTick },
  alerting: { onNestClicked: handleNestPokeOrRecall },
  celebrating: { onTick: handleSleepOnlyTick, onDirectPoke: stayPut, onFlightArrived: handleStartCarryShiny },
  carrying_shiny: { onTick: handleSleepOnlyTick, onDirectPoke: stayPut, onFlightArrived: handleDepositShiny },
};

export function stepNoxBrain(state: NoxBrainState, event: NoxBrainEvent): NoxStepResult {
  const handler = NOX_STATE_HANDLERS[state.stateId];
  if (event.kind === 'sessions') return (handler.onSessions ?? handlePrioritySessions)(state, event.digest, event.nowMs);
  if (event.kind === 'nest-clicked') return (handler.onNestClicked ?? handleRecallHome)(state, event.isAtNest, event.nowMs);
  if (event.kind === 'direct-poke') return (handler.onDirectPoke ?? handleDirectPoke)(state, event.nowMs);
  if (event.kind === 'flight-arrived') return (handler.onFlightArrived ?? stayPut)(state, event.nowMs);
  if (event.kind === 'sleep-sync') return (handler.onSleepSync ?? handleDefaultSleepSync)(state, event.isSleeping, event.nowMs);
  return (handler.onTick ?? handleDefaultTick)(state, event.nowMs);
}
