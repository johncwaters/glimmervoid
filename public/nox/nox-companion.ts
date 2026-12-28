import { clock } from '#shared/clock.ts';
import { prefersReducedMotion } from '../attention-banner.ts';
import { describeFailure } from '../client-error-core.ts';
import { reportToServerLog } from '../control-ws.ts';
import { isPhoneLayout } from '../form-factor.ts';
import { serverUrl } from '../server-url.ts';
import sessionsCollection from '../state/collections/sessions.ts';
import { watchCollection } from '../state/define-collection.ts';
import { isNoxCompanionEnabled } from '../ui-prefs.ts';
import { createSyncedSignal } from '../ui/store-signal.ts';
import type { CompanionAnchor, CompanionController, CompanionOptions, CompanionPerch, mountCompanion } from './companion.d.ts';
import { mountNoxCompanionIsland } from './NoxCompanion.tsx';
import {
  NOX_CELEBRATE_HOLD_MS,
  NOX_SLEEP_SETTLE_SECONDS,
  NOX_TICK_INTERVAL_MS,
  createInitialNoxBrain,
  digestNoxSessions,
  isNoxEligible,
  stepNoxBrain,
} from './nox-brain-core.ts';
import type { NoxBrainState, NoxBubbleTone, NoxCommand, NoxShinyTone } from './nox-brain-core.ts';
import { createNoxFlightDriver } from './nox-flight-driver.ts';
import {
  NOX_COMPANION_SCALE,
  NOX_MIN_TOP_PX,
  NOX_STAGE_TOP_BLEED_PX,
  computeBubblePosition,
  computeHopTarget,
  computePokeHitCenter,
  computeScaledAnchorPoint,
  computeTargetNestScale,
  stepNestScale,
  toStageNest,
  toStagePerch,
  toStagePoint,
  toViewportPoint,
} from './nox-geometry-core.ts';

interface CompanionBundleModule {
  mountCompanion: typeof mountCompanion;
}

const bubbleText = createSyncedSignal('');
const isBubbleVisible = createSyncedSignal(false);
const bubbleTone = createSyncedSignal<NoxBubbleTone>('neutral');
const isSleeping = createSyncedSignal(false);
const carriedShiny = createSyncedSignal<NoxShinyTone | null>(null);
const nestShinies = createSyncedSignal<readonly NoxShinyTone[]>([]);
const isPokeActive = createSyncedSignal(false);

const flightDriver = createNoxFlightDriver();

let isActive = false;
let mountGeneration = 0;
let companion: CompanionController | null = null;
let loadedBundle: CompanionBundleModule | null = null;
let pendingBundlePromise: Promise<CompanionBundleModule | null> | null = null;
let disposeIsland: (() => void) | null = null;
let unwatchSessions: (() => void) | null = null;
let nestResizeObserver: ResizeObserver | null = null;
let collapseObserver: MutationObserver | null = null;
let nestElement: HTMLButtonElement | null = null;
let stageElement: HTMLDivElement | null = null;
let bubbleElement: HTMLDivElement | null = null;
let beakShinyElement: HTMLDivElement | null = null;
let pokeElement: HTMLButtonElement | null = null;
let lastAnchor: CompanionAnchor | null = null;
let bubbleHideAtMs: number | null = null;
let celebrateCarryAtMs: number | null = null;
let nextTickAtMs = 0;
let lastFrameAtMs = 0;
let currentNestScale = 1;
let brainState: NoxBrainState = createInitialNoxBrain(0);

function syncSignalsFromBrain(nextState: NoxBrainState): void {
  if (carriedShiny.peek() !== nextState.carriedShiny) carriedShiny.update(nextState.carriedShiny);
  if (nestShinies.peek() !== nextState.nestShinies) nestShinies.update(nextState.nestShinies);
}

function applyStageScale(anchor: CompanionAnchor, scale: number): void {
  if (!stageElement) return;
  stageElement.style.setProperty('--nox-origin-x', `${anchor.feet.x.toFixed(1)}px`);
  stageElement.style.setProperty('--nox-origin-y', `${anchor.feet.y.toFixed(1)}px`);
  stageElement.style.setProperty('--nox-scale', scale.toFixed(4));
}

