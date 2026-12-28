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
import type { CompanionAnchor, CompanionController, CompanionNest, CompanionOptions, CompanionPerch, CompanionPoint, mountCompanion } from './companion.d.ts';
import { mountNoxCompanionIsland } from './NoxCompanion.tsx';
import {
  NOX_ARRIVAL_FALLBACK_MS,
  NOX_SLEEP_SETTLE_SECONDS,
  NOX_TICK_INTERVAL_MS,
  createInitialNoxBrain,
  digestNoxSessions,
  isNoxEligible,
  stepNoxBrain,
} from './nox-brain-core.ts';
import type { NoxBrainState, NoxBubbleTone, NoxCommand } from './nox-brain-core.ts';
import {
  NOX_COMPANION_SCALE,
  NOX_MIN_TOP_PX,
  NOX_STAGE_TOP_BLEED_PX,
  advanceFlightProgress,
  computeBubblePosition,
  computeFlightCarrot,
  computeNestTarget,
  computeSafeEdgePerches,
  computeScaledHeadPoint,
  computeSessionTarget,
  computeTargetNestScale,
  createFlightPath,
  stepNestScale,
  toStageNest,
  toStagePerch,
  toStagePoint,
  toViewportPoint,
} from './nox-geometry-core.ts';
import type { BoxBounds, NoxFlightPath, NoxFlightStyle } from './nox-geometry-core.ts';

interface CompanionBundleModule {
  mountCompanion: typeof mountCompanion;
}

interface PendingArrival {
  target: CompanionPoint;
  radius: number;
  deadlineMs: number;
  run: () => void;
}

interface ActiveFlight {
  path: NoxFlightPath;
  progress: number;
  phase: 'takeoff' | 'cruise';
  deadlineMs: number;
  onArrive?: () => void;
}
const NOX_FLIGHT_TAKEOFF_DISPLACEMENT_PX = 40;

const bubbleText = createSyncedSignal('');
const isBubbleVisible = createSyncedSignal(false);
const bubbleTone = createSyncedSignal<NoxBubbleTone>('neutral');
const isSleeping = createSyncedSignal(false);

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
let lastAnchor: CompanionAnchor | null = null;
let pendingArrival: PendingArrival | null = null;
let activeFlight: ActiveFlight | null = null;
let bubbleHideAtMs: number | null = null;
let nextTickAtMs = 0;
let lastFrameAtMs = 0;
let currentNestScale = 1;
let cachedNestViewport: CompanionNest = { x: 180, y: 28, facing: 'right' };
let isRailCollapsedNow = false;
let brainState: NoxBrainState = createInitialNoxBrain(0);

function boundsOf(element: Element | null): BoxBounds | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
}

function readRailCollapsed(): boolean {
  return document.getElementById('app-body')?.hasAttribute('data-rail-collapsed') === true;
}

function measureNest(): CompanionNest {
  isRailCollapsedNow = readRailCollapsed();
  cachedNestViewport = computeNestTarget(boundsOf(nestElement), window.innerWidth);
  return cachedNestViewport;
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
    head: computeScaledHeadPoint(anchor, currentNestScale),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    bubbleWidth: bubbleElement.offsetWidth || 170,
    bubbleHeight: bubbleElement.offsetHeight || 30,
  });
  bubbleElement.style.setProperty('--nox-bubble-x', `${position.x}px`);
  bubbleElement.style.setProperty('--nox-bubble-y', `${position.y}px`);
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

function resolveSessionElement(sessionId: string): Element | null {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return document.querySelector(`.focus-rail button.session-row[data-id="${CSS.escape(sessionId)}"]`);
  }
  return null;
}

function measureSafePerches() {
  const railHostBounds = boundsOf(document.getElementById('focus-rail-host'));
  const mainBounds = boundsOf(document.getElementById('app-main'));
  return computeSafeEdgePerches({
    railRight: railHostBounds?.right ?? 280,
    mainTop: mainBounds?.top ?? 0,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  });
}

function sessionTargetFor(sessionId: string) {
  return computeSessionTarget(
    boundsOf(resolveSessionElement(sessionId)),
    boundsOf(document.querySelector('.attention-banner')),
    measureNest(),
    window.innerWidth,
    window.innerHeight,
  );
}

