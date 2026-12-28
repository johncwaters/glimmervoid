import { clock } from '#shared/clock.ts';
import type { CompanionAnchor, CompanionController, CompanionNest, CompanionPerch, CompanionPoint } from './companion.d.ts';
import { NOX_ARRIVAL_FALLBACK_MS } from './nox-brain-core.ts';
import {
  advanceFlightProgress,
  computeFlightCarrot,
  computeNestTarget,
  computeRafterPerches,
  computeSessionTarget,
  createFlightPath,
  toStagePerch,
  toStagePoint,
  toViewportPoint,
} from './nox-geometry-core.ts';
import type { BoxBounds, NoxFlightPath, NoxFlightStyle, NoxRafterPerch } from './nox-geometry-core.ts';

const NOX_FLIGHT_TAKEOFF_DISPLACEMENT_PX = 40;
const RAFTER_SELECTOR = '.pane-header, .attention-banner, .rail-tools';

interface NoxTravelTask {
  stage: 'takeoff' | 'cruise' | 'settling';
  path: NoxFlightPath | null;
  progress: number;
  settleTargetStage: CompanionPoint;
  settleRadius: number;
  deadlineMs: number;
  onArrive?: () => void;
}

interface GuidedFlightRequest {
  companion: CompanionController;
  anchor: CompanionAnchor | null;
  destination: CompanionPerch;
  style: NoxFlightStyle;
  variant: number;
  onArrive?: () => void;
}

interface NoxFlightDriver {
  measureNest(nestElement: Element | null): { nest: CompanionNest; isRailCollapsed: boolean };
  getCachedNest(): { nest: CompanionNest; isRailCollapsed: boolean };
  measureRafterPerches(): NoxRafterPerch[];
  sessionTargetFor(sessionId: string, nestElement: Element | null): { point: CompanionPoint; facing: 'left' | 'right' };
  isTraveling(): boolean;
  cancel(): void;
  startGuidedFlight(request: GuidedFlightRequest): boolean;
  waitForSettlement(targetStage: CompanionPoint, radius: number, onArrive: () => void): void;
  step(companion: CompanionController, anchor: CompanionAnchor, elapsedMs: number, nowMs: number): void;
}

function boundsOf(element: Element | null): BoxBounds | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
}

function resolveSessionElement(sessionId: string): Element | null {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return document.querySelector(`.focus-rail button.session-row[data-id="${CSS.escape(sessionId)}"]`);
  }
  return null;
}

function queryRafterPerches(nest: CompanionNest): NoxRafterPerch[] {
  const railBounds = boundsOf(document.getElementById('focus-rail-host'));
  const mainBounds = boundsOf(document.getElementById('app-main'));
  const rafterBounds: BoxBounds[] = [];
  for (const element of document.querySelectorAll(RAFTER_SELECTOR)) {
    const bounds = boundsOf(element);
    if (bounds) rafterBounds.push(bounds);
  }
  return computeRafterPerches({
    rafterBounds,
    nest,
    railRight: railBounds?.right ?? 280,
    mainTop: mainBounds?.top ?? 0,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  });
}

function buildGuidedTask(request: GuidedFlightRequest, fallbackStart: CompanionPoint): NoxTravelTask | null {
  const start = request.anchor ? toViewportPoint(request.anchor.feet) : fallbackStart;
  const path = createFlightPath({
    start,
    end: request.destination,
    style: request.style,
    variant: request.variant,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  });
  if (!path) return null;
  const estimatedMs = Math.round((path.estimatedLengthPx / path.speedPxPerSec) * 1000);
  request.companion.perchAt(toStagePerch(computeFlightCarrot(path, 0, false, window.innerWidth, window.innerHeight)));
  return {
    stage: 'takeoff',
    path,
    progress: 0,
    settleTargetStage: toStagePoint(request.destination),
    settleRadius: 40,
    deadlineMs: clock.nowMs() + estimatedMs + 3_500,
    onArrive: request.onArrive,
  };
}