function updateBubblePlacement(anchor: CompanionAnchor): void {
  if (!bubbleElement || !isBubbleVisible.peek()) return;
  const position = computeBubblePosition({
    head: computeScaledAnchorPoint(anchor.feet, anchor.head, currentNestScale),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    bubbleWidth: bubbleElement.offsetWidth || 170,
    bubbleHeight: bubbleElement.offsetHeight || 30,
  });
  bubbleElement.style.setProperty('--nox-bubble-x', `${position.x}px`);
  bubbleElement.style.setProperty('--nox-bubble-y', `${position.y}px`);
}

function updateBeakShinyPlacement(anchor: CompanionAnchor): void {
  if (!beakShinyElement || !carriedShiny.peek()) return;
  const beak = computeScaledAnchorPoint(anchor.feet, anchor.beak, currentNestScale);
  beakShinyElement.style.setProperty('--nox-shiny-x', `${beak.x.toFixed(1)}px`);
  beakShinyElement.style.setProperty('--nox-shiny-y', `${beak.y.toFixed(1)}px`);
}

const NOX_NEST_RADIUS_PX = 48;

function isFeetInsideNest(anchor: CompanionAnchor | null): boolean {
  if (!anchor) return false;
  const { nest } = flightDriver.getCachedNest();
  const feet = toViewportPoint(anchor.feet);
  return Math.hypot(feet.x - nest.x, feet.y - nest.y) <= NOX_NEST_RADIUS_PX;
}

function updatePokeHitPlacement(anchor: CompanionAnchor): void {
  const canPokeDirectly =
    anchor.moveName === 'perch' &&
    !anchor.isSleeping &&
    !flightDriver.isTraveling() &&
    !isFeetInsideNest(anchor) &&
    brainState.stateId !== 'perched_nest' &&
    brainState.stateId !== 'sleeping' &&
    brainState.stateId !== 'celebrating' &&
    brainState.stateId !== 'carrying_shiny';
  if (isPokeActive.peek() !== canPokeDirectly) isPokeActive.update(canPokeDirectly);
  if (!canPokeDirectly || !pokeElement) return;
  const center = computePokeHitCenter(anchor, currentNestScale);
  pokeElement.style.setProperty('--nox-poke-x', `${center.x.toFixed(1)}px`);
  pokeElement.style.setProperty('--nox-poke-y', `${center.y.toFixed(1)}px`);
}

function hideBubble(): void {
  bubbleHideAtMs = null;
  isBubbleVisible.update(false);
}

function showBubble(text: string, tone: NoxBubbleTone, durationMs: number): void {
  if (!text) return;
  bubbleText.update(text);
  bubbleTone.update(tone);
  isBubbleVisible.update(true);
  bubbleHideAtMs = clock.nowMs() + durationMs;
  if (lastAnchor) updateBubblePlacement(lastAnchor);
}

function dispatchBrainEvent(event: Parameters<typeof stepNoxBrain>[1]): void {
  const stepped = stepNoxBrain(brainState, event);
  brainState = stepped.state;
  syncSignalsFromBrain(brainState);
  if (stepped.command) executeNoxCommand(stepped.command);
}

function executePeckCommand(command: Extract<NoxCommand, { kind: 'peck-session' }>): void {
  if (!companion) return;
  const target = flightDriver.sessionTargetFor(command.sessionId, nestElement);
  const stagePoint = toStagePoint(target.point);
  companion.lookAt(stagePoint);
  companion.peckAt(stagePoint);
  flightDriver.waitForSettlement(stagePoint, 80, () => {
    companion?.react('croak');
    showBubble(command.bubble, command.tone, command.durationMs);
  });
}

function executeCelebrateCommand(command: Extract<NoxCommand, { kind: 'celebrate-session' }>): void {
  if (!companion) return;
  const target = flightDriver.sessionTargetFor(command.sessionId, nestElement);
  const destination: CompanionPerch = { ...target.point, facing: target.facing };
  const onSettled = () => {
    companion?.react(command.reaction);
    showBubble(command.bubble, command.tone, command.durationMs);
    celebrateCarryAtMs = clock.nowMs() + NOX_CELEBRATE_HOLD_MS;
  };
  companion.lookAt(null);
  if (flightDriver.startGuidedFlight({ companion, anchor: lastAnchor, destination, style: 'glide', variant: brainState.celebrationCount, onArrive: onSettled })) return;
  companion.perchAt(toStagePerch(destination));
  flightDriver.waitForSettlement(toStagePoint(target.point), 36, onSettled);
}