function startGuidedFlight(destination: CompanionPerch, style: NoxFlightStyle, variant: number, onArrive?: () => void): boolean {
  if (!companion) return false;
  const start = lastAnchor ? toViewportPoint(lastAnchor.feet) : cachedNestViewport;
  const path = createFlightPath({ start, end: destination, style, variant, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
  if (!path) return false;
  const estimatedMs = Math.round((path.estimatedLengthPx / path.speedPxPerSec) * 1000);
  activeFlight = { path, progress: 0, phase: 'takeoff', deadlineMs: clock.nowMs() + estimatedMs + 3_500, onArrive };
  companion.perchAt(toStagePerch(computeFlightCarrot(path, 0, false, window.innerWidth, window.innerHeight)));
  return true;
}

function stepActiveFlight(anchor: CompanionAnchor, elapsedMs: number, nowMs: number): void {
  if (!activeFlight || !companion) return;
  const flight = activeFlight;
  const feetViewport = toViewportPoint(anchor.feet);
  const movedPx = Math.hypot(feetViewport.x - flight.path.start.x, feetViewport.y - flight.path.start.y);
  const isAirborne = anchor.moveName === 'fly' || anchor.moveName === 'dash' || movedPx >= NOX_FLIGHT_TAKEOFF_DISPLACEMENT_PX;
  if (flight.phase === 'takeoff' && isAirborne) {
    flight.phase = 'cruise';
    flight.progress = Math.max(flight.progress, Math.min(0.85, movedPx / Math.max(1, flight.path.estimatedLengthPx)));
  }
  if (flight.phase === 'cruise') flight.progress = advanceFlightProgress(flight.path, flight.progress, elapsedMs);
  if (flight.progress >= 1 || nowMs >= flight.deadlineMs) {
    const finishAction = flight.onArrive;
    activeFlight = null;
    companion.perchAt(toStagePerch(flight.path.end));
    finishAction?.();
    return;
  }
  companion.perchAt(toStagePerch(computeFlightCarrot(flight.path, flight.progress, flight.phase === 'cruise', window.innerWidth, window.innerHeight)));
}

function executePeckCommand(command: Extract<NoxCommand, { kind: 'peck-session' }>): void {
  if (!companion) return;
  const target = sessionTargetFor(command.sessionId);
  const stagePoint = toStagePoint(target.point);
  companion.lookAt(stagePoint);
  companion.peckAt(stagePoint);
  pendingArrival = {
    target: stagePoint,
    radius: 80,
    deadlineMs: clock.nowMs() + NOX_ARRIVAL_FALLBACK_MS,
    run: () => {
      companion?.react('croak');
      showBubble(command.bubble, command.tone, command.durationMs);
    },
  };
}

function executeCelebrateCommand(command: Extract<NoxCommand, { kind: 'celebrate-session' }>): void {
  if (!companion) return;
  const target = sessionTargetFor(command.sessionId);
  const destination: CompanionPerch = { ...target.point, facing: target.facing };
  const stagePoint = toStagePoint(target.point);
  const scheduleArrival = () => {
    pendingArrival = {
      target: stagePoint,
      radius: 36,
      deadlineMs: clock.nowMs() + NOX_ARRIVAL_FALLBACK_MS,
      run: () => {
        companion?.react(command.reaction);
        showBubble(command.bubble, command.tone, command.durationMs);
      },
    };
  };
  companion.lookAt(null);
  if (startGuidedFlight(destination, 'glide', brainState.celebrationCount, scheduleArrival)) return;
  companion.perchAt(toStagePerch(destination));
  scheduleArrival();
}

function executeCallHomeCommand(command: Extract<NoxCommand, { kind: 'call-home' }>): void {
  if (!companion) return;
  const nest = measureNest();
  companion.lookAt(null);
  companion.setNest(toStageNest(nest));
  if (command.shouldWake) companion.wake();
  if (command.reaction) companion.react(command.reaction);
  if (command.bubble) showBubble(command.bubble, command.tone, command.durationMs);
  if (!command.shouldWake && startGuidedFlight(nest, 'glide', brainState.lineCursor, () => companion?.goHome())) return;
  companion.goHome();
}

function executeSleepCommand(command: Extract<NoxCommand, { kind: 'sleep-at-nest' }>): void {
  if (!companion) return;
  const nest = measureNest();
  companion.lookAt(null);
  companion.setNest(toStageNest(nest));
  showBubble(command.bubble, command.tone, command.durationMs);
  const settleToSleep = () => {
    if (!companion || brainState.phase !== 'sleeping') return;
    companion.setNest(toStageNest(measureNest()));
    companion.sleep();
  };
  if (startGuidedFlight(nest, 'glide', brainState.lineCursor, settleToSleep)) return;
  companion.sleep();
}

function executeNoxCommand(command: NoxCommand): void {
  if (!companion) return;
  pendingArrival = null;
  activeFlight = null;

  if (command.kind === 'peck-session') { executePeckCommand(command); return; }
  if (command.kind === 'celebrate-session') { executeCelebrateCommand(command); return; }
  if (command.kind === 'call-home') { executeCallHomeCommand(command); return; }
  if (command.kind === 'sleep-at-nest') { executeSleepCommand(command); return; }

  if (command.kind === 'alert-session') {
    const target = sessionTargetFor(command.sessionId);
    companion.lookAt(toStagePoint(target.point));
    companion.react(command.reaction);
    showBubble(command.bubble, command.tone, command.durationMs);
    return;
  }

  const perches = measureSafePerches();
  const chosenPerch = perches[command.edgeIndex % perches.length];
  if (!chosenPerch) return;
  companion.lookAt(null);
  if (startGuidedFlight(chosenPerch, 'meander', command.edgeIndex)) return;
  companion.perchAt(toStagePerch(chosenPerch));
}

function advanceFrameTimers(nowMs: number): void {
  if (bubbleHideAtMs !== null && nowMs >= bubbleHideAtMs) hideBubble();
  if (nowMs < nextTickAtMs) return;
  nextTickAtMs = nowMs + NOX_TICK_INTERVAL_MS;
  const stepped = stepNoxBrain(brainState, { kind: 'tick', nowMs });
  brainState = stepped.state;
  if (stepped.command) executeNoxCommand(stepped.command);
}

function handleCompanionFrame(anchor: CompanionAnchor, activeGeneration: number): void {
  if (!companion || activeGeneration !== mountGeneration) return;
  lastAnchor = anchor;
  const nowMs = clock.nowMs();
  const elapsedMs = lastFrameAtMs > 0 ? nowMs - lastFrameAtMs : 16;
  lastFrameAtMs = nowMs;

  const targetScale = computeTargetNestScale(toViewportPoint(anchor.feet), cachedNestViewport, isRailCollapsedNow);
  currentNestScale = stepNestScale(currentNestScale, targetScale, elapsedMs);
  applyStageScale(anchor, currentNestScale);
  stepActiveFlight(anchor, elapsedMs, nowMs);

  if (isSleeping.peek() !== anchor.isSleeping) {
    isSleeping.update(anchor.isSleeping);
    brainState = stepNoxBrain(brainState, { kind: 'sleep-sync', isSleeping: anchor.isSleeping, nowMs }).state;
  }
  updateBubblePlacement(anchor);
  advanceFrameTimers(nowMs);
  if (!pendingArrival) return;
  const distance = Math.hypot(anchor.feet.x - pendingArrival.target.x, anchor.feet.y - pendingArrival.target.y);
  const hasSettledAtTarget = distance <= pendingArrival.radius && anchor.moveName === 'perch';
  if (!hasSettledAtTarget && nowMs < pendingArrival.deadlineMs) return;
  const arrivalAction = pendingArrival.run;
  pendingArrival = null;
  arrivalAction();
}

function handleNestClick(): void {
  const stepped = stepNoxBrain(brainState, { kind: 'nest-clicked', nowMs: clock.nowMs() });
  brainState = stepped.state;
  if (stepped.command) executeNoxCommand(stepped.command);
}

function syncNestPosition(): void {
  if (!companion) return;
  const nest = measureNest();
  companion.setNest(toStageNest(nest));
  if (activeFlight) return;
  if (brainState.phase === 'sleeping') { companion.sleep(); return; }
  if (brainState.phase === 'nest') companion.goHome();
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
  const stepped = stepNoxBrain(brainState, { kind: 'sessions', digest, nowMs: clock.nowMs() });
  brainState = stepped.state;
  if (stepped.command) executeNoxCommand(stepped.command);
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
  pendingArrival = null;
  activeFlight = null;
  lastFrameAtMs = 0;
  currentNestScale = 1;
  hideBubble();
  isSleeping.update(false);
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
    onNestClick: handleNestClick,
    onNestRef: (element) => { nestElement = element; },
    onStageRef: (element) => { stageElement = element; },
    onBubbleRef: (element) => { bubbleElement = element; },
  });

  if (!stageElement) { teardownNoxCompanion(); return; }

  const initialNest = measureNest();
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
  nextTickAtMs = startedAtMs + NOX_TICK_INTERVAL_MS;
  lastFrameAtMs = startedAtMs;
  companion = mounted;
  lastAnchor = mounted.getAnchor();
  currentNestScale = computeTargetNestScale(toViewportPoint(lastAnchor.feet), initialNest, isRailCollapsedNow);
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