function advanceGuidedPath(
  task: NoxTravelTask,
  companion: CompanionController,
  anchor: CompanionAnchor,
  elapsedMs: number,
  nowMs: number,
): boolean {
  const path = task.path;
  if (!path) return false;
  const feetViewport = toViewportPoint(anchor.feet);
  const movedPx = Math.hypot(feetViewport.x - path.start.x, feetViewport.y - path.start.y);
  const isAirborne = anchor.moveName === 'fly' || anchor.moveName === 'dash' || movedPx >= NOX_FLIGHT_TAKEOFF_DISPLACEMENT_PX;
  if (task.stage === 'takeoff' && isAirborne) {
    task.stage = 'cruise';
    task.progress = Math.max(task.progress, Math.min(0.85, movedPx / Math.max(1, path.estimatedLengthPx)));
  }
  if (task.stage === 'cruise') task.progress = advanceFlightProgress(path, task.progress, elapsedMs);
  if (task.progress >= 1 || nowMs >= task.deadlineMs) {
    companion.perchAt(toStagePerch(path.end));
    if (!task.onArrive) return true;
    task.stage = 'settling';
    task.path = null;
    task.deadlineMs = nowMs + NOX_ARRIVAL_FALLBACK_MS;
    return false;
  }
  companion.perchAt(toStagePerch(computeFlightCarrot(path, task.progress, task.stage === 'cruise', window.innerWidth, window.innerHeight)));
  return false;
}

export function createNoxFlightDriver(): NoxFlightDriver {
  let activeTask: NoxTravelTask | null = null;
  let cachedNest: CompanionNest = { x: 180, y: 28, facing: 'right' };
  let isRailCollapsed = false;

  function measureNest(nestElement: Element | null): { nest: CompanionNest; isRailCollapsed: boolean } {
    isRailCollapsed = document.getElementById('app-body')?.hasAttribute('data-rail-collapsed') === true;
    cachedNest = computeNestTarget(boundsOf(nestElement), window.innerWidth);
    return { nest: cachedNest, isRailCollapsed };
  }

  return {
    measureNest,
    getCachedNest: () => ({ nest: cachedNest, isRailCollapsed }),
    measureRafterPerches: () => queryRafterPerches(cachedNest),
    sessionTargetFor: (sessionId, nestElement) =>
      computeSessionTarget(
        boundsOf(resolveSessionElement(sessionId)),
        boundsOf(document.querySelector('.attention-banner')),
        measureNest(nestElement).nest,
        window.innerWidth,
        window.innerHeight,
      ),
    isTraveling: () => activeTask !== null,
    cancel: () => { activeTask = null; },
    startGuidedFlight(request) {
      const nextTask = buildGuidedTask(request, cachedNest);
      if (!nextTask) return false;
      activeTask = nextTask;
      return true;
    },
    waitForSettlement(targetStage, radius, onArrive) {
      activeTask = { stage: 'settling', path: null, progress: 1, settleTargetStage: targetStage, settleRadius: radius, deadlineMs: clock.nowMs() + NOX_ARRIVAL_FALLBACK_MS, onArrive };
    },
    step(companion, anchor, elapsedMs, nowMs) {
      if (!activeTask) return;
      if (activeTask.stage !== 'settling') {
        if (advanceGuidedPath(activeTask, companion, anchor, elapsedMs, nowMs)) activeTask = null;
        return;
      }
      const distance = Math.hypot(anchor.feet.x - activeTask.settleTargetStage.x, anchor.feet.y - activeTask.settleTargetStage.y);
      if (!(distance <= activeTask.settleRadius && anchor.moveName === 'perch') && nowMs < activeTask.deadlineMs) return;
      const arrivalAction = activeTask.onArrive;
      activeTask = null;
      arrivalAction?.();
    },
  };
}