function executeCarryShinyHome(): void {
  if (!companion) return;
  const { nest } = flightDriver.measureNest(nestElement);
  if (lastAnchor) updateBeakShinyPlacement(lastAnchor);
  companion.lookAt(null);
  companion.setNest(toStageNest(nest));
  const onHome = () => {
    if (brainState.stateId !== 'carrying_shiny') return;
    dispatchBrainEvent({ kind: 'flight-arrived', nowMs: clock.nowMs() });
  };
  if (flightDriver.startGuidedFlight({ companion, anchor: lastAnchor, destination: nest, style: 'glide', variant: brainState.lineCursor, onArrive: onHome })) return;
  companion.goHome();
  flightDriver.waitForSettlement(toStagePoint(nest), 18, onHome);
}

function executeCallHomeCommand(command: Extract<NoxCommand, { kind: 'call-home' }>): void {
  if (!companion) return;
  const { nest } = flightDriver.measureNest(nestElement);
  companion.lookAt(null);
  companion.setNest(toStageNest(nest));
  if (command.shouldWake) companion.wake();
  if (command.reaction) companion.react(command.reaction);
  if (command.bubble) showBubble(command.bubble, command.tone, command.durationMs);
  if (!command.shouldWake && flightDriver.startGuidedFlight({ companion, anchor: lastAnchor, destination: nest, style: 'glide', variant: brainState.lineCursor, onArrive: () => companion?.goHome() })) return;
  companion.goHome();
}

function executeSleepCommand(command: Extract<NoxCommand, { kind: 'sleep-at-nest' }>): void {
  if (!companion) return;
  const { nest } = flightDriver.measureNest(nestElement);
  companion.lookAt(null);
  companion.setNest(toStageNest(nest));
  showBubble(command.bubble, command.tone, command.durationMs);
  const settleToSleep = () => {
    if (!companion || brainState.stateId !== 'sleeping') return;
    companion.setNest(toStageNest(flightDriver.measureNest(nestElement).nest));
    companion.sleep();
  };
  if (flightDriver.startGuidedFlight({ companion, anchor: lastAnchor, destination: nest, style: 'glide', variant: brainState.lineCursor, onArrive: settleToSleep })) return;
  companion.sleep();
}

function executeHopCommand(hopIndex: number): void {
  if (!companion || !lastAnchor || flightDriver.isTraveling() || lastAnchor.moveName !== 'perch') return;
  const target = computeHopTarget({
    currentFeet: toViewportPoint(lastAnchor.feet),
    rafters: flightDriver.measureRafterPerches(),
    nest: flightDriver.getCachedNest().nest,
    hopIndex,
    viewportWidth: window.innerWidth,
  });
  if (!target) return;
  companion.lookAt(null);
  companion.perchAt(toStagePerch(target));
}

function executeRoamCommand(rafterIndex: number): void {
  if (!companion) return;
  const perches = flightDriver.measureRafterPerches();
  const chosenPerch = perches[rafterIndex % perches.length];
  if (!chosenPerch) return;
  const onLanded = () => {
    if (brainState.stateId !== 'patrol') return;
    dispatchBrainEvent({ kind: 'flight-arrived', nowMs: clock.nowMs() });
  };
  companion.lookAt(null);
  if (flightDriver.startGuidedFlight({ companion, anchor: lastAnchor, destination: chosenPerch, style: 'meander', variant: rafterIndex, onArrive: onLanded })) return;
  companion.perchAt(toStagePerch(chosenPerch));
  flightDriver.waitForSettlement(toStagePoint(chosenPerch), 36, onLanded);
}

function executeNoxCommand(command: NoxCommand): void {
  if (!companion) return;

  if (command.kind === 'poke-reaction') {
    companion.react(command.reaction);
    showBubble(command.bubble, command.tone, command.durationMs);
    return;
  }

  if (command.kind === 'hop-rafter') { executeHopCommand(command.hopIndex); return; }

  flightDriver.cancel();
  celebrateCarryAtMs = null;

  if (command.kind === 'peck-session') { executePeckCommand(command); return; }
  if (command.kind === 'celebrate-session') { executeCelebrateCommand(command); return; }
  if (command.kind === 'carry-shiny-home') { executeCarryShinyHome(); return; }
  if (command.kind === 'call-home') { executeCallHomeCommand(command); return; }
  if (command.kind === 'sleep-at-nest') { executeSleepCommand(command); return; }
  if (command.kind === 'roam-rafter') { executeRoamCommand(command.rafterIndex); return; }

  if (command.kind === 'deposit-shiny') {
    companion.goHome();
    companion.react('ruffle');
    showBubble(command.bubble, command.tone, command.durationMs);
    return;
  }

  const target = flightDriver.sessionTargetFor(command.sessionId, nestElement);
  companion.lookAt(toStagePoint(target.point));
  companion.react(command.reaction);
  showBubble(command.bubble, command.tone, command.durationMs);
}

function advanceFrameTimers(nowMs: number): void {
  if (bubbleHideAtMs !== null && nowMs >= bubbleHideAtMs) hideBubble();
  if (celebrateCarryAtMs !== null && nowMs >= celebrateCarryAtMs) {
    celebrateCarryAtMs = null;
    dispatchBrainEvent({ kind: 'flight-arrived', nowMs });
  }
  if (nowMs < nextTickAtMs) return;
  nextTickAtMs = nowMs + NOX_TICK_INTERVAL_MS;
  dispatchBrainEvent({ kind: 'tick', nowMs });
}

function handleCompanionFrame(anchor: CompanionAnchor, activeGeneration: number): void {
  if (!companion || activeGeneration !== mountGeneration) return;
  lastAnchor = anchor;
  const nowMs = clock.nowMs();
  const elapsedMs = lastFrameAtMs > 0 ? nowMs - lastFrameAtMs : 16;
  lastFrameAtMs = nowMs;

  const { nest, isRailCollapsed } = flightDriver.getCachedNest();
  const targetScale = computeTargetNestScale(toViewportPoint(anchor.feet), nest, isRailCollapsed);
  currentNestScale = stepNestScale(currentNestScale, targetScale, elapsedMs);
  applyStageScale(anchor, currentNestScale);
  flightDriver.step(companion, anchor, elapsedMs, nowMs);

  if (anchor.isSleeping && brainState.stateId !== 'sleeping') {
    companion.wake();
  }
  const isActuallySleeping = anchor.isSleeping && brainState.stateId === 'sleeping';
  if (isSleeping.peek() !== isActuallySleeping) {
    isSleeping.update(isActuallySleeping);
    if (!anchor.isSleeping && brainState.stateId === 'sleeping') {
      dispatchBrainEvent({ kind: 'sleep-sync', isSleeping: false, nowMs });
    }
  }
  updateBubblePlacement(anchor);
  updateBeakShinyPlacement(anchor);
  updatePokeHitPlacement(anchor);
  advanceFrameTimers(nowMs);
}

function syncNestPosition(): void {
  if (!companion) return;
  const { nest } = flightDriver.measureNest(nestElement);
  companion.setNest(toStageNest(nest));
  if (flightDriver.isTraveling()) return;
  if (brainState.stateId === 'sleeping') { companion.sleep(); return; }
  if (brainState.stateId === 'perched_nest') companion.goHome();
}

function attachLayoutObservers(): void {
  nestResizeObserver?.disconnect();
  collapseObserver?.disconnect();
  nestResizeObserver = new ResizeObserver(syncNestPosition);
  nestResizeObserver.observe(document.documentElement);
  const railBrand = document.getElementById('rail-brand');
  if (railBrand) nestResizeObserver.observe(railBrand);
  if (nestElement) nestResizeObserver.observe(nestElement);

  const appBody = document.getElementById('app-body');
  if (!appBody) return;
  collapseObserver = new MutationObserver(syncNestPosition);
  collapseObserver.observe(appBody, { attributes: true, attributeFilter: ['data-rail-collapsed'] });
}

function applyCurrentSessions(): void {
  const digest = digestNoxSessions(sessionsCollection.state.order, sessionsCollection.state.byId);
  dispatchBrainEvent({ kind: 'sessions', digest, nowMs: clock.nowMs() });
}

function attachSessionWatcher(): void {
  unwatchSessions?.();
  unwatchSessions = watchCollection(
    sessionsCollection,
    (state) => digestNoxSessions(state.order, state.byId).key,
    () => applyCurrentSessions(),
  );
  nextTickAtMs = clock.nowMs() + NOX_TICK_INTERVAL_MS;
  applyCurrentSessions();
}

function loadCompanionBundle(): Promise<CompanionBundleModule | null> {
  if (loadedBundle) return Promise.resolve(loadedBundle);
  const companionModuleUrl = serverUrl('nox/companion.js');
  pendingBundlePromise ??= (import(companionModuleUrl) as Promise<CompanionBundleModule>).then(
    (bundle) => { loadedBundle = bundle; return bundle; },
    (error: unknown) => {
      pendingBundlePromise = null;
      reportToServerLog('nox-companion', `companion bundle failed to load: ${describeFailure(error)}`);
      return null;
    },
  );
  return pendingBundlePromise;
}

function teardownNoxCompanion(): void {
  mountGeneration += 1;
  isActive = false;
  flightDriver.cancel();
  celebrateCarryAtMs = null;
  lastFrameAtMs = 0;
  currentNestScale = 1;
  hideBubble();
  isSleeping.update(false);
  carriedShiny.update(null);
  nestShinies.update([]);
  isPokeActive.update(false);
  unwatchSessions?.();
  unwatchSessions = null;
  nestResizeObserver?.disconnect();
  nestResizeObserver = null;
  collapseObserver?.disconnect();
  collapseObserver = null;
  if (companion) { companion.destroy(); companion = null; }
  disposeIsland?.();
  disposeIsland = null;
  nestElement = null;
  stageElement = null;
  bubbleElement = null;
  beakShinyElement = null;
  pokeElement = null;
  lastAnchor = null;
}

async function startNoxCompanion(): Promise<void> {
  if (isActive) return;
  const nestHost = document.getElementById('rail-nox-host');
  if (!nestHost) return;

  isActive = true;
  mountGeneration += 1;
  const activeGeneration = mountGeneration;

  const bundle = await loadCompanionBundle();
  if (!bundle || activeGeneration !== mountGeneration) {
    if (activeGeneration === mountGeneration) teardownNoxCompanion();
    return;
  }

  disposeIsland = mountNoxCompanionIsland({
    host: nestHost,
    readBubbleText: bubbleText.read,
    readBubbleVisible: isBubbleVisible.read,
    readBubbleTone: bubbleTone.read,
    readSleeping: isSleeping.read,
    readCarriedShiny: carriedShiny.read,
    readNestShinies: nestShinies.read,
    readPokeActive: isPokeActive.read,
    onNestClick: () => dispatchBrainEvent({ kind: 'nest-clicked', isAtNest: !flightDriver.isTraveling() && isFeetInsideNest(lastAnchor), nowMs: clock.nowMs() }),
    onPokeClick: () => dispatchBrainEvent({ kind: 'direct-poke', nowMs: clock.nowMs() }),
    onNestRef: (element) => { nestElement = element; },
    onStageRef: (element) => { stageElement = element; },
    onBubbleRef: (element) => { bubbleElement = element; },
    onBeakShinyRef: (element) => { beakShinyElement = element; },
    onPokeRef: (element) => { pokeElement = element; },
  });

  if (!stageElement) { teardownNoxCompanion(); return; }

  const { nest: initialNest, isRailCollapsed } = flightDriver.measureNest(nestElement);
  const options: CompanionOptions = {
    scale: NOX_COMPANION_SCALE,
    minTop: NOX_MIN_TOP_PX + NOX_STAGE_TOP_BLEED_PX,
    sleepSettleSeconds: NOX_SLEEP_SETTLE_SECONDS,
    nest: toStageNest(initialNest),
    onFrame: (anchor) => handleCompanionFrame(anchor, activeGeneration),
  };

  let mounted: CompanionController;
  try {
    mounted = await bundle.mountCompanion(stageElement, options);
  } catch (error: unknown) {
    reportToServerLog('nox-companion', `companion mount failed: ${describeFailure(error)}`);
    if (activeGeneration === mountGeneration) teardownNoxCompanion();
    return;
  }

  if (activeGeneration !== mountGeneration) { mounted.destroy(); return; }

  const startedAtMs = clock.nowMs();
  brainState = createInitialNoxBrain(startedAtMs);
  syncSignalsFromBrain(brainState);
  nextTickAtMs = startedAtMs + NOX_TICK_INTERVAL_MS;
  lastFrameAtMs = startedAtMs;
  companion = mounted;
  lastAnchor = mounted.getAnchor();
  currentNestScale = computeTargetNestScale(toViewportPoint(lastAnchor.feet), initialNest, isRailCollapsed);
  applyStageScale(lastAnchor, currentNestScale);
  attachLayoutObservers();
  attachSessionWatcher();
}

export function syncNoxCompanion(): void {
  const shouldRun = isNoxEligible({
    isEnabled: isNoxCompanionEnabled(),
    isPhone: isPhoneLayout(),
    hasReducedMotion: prefersReducedMotion(),
  });
  if (!shouldRun) { teardownNoxCompanion(); return; }
  startNoxCompanion().catch((error: unknown) => {
    reportToServerLog('nox-companion', `nox companion start failed: ${describeFailure(error)}`);
  });
}
