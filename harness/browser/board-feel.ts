import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from 'playwright-core';
import type { Viewport } from './cases-core.ts';
import type { Board } from '../../shared/contracts/whiteboard.ts';
import { BOX_LAYER, RECT_FLOATS } from '../../public/whiteboard/board-gl-scene.ts';
import {
  BOARD_FEEL_ELEMENT_COUNT,
  FIRST_INK_BUDGET_MS,
  GESTURE_P95_FRAME_BUDGET_MS,
  INK_GAP_BUDGET_PX,
  INK_SPEED_PX_PER_SECOND,
  NOTE_CARET_BUDGET_MS,
  SELECTION_OUTLINE_BUDGET_MS,
  TRACKING_FRAME_BUDGET,
  ZOOM_ANCHOR_DRIFT_BUDGET_PX,
} from './board-budgets.ts';
import {
  LARGE_MOVE_BOARD_TITLE,
  boardOf,
  cameraOf,
  centerOf,
  clipboardEventText,
  controlReplyOf,
  createBoardOverControl,
  openBoardTitle,
  pinchOn,
  scaleBoardPuts,
  sceneBuildsOf,
  screenRectOn,
  shownBoardOf,
  startFrameRecorder,
  stopFrameRecorder,
} from './boards.ts';
import { pollFor } from './review-changes.ts';
import { WHITEBOARD_LIMITS } from '../../shared/whiteboard-constants.ts';
import { layoutBoard } from '../../shared/whiteboard-layout-core.ts';
import { pointsOfPath } from '../../shared/whiteboard-route-core.ts';

type BoardFeelRowId = 'B1' | 'B2' | 'B3' | 'B4' | 'B5' | 'B6' | 'B7' | 'B8' | 'B9';
type MeasurementUnit = 'px' | 'ms' | 'frames';

interface BoardFeelMeasurement {
  row: BoardFeelRowId;
  what: string;
  measured: number;
  budget: number;
  unit: MeasurementUnit;
}

interface FeelBoard {
  page: Page;
  panel: Locator;
  panelSelector: string;
  boardId: string;
  viewportName: string;
  isPhone: boolean;
}

interface ScreenPoint {
  x: number;
  y: number;
}

interface PointerDriver {
  press: (at: ScreenPoint) => Promise<void>;
  moveTo: (at: ScreenPoint) => Promise<void>;
  release: () => Promise<void>;
}

interface PreviewSample {
  at: number;
  minX: number;
  minY: number;
}

interface TrackingResult {
  framesToTrack: number[];
  moves: number;
  fullyCheckedMoves: number;
  maxOffsetPx: number;
  lastPreview: PreviewSample | null;
}

interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ScreenBox {
  id: string;
  title: string;
  rect: ScreenRect;
  angle: number;
}

interface ScreenFrame {
  id: string;
  rect: ScreenRect;
}

const MAX_TRACKING_FRAMES = 10;
const GESTURE_FRAME_COUNT = 75;
const MIN_FRAMES_FOR_P95 = 60;
const WORKING_ZOOM = 0.55;
const MAX_ZOOM_IN_NOTCHES = 80;
const SETTLE_TIMEOUT_MS = 10000;
const SETTLED_FOR_MS = 250;
const VIEWPORT_MARGIN_PX = 16;
const STACKED_BOX_EVERY = 10;
const PAN_STEP_PX = 3;
const MIN_WHEEL_ZOOM_FACTOR = 1.05;
const MIN_PINCH_ZOOM_FACTOR = 1.5;
const SELECTION_TIMEOUT_MS = 1000;
const FEEL_FRAME_ID = 'feel-frame';
const WIRE_CLEARANCE_PX = 12;
const TURNED_BOX_IDS = { upright: 'feel-turned-upright', slanted: 'feel-turned-slanted' };
const TAP_HOLD_MS = 80;
const SIGNAL_TIMEOUT_MS = 1000;
const SAVE_TIMEOUT_MS = 15000;
const TYPED_NOTE_TEXT = 'Feel';
const NOTE_DIALOG_FIELD_SELECTOR = '[role="dialog"] input, [role="dialog"] textarea';
const INK_SAMPLE_SPACING_MS = 2;
const INK_BURST_SPACING_MS = 16;
const INK_STROKE_LENGTH_PX = 640;
const INK_SPEED_TOLERANCE = 0.2;
const MIN_SAMPLES_PER_MOVE = 2;
const INK_GAP_PRECISION_PX = 0.01;
const INK_LONG_STROKE_LAPS = 10;
const INK_LONG_STROKE_LAP_STEP_PX = 12;
const UNDO_STROKE_LENGTH_PX = 40;
const UNDO_ERASE_REACH_PX = 12;
const LIFT_HOLD_WAIT_MS = 450;
const DRAG_LEAD_PX = 8;
const MIN_FULLY_CHECKED_MOVE_SHARE = 0.9;
const CDP_CONTROL_MODIFIER = 2;

function formatMeasured(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function reportMeasurement(feel: FeelBoard, measurement: BoardFeelMeasurement): string {
  const line = `${measurement.row} ${feel.viewportName} ${measurement.what} ${formatMeasured(measurement.measured)} ${measurement.unit} (budget ${measurement.budget} ${measurement.unit})`;
  console.log(line);
  return line;
}

function assertWithinBudget(feel: FeelBoard, measurement: BoardFeelMeasurement): string {
  const line = reportMeasurement(feel, measurement);
  assert.ok(measurement.measured <= measurement.budget, `${line}: over budget`);
  return line;
}

function reportNotOffered(feel: FeelBoard, row: BoardFeelRowId, what: string, shownBy: string): string {
  const line = `${row} ${what} not offered on ${feel.viewportName} (${shownBy})`;
  console.log(line);
  return line;
}

function reportFact(feel: FeelBoard, row: BoardFeelRowId, fact: string): string {
  const line = `${row} ${feel.viewportName} ${fact}`;
  console.log(line);
  return line;
}

async function nextFrame(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
}

function openOf(feel: FeelBoard): { page: Page; panel: Locator; boardId: string } {
  return { page: feel.page, panel: feel.panel, boardId: feel.boardId };
}

function mouseDriver(page: Page, button: 'left' | 'middle'): PointerDriver {
  return {
    press: async (at) => {
      await page.mouse.move(at.x, at.y);
      await page.mouse.down({ button });
    },
    moveTo: (at) => page.mouse.move(at.x, at.y),
    release: () => page.mouse.up({ button }),
  };
}

async function touchDriver(page: Page, modifiers = 0): Promise<PointerDriver> {
  const session = await page.context().newCDPSession(page);
  return {
    press: async (at) => {
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y, id: 1 }], modifiers });
    },
    moveTo: async (at) => {
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y: at.y, id: 1 }], modifiers });
    },
    release: async () => {
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], modifiers });
      await session.detach();
    },
  };
}

async function movePaced(page: Page, driver: PointerDriver, from: ScreenPoint, to: ScreenPoint, frameCount: number): Promise<void> {
  for (let step = 1; step <= frameCount; step += 1) {
    await driver.moveTo({ x: from.x + ((to.x - from.x) * step) / frameCount, y: from.y + ((to.y - from.y) * step) / frameCount });
    await nextFrame(page);
  }
}

async function waitForSceneToSettle(feel: FeelBoard): Promise<void> {
  let lastSceneBuilds = await sceneBuildsOf(feel.panel);
  let stableSinceAt = Date.now();
  await pollFor('board scene builds settle', SETTLE_TIMEOUT_MS, async () => {
    const currentSceneBuilds = await sceneBuildsOf(feel.panel);
    if (currentSceneBuilds !== lastSceneBuilds) {
      lastSceneBuilds = currentSceneBuilds;
      stableSinceAt = Date.now();
      return null;
    }
    return Date.now() - stableSinceAt >= SETTLED_FOR_MS ? true : null;
  });
}

async function installPaintObserver(page: Page): Promise<void> {
  await page.evaluate(({ rectFloats, boxLayer }) => {
    const observed = { previews: [] as { at: number; minX: number; minY: number }[] };
    Reflect.set(window, 'harnessBoardFeel', observed);
    const post = Worker.prototype.postMessage;
    Reflect.set(Worker.prototype, 'postMessage', function postObserved(this: Worker, ...posted: unknown[]): void {
      const message: unknown = posted[0];
      const kind = typeof message === 'object' && message !== null && 'kind' in message ? message.kind : null;
      const entries = kind === 'preview' && typeof message === 'object' && message !== null && 'entries' in message && Array.isArray(message.entries) ? message.entries : [];
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      for (const entry of entries as { layer: number; parts: { rects: Float32Array }[] }[]) {
        if (entry.layer !== boxLayer) continue;
        for (const part of entry.parts) {
          for (let at = 0; at < part.rects.length; at += rectFloats) {
            minX = Math.min(minX, part.rects[at] ?? minX);
            minY = Math.min(minY, part.rects[at + 1] ?? minY);
          }
        }
      }
      if (Number.isFinite(minX)) observed.previews.push({ at: performance.now(), minX, minY });
      Reflect.apply(post, this, posted);
    });
  }, { rectFloats: RECT_FLOATS, boxLayer: BOX_LAYER });
}

async function openFeelBoard(page: Page, viewport: Viewport): Promise<FeelBoard> {
  await page.locator('#loading-screen').waitFor({ state: 'hidden' });
  const boardId = await createBoardOverControl(page, LARGE_MOVE_BOARD_TITLE);
  for (const ops of scaleBoardPuts(BOARD_FEEL_ELEMENT_COUNT)) await controlReplyOf(page, 'whiteboard-op', { boardId, ops });
  const isPhone = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  const panelSelector = isPhone ? '.boards-view' : '#focus-center';
  if (isPhone) await page.locator('.phone-nav > .phone-nav-item[data-screen="boards"]').click();
  if (!isPhone) await page.locator(`.focus-rail .session-row[data-board-id="${boardId}"]`).click();
  const panel = page.locator(panelSelector);
  await openBoardTitle(panel, LARGE_MOVE_BOARD_TITLE).waitFor();
  await page.waitForFunction((selector) => {
    const canvas = document.querySelector<HTMLCanvasElement>(`${selector} canvas[data-drawn-elements]`);
    return Number(canvas?.dataset.drawnElements ?? 0) + Number(canvas?.dataset.drawnBlocks ?? 0) > 0;
  }, panelSelector, { timeout: 30000 });
  const feel: FeelBoard = { page, panel, panelSelector, boardId, viewportName: viewport.name, isPhone };
  const board = await shownBoardOf(openOf(feel));
  assert.equal(board.elements.size, BOARD_FEEL_ELEMENT_COUNT, `the board feel board holds ${BOARD_FEEL_ELEMENT_COUNT} elements`);
  await installPaintObserver(page);
  return feel;
}

function isStackedBoxId(boxId: string): boolean {
  return Number(boxId.slice(1)) % STACKED_BOX_EVERY === 0;
}

async function viewportBoxOf(feel: FeelBoard): Promise<{ x: number; y: number; width: number; height: number }> {
  const viewportBox = await feel.panel.locator('.wb-viewport').boundingBox();
  assert.ok(viewportBox, 'the board viewport is on screen');
  return viewportBox;
}

async function isUncoveredAt(feel: FeelBoard, points: readonly ScreenPoint[]): Promise<boolean[]> {
  return feel.page.evaluate(({ selector, candidates }) => candidates.map((point) => {
    const topmost = document.elementFromPoint(point.x, point.y);
    return topmost !== null && topmost.closest(`${selector} .wb-viewport`) !== null;
  }), { selector: feel.panelSelector, candidates: [...points] });
}

function distanceToSegment(point: ScreenPoint, from: ScreenPoint, to: ScreenPoint): number {
  const deltaX = to.x - from.x;
  const deltaY = to.y - from.y;
  const lengthSquared = deltaX * deltaX + deltaY * deltaY;
  const along = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - from.x) * deltaX + (point.y - from.y) * deltaY) / lengthSquared));
  return Math.hypot(point.x - (from.x + along * deltaX), point.y - (from.y + along * deltaY));
}

async function wireClearanceOf(feel: FeelBoard): Promise<(point: ScreenPoint) => boolean> {
  const board = await shownBoardOf(openOf(feel));
  const camera = await cameraOf(openOf(feel));
  const toScreen = (point: ScreenPoint) => ({ x: camera.left + camera.translateX + point.x * camera.scale, y: camera.top + camera.translateY + point.y * camera.scale });
  const wireSegments = layoutBoard(board).elements.flatMap((laidOut) => {
    if (laidOut.kind !== 'wire') return [];
    const points = pointsOfPath(laidOut.path).map(toScreen);
    return points.slice(1).map((to, index) => ({ from: points[index] ?? to, to }));
  });
  return (point) => wireSegments.every((segment) => distanceToSegment(point, segment.from, segment.to) > WIRE_CLEARANCE_PX);
}

async function boxClearanceOf(feel: FeelBoard): Promise<(point: ScreenPoint) => boolean> {
  const board = await shownBoardOf(openOf(feel));
  const camera = await cameraOf(openOf(feel));
  const boxRects = layoutBoard(board).elements.flatMap((laidOut) => (laidOut.kind === 'box' || laidOut.kind === 'frame' ? [screenRectOn(camera, laidOut)] : []));
  return (point) => boxRects.every((rect) => point.x < rect.x - 6 || point.x > rect.x + rect.width + 6 || point.y < rect.y - 6 || point.y > rect.y + rect.height + 6);
}

async function emptyPointNear(feel: FeelBoard, preferred: ScreenPoint, isWanted: (point: ScreenPoint) => boolean = () => true): Promise<ScreenPoint> {
  const viewportBox = await viewportBoxOf(feel);
  const isClearOfWires = await wireClearanceOf(feel);
  const isClearOfBoxes = await boxClearanceOf(feel);
  const isInViewport = (point: ScreenPoint) => point.x > viewportBox.x + VIEWPORT_MARGIN_PX && point.y > viewportBox.y + VIEWPORT_MARGIN_PX && point.x < viewportBox.x + viewportBox.width - VIEWPORT_MARGIN_PX && point.y < viewportBox.y + viewportBox.height - VIEWPORT_MARGIN_PX;
  const candidates: ScreenPoint[] = [];
  for (let radius = 0; radius <= 400; radius += 8) {
    for (let turn = 0; turn < 16; turn += 1) {
      const angle = (turn / 16) * Math.PI * 2;
      const point = { x: preferred.x + Math.cos(angle) * radius, y: preferred.y + Math.sin(angle) * radius };
      if (isWanted(point) && isInViewport(point) && isClearOfBoxes(point) && isClearOfWires(point)) candidates.push(point);
    }
  }
  const isUncovered = await isUncoveredAt(feel, candidates);
  const found = candidates.find((_point, index) => isUncovered[index]);
  assert.ok(found, `an empty board point near ${JSON.stringify(preferred)} on ${feel.viewportName}`);
  return found;
}

async function showWorkingView(feel: FeelBoard, row: BoardFeelRowId): Promise<void> {
  const { page, panel } = feel;
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  await nextFrame(page);
  const viewportBox = await viewportBoxOf(feel);
  const camera = await cameraOf(openOf(feel));
  const board = await boardOf(openOf(feel));
  const gridCenters = layoutBoard(board).elements.flatMap((laidOut) => (laidOut.kind === 'box' && !isStackedBoxId(laidOut.id) ? [centerOf(screenRectOn(camera, laidOut))] : []))
    .filter((center) => center.x > viewportBox.x && center.y > viewportBox.y && center.x < viewportBox.x + viewportBox.width && center.y < viewportBox.y + viewportBox.height);
  const zoomAnchor = gridCenters[Math.floor(gridCenters.length / 2)] ?? centerOf(viewportBox);
  await page.mouse.move(zoomAnchor.x, zoomAnchor.y);
  await page.keyboard.down('Control');
  for (let notch = 0; notch < MAX_ZOOM_IN_NOTCHES && (await cameraOf(openOf(feel))).scale < WORKING_ZOOM; notch += 1) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  const reachedScale = (await cameraOf(openOf(feel))).scale;
  assert.ok(reachedScale >= WORKING_ZOOM, `${row} ${feel.viewportName}: ${MAX_ZOOM_IN_NOTCHES} ctrl+wheel notches left the zoom at ${reachedScale}, from ${camera.scale} after Fit, short of the working zoom ${WORKING_ZOOM}`);
  await waitForSceneToSettle(feel);
}

function boardPointUnder(camera: Awaited<ReturnType<typeof cameraOf>>, client: ScreenPoint): ScreenPoint {
  return { x: (client.x - camera.left - camera.translateX) / camera.scale, y: (client.y - camera.top - camera.translateY) / camera.scale };
}

async function anchorDriftPx(feel: FeelBoard, anchor: ScreenPoint, boardPointBefore: ScreenPoint): Promise<number> {
  await nextFrame(feel.page);
  const camera = await cameraOf(openOf(feel));
  const boardPointAfter = boardPointUnder(camera, anchor);
  return Math.hypot(boardPointAfter.x - boardPointBefore.x, boardPointAfter.y - boardPointBefore.y) * camera.scale;
}

function assertZoomChanged(feel: FeelBoard, row: BoardFeelRowId, what: string, fromScale: number, toScale: number, leastFactor: number): void {
  const changeFactor = Math.max(toScale / fromScale, fromScale / toScale);
  assert.ok(changeFactor >= leastFactor, `${row} ${feel.viewportName} ${what}: the zoom went from ${fromScale} to ${toScale}, a ${changeFactor.toFixed(3)} times change, less than ${leastFactor} times`);
}

async function maxDriftOverWheel(feel: FeelBoard, what: string, anchor: ScreenPoint, deltaY: number, eventCount: number): Promise<number> {
  const { page } = feel;
  const startScale = (await cameraOf(openOf(feel))).scale;
  const boardPointBefore = boardPointUnder(await cameraOf(openOf(feel)), anchor);
  let maxDriftPx = 0;
  let sequenceStartScale = startScale;
  await page.mouse.move(anchor.x, anchor.y);
  await page.keyboard.down('Control');
  for (const direction of [-1, 1]) {
    for (let event = 0; event < eventCount; event += 1) {
      await page.mouse.wheel(0, deltaY * direction);
      maxDriftPx = Math.max(maxDriftPx, await anchorDriftPx(feel, anchor, boardPointBefore));
    }
    const sequenceEndScale = (await cameraOf(openOf(feel))).scale;
    assertZoomChanged(feel, 'B1', `${what} ${direction < 0 ? 'in' : 'out'}`, sequenceStartScale, sequenceEndScale, MIN_WHEEL_ZOOM_FACTOR);
    sequenceStartScale = sequenceEndScale;
  }
  await page.keyboard.up('Control');
  return maxDriftPx;
}

async function measureWheelZoom(feel: FeelBoard): Promise<string[]> {
  await showWorkingView(feel, 'B1');
  const viewportBox = await viewportBoxOf(feel);
  const anchor = { x: viewportBox.x + viewportBox.width * 0.6, y: viewportBox.y + viewportBox.height * 0.5 };
  const wheelDriftPx = await maxDriftOverWheel(feel, 'ctrl+wheel zoom', anchor, 100, 5);
  const pinchDriftPx = await maxDriftOverWheel(feel, 'trackpad pinch zoom', anchor, 5, 20);
  return [
    assertWithinBudget(feel, { row: 'B1', what: 'ctrl+wheel zoom anchor drift', measured: wheelDriftPx, budget: ZOOM_ANCHOR_DRIFT_BUDGET_PX, unit: 'px' }),
    assertWithinBudget(feel, { row: 'B1', what: 'trackpad pinch zoom anchor drift', measured: pinchDriftPx, budget: ZOOM_ANCHOR_DRIFT_BUDGET_PX, unit: 'px' }),
  ];
}

async function measureTouchPinch(feel: FeelBoard): Promise<string[]> {
  await showWorkingView(feel, 'B2');
  const viewportBox = await viewportBoxOf(feel);
  const midpoint = { x: viewportBox.x + viewportBox.width * 0.5, y: viewportBox.y + viewportBox.height * 0.5 };
  const cameraBefore = await cameraOf(openOf(feel));
  const boardPointBefore = boardPointUnder(cameraBefore, midpoint);
  await pinchOn(feel.page, midpoint, 80, 160);
  const outDriftPx = await anchorDriftPx(feel, midpoint, boardPointBefore);
  const spreadScale = (await cameraOf(openOf(feel))).scale;
  assertZoomChanged(feel, 'B2', 'touch pinch apart', cameraBefore.scale, spreadScale, MIN_PINCH_ZOOM_FACTOR);
  await pinchOn(feel.page, midpoint, 160, 80);
  const inDriftPx = await anchorDriftPx(feel, midpoint, boardPointBefore);
  assertZoomChanged(feel, 'B2', 'touch pinch together', spreadScale, (await cameraOf(openOf(feel))).scale, MIN_PINCH_ZOOM_FACTOR);
  return [assertWithinBudget(feel, { row: 'B2', what: 'touch pinch midpoint drift', measured: Math.max(outDriftPx, inDriftPx), budget: ZOOM_ANCHOR_DRIFT_BUDGET_PX, unit: 'px' })];
}

async function startTracking(feel: FeelBoard, dragStart: { client: ScreenPoint; scale: number; restingCorner: ScreenPoint } | null): Promise<void> {
  await feel.page.evaluate(({ selector, start, maxFrames }) => {
    const world = document.querySelector<HTMLElement>(`${selector} .wb-world`);
    const observed = Reflect.get(window, 'harnessBoardFeel') as { previews: { at: number; minX: number; minY: number }[] };
    const tracker = { framesToTrack: [] as number[], moves: 0, fullyCheckedMoves: 0, maxOffsetPx: 0, stop: () => {} };
    Reflect.set(window, 'harnessBoardFeelTracker', tracker);
    const translateOf = () => {
      const match = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\) scale\(([\d.e-]+)\)/.exec(world?.style.transform ?? '');
      return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
    };
    const record = (frame: number, isHeld: () => boolean) => requestAnimationFrame(() => {
      if (isHeld()) {
        tracker.framesToTrack.push(frame);
        return;
      }
      if (frame >= maxFrames) {
        tracker.framesToTrack.push(maxFrames + 1);
        return;
      }
      record(frame + 1, isHeld);
    });
    if (start) {
      const onPreviewMove = (event: PointerEvent) => {
        const isSnapped = document.querySelector(`${selector} .wb-snap-guide`) !== null;
        tracker.moves += 1;
        if (!isSnapped) tracker.fullyCheckedMoves += 1;
        const movedAt = performance.now();
        const expected = { x: start.restingCorner.x + Math.round((event.clientX - start.client.x) / start.scale), y: start.restingCorner.y + Math.round((event.clientY - start.client.y) / start.scale) };
        let isOffsetMeasured = false;
        record(1, () => {
          const latest = observed.previews.at(-1);
          if (!latest || latest.at < movedAt) return false;
          if (isSnapped) return true;
          const offsetUnits = Math.hypot(latest.minX - expected.x, latest.minY - expected.y);
          if (!isOffsetMeasured) tracker.maxOffsetPx = Math.max(tracker.maxOffsetPx, offsetUnits * start.scale);
          isOffsetMeasured = true;
          return offsetUnits < 0.5;
        });
      };
      window.addEventListener('pointermove', onPreviewMove);
      tracker.stop = () => window.removeEventListener('pointermove', onPreviewMove);
      return;
    }
    const startTranslate = translateOf();
    let downClient: { x: number; y: number } | null = null;
    let isMoving = false;
    const wheelSum = { x: 0, y: 0 };
    const isAt = (expected: { x: number; y: number }) => () => {
      const now = translateOf();
      return now !== null && Math.abs(now.x - expected.x) < 0.5 && Math.abs(now.y - expected.y) < 0.5;
    };
    const onDown = (event: PointerEvent) => {
      downClient = { x: event.clientX, y: event.clientY };
    };
    const onCameraMove = (event: PointerEvent) => {
      const now = translateOf();
      if (!downClient || !startTranslate || !now) return;
      if (!isMoving && now.x === startTranslate.x && now.y === startTranslate.y) return;
      isMoving = true;
      record(1, isAt({ x: startTranslate.x + event.clientX - downClient.x, y: startTranslate.y + event.clientY - downClient.y }));
    };
    const onWheel = (event: WheelEvent) => {
      if (!startTranslate) return;
      wheelSum.x += event.deltaX;
      wheelSum.y += event.deltaY;
      record(1, isAt({ x: startTranslate.x - wheelSum.x, y: startTranslate.y - wheelSum.y }));
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointermove', onCameraMove);
    window.addEventListener('wheel', onWheel);
    tracker.stop = () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointermove', onCameraMove);
      window.removeEventListener('wheel', onWheel);
    };
  }, { selector: feel.panelSelector, start: dragStart, maxFrames: MAX_TRACKING_FRAMES });
}

async function stopTracking(feel: FeelBoard): Promise<TrackingResult> {
  await nextFrame(feel.page);
  await nextFrame(feel.page);
  return feel.page.evaluate(() => {
    const tracker = Reflect.get(window, 'harnessBoardFeelTracker') as { framesToTrack: number[]; moves: number; fullyCheckedMoves: number; maxOffsetPx: number; stop: () => void };
    const observed = Reflect.get(window, 'harnessBoardFeel') as { previews: { at: number; minX: number; minY: number }[] };
    tracker.stop();
    return { framesToTrack: tracker.framesToTrack, moves: tracker.moves, fullyCheckedMoves: tracker.fullyCheckedMoves, maxOffsetPx: tracker.maxOffsetPx, lastPreview: observed.previews.at(-1) ?? null };
  });
}

function trackingFramesOf(row: BoardFeelRowId, what: string, tracking: TrackingResult): BoardFeelMeasurement {
  assert.ok(tracking.framesToTrack.length > 0, `${row} ${what}: the gesture gave tracking samples`);
  return { row, what, measured: Math.max(...tracking.framesToTrack), budget: TRACKING_FRAME_BUDGET, unit: 'frames' };
}

function previewTrackingOf(row: BoardFeelRowId, what: string, tracking: TrackingResult): BoardFeelMeasurement {
  const lateMoveNumbers = tracking.framesToTrack.flatMap((frames, index) => (frames > TRACKING_FRAME_BUDGET ? [`#${index + 1}`] : []));
  return trackingFramesOf(row, `${what} (preview off the pointer by up to ${formatMeasured(tracking.maxOffsetPx)} px; ${tracking.fullyCheckedMoves} of ${tracking.moves} moves checked on both axes; late moves ${lateMoveNumbers.join(' ') || 'none'})`, tracking);
}

function assertMovesChecked(feel: FeelBoard, row: BoardFeelRowId, tracking: TrackingResult): void {
  assert.ok(tracking.fullyCheckedMoves >= tracking.moves * MIN_FULLY_CHECKED_MOVE_SHARE, `${row} ${feel.viewportName}: only ${tracking.fullyCheckedMoves} of ${tracking.moves} moves had both axes checked, at least ${MIN_FULLY_CHECKED_MOVE_SHARE * 100}% are needed`);
}

function p95Of(row: BoardFeelRowId, what: string, frames: { p95Ms: number; frames: number }): BoardFeelMeasurement {
  assert.ok(frames.frames >= MIN_FRAMES_FOR_P95, `${row} ${what}: the gesture gave ${frames.frames} frames, at least ${MIN_FRAMES_FOR_P95} are needed for a 95th percentile`);
  return { row, what, measured: frames.p95Ms, budget: GESTURE_P95_FRAME_BUDGET_MS, unit: 'ms' };
}

async function measurePanGesture(feel: FeelBoard, what: string, gesture: (from: ScreenPoint, to: ScreenPoint) => Promise<void>): Promise<string[]> {
  const viewportBox = await viewportBoxOf(feel);
  const from = await emptyPointNear(feel, { x: viewportBox.x + viewportBox.width * 0.7, y: viewportBox.y + viewportBox.height * 0.6 });
  const to = { x: from.x - PAN_STEP_PX * GESTURE_FRAME_COUNT * 0.8, y: from.y - PAN_STEP_PX * GESTURE_FRAME_COUNT * 0.4 };
  await startFrameRecorder(feel.page);
  await startTracking(feel, null);
  await gesture(from, to);
  const tracking = await stopTracking(feel);
  const frames = await stopFrameRecorder(feel.page);
  return [
    assertWithinBudget(feel, trackingFramesOf('B3', `${what} pan frames until the camera follows`, tracking)),
    assertWithinBudget(feel, p95Of('B3', `${what} pan p95 frame`, frames)),
  ];
}

async function measurePan(feel: FeelBoard): Promise<string[]> {
  const { page, panel } = feel;
  await showWorkingView(feel, 'B3');
  const lines: string[] = [];
  const pressAndMove = async (driver: PointerDriver, from: ScreenPoint, to: ScreenPoint) => {
    await driver.press(from);
    await movePaced(page, driver, from, to, GESTURE_FRAME_COUNT);
    await driver.release();
  };
  if (feel.isPhone) {
    lines.push(reportNotOffered(feel, 'B3', 'space-drag pan', 'needs a keyboard; the only path is the viewport keydown at public/whiteboard/board-edit.ts:1335'));
    lines.push(reportNotOffered(feel, 'B3', 'middle-drag pan', 'mouse buttons only, public/whiteboard/board-edit.ts:703'));
    lines.push(reportNotOffered(feel, 'B3', 'hand tool pan', 'the tools island is hidden on phone, public/whiteboard/whiteboard.css:847'));
  }
  if (!feel.isPhone) {
    lines.push(...await measurePanGesture(feel, 'space-drag', async (from, to) => {
      await panel.locator('.wb-viewport').focus();
      await page.keyboard.down('Space');
      await pressAndMove(mouseDriver(page, 'left'), from, to);
      await page.keyboard.up('Space');
    }));
    lines.push(...await measurePanGesture(feel, 'middle-drag', (from, to) => pressAndMove(mouseDriver(page, 'middle'), from, to)));
    lines.push(...await measurePanGesture(feel, 'hand tool', async (from, to) => {
      await panel.locator('.wb-viewport').focus();
      await page.keyboard.press('h');
      await pressAndMove(mouseDriver(page, 'left'), from, to);
      await panel.locator('.wb-viewport').focus();
      await page.keyboard.press('Escape');
    }));
  }
  lines.push(...await measurePanGesture(feel, 'two-finger scroll', async (from) => {
    await page.mouse.move(from.x, from.y);
    for (let step = 0; step < GESTURE_FRAME_COUNT; step += 1) {
      await page.mouse.wheel(PAN_STEP_PX * 0.8, PAN_STEP_PX * 0.4);
      await nextFrame(page);
    }
  }));
  lines.push(...await measurePanGesture(feel, 'touch drag', async (from, to) => pressAndMove(await touchDriver(page), from, to)));
  return lines;
}

async function observeDecorationPosts(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (Reflect.get(window, 'harnessDecorationPosts')) return;
    const observed = { postedAt: [] as number[] };
    Reflect.set(window, 'harnessDecorationPosts', observed);
    const post = Worker.prototype.postMessage;
    Reflect.set(Worker.prototype, 'postMessage', function postObserved(this: Worker, ...posted: unknown[]): void {
      const message: unknown = posted[0];
      const isDecorations = typeof message === 'object' && message !== null && 'kind' in message && message.kind === 'decorations';
      if (isDecorations) observed.postedAt.push(performance.now());
      Reflect.apply(post, this, posted);
    });
  });
}

async function boxesOnScreen(feel: FeelBoard): Promise<ScreenBox[]> {
  const board = await shownBoardOf(openOf(feel));
  const camera = await cameraOf(openOf(feel));
  const viewportBox = await viewportBoxOf(feel);
  const viewportCenter = centerOf(viewportBox);
  const onScreen = layoutBoard(board).elements.flatMap((laidOut) => {
    if (laidOut.kind !== 'box' || isStackedBoxId(laidOut.id)) return [];
    const rect = screenRectOn(camera, laidOut);
    const isInside = rect.x > viewportBox.x + VIEWPORT_MARGIN_PX && rect.y > viewportBox.y + VIEWPORT_MARGIN_PX
      && rect.x + rect.width < viewportBox.x + viewportBox.width - VIEWPORT_MARGIN_PX && rect.y + rect.height < viewportBox.y + viewportBox.height - VIEWPORT_MARGIN_PX;
    const stored = board.elements.get(laidOut.id);
    return isInside && stored?.kind === 'box' ? [{ id: laidOut.id, title: stored.title, rect, angle: stored.angle ?? 0 }] : [];
  });
  const distanceToCenter = (box: ScreenBox) => Math.hypot(centerOf(box.rect).x - viewportCenter.x, centerOf(box.rect).y - viewportCenter.y);
  const byDistance = onScreen.sort((first, second) => distanceToCenter(first) - distanceToCenter(second));
  const isUncovered = await isUncoveredAt(feel, byDistance.map((box) => centerOf(box.rect)));
  return byDistance.filter((_box, index) => isUncovered[index]);
}

async function wiredBoxIdsOf(feel: FeelBoard): Promise<Set<string>> {
  const board = await shownBoardOf(openOf(feel));
  return new Set([...board.elements.values()].flatMap((element) => (element.kind === 'wire' ? [element.from, element.to].filter((end) => typeof end === 'string') : [])));
}

function rightNeighbourOf(boxes: readonly ScreenBox[], box: ScreenBox): ScreenBox | undefined {
  const isSameRow = (other: ScreenBox) => Math.abs(other.rect.y - box.rect.y) < box.rect.height / 2;
  return boxes.filter((other) => other.id !== box.id && isSameRow(other) && other.rect.x > box.rect.x + box.rect.width).sort((left, right) => left.rect.x - right.rect.x)[0];
}

function threeSideBySide(boxes: readonly ScreenBox[], isEligible: (left: ScreenBox, middle: ScreenBox) => boolean): [ScreenBox, ScreenBox, ScreenBox] | null {
  for (const left of boxes) {
    const middle = rightNeighbourOf(boxes, left);
    const right = middle ? rightNeighbourOf(boxes, middle) : undefined;
    if (middle && right && isEligible(left, middle)) return [left, middle, right];
  }
  return null;
}

function isOverlapping(first: ScreenRect, second: ScreenRect): boolean {
  return first.x < second.x + second.width && second.x < first.x + first.width && first.y < second.y + second.height && second.y < first.y + first.height;
}

function cornersOf(rect: ScreenRect): ScreenPoint[] {
  return [{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height }, { x: rect.x, y: rect.y + rect.height }];
}

function turnedCornersOf(box: ScreenBox): ScreenPoint[] {
  const center = centerOf(box.rect);
  const radians = (box.angle * Math.PI) / 180;
  return cornersOf(box.rect).map((corner) => ({
    x: center.x + (corner.x - center.x) * Math.cos(radians) - (corner.y - center.y) * Math.sin(radians),
    y: center.y + (corner.x - center.x) * Math.sin(radians) + (corner.y - center.y) * Math.cos(radians),
  }));
}

function isDrawnBoxTouching(box: ScreenBox, area: ScreenRect): boolean {
  const radians = (box.angle * Math.PI) / 180;
  const axes = [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: Math.cos(radians), y: Math.sin(radians) }, { x: -Math.sin(radians), y: Math.cos(radians) }];
  const boxCorners = turnedCornersOf(box);
  const areaCorners = cornersOf(area);
  return axes.every((axis) => {
    const boxProjections = boxCorners.map((corner) => corner.x * axis.x + corner.y * axis.y);
    const areaProjections = areaCorners.map((corner) => corner.x * axis.x + corner.y * axis.y);
    return Math.min(...boxProjections) < Math.max(...areaProjections) && Math.min(...areaProjections) < Math.max(...boxProjections);
  });
}

function isContaining(outer: ScreenRect, inner: ScreenRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function rectBetween(start: ScreenPoint, end: ScreenPoint): ScreenRect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) };
}

async function clearSelection(feel: FeelBoard): Promise<void> {
  await feel.panel.locator('.wb-viewport').focus();
  await feel.page.keyboard.press('Escape');
  await feel.panel.locator('.wb-inspect').waitFor({ state: 'hidden' });
}

async function selectedIdsOf(feel: FeelBoard): Promise<string[]> {
  await feel.panel.locator('.wb-viewport').focus();
  const copied = await clipboardEventText(feel.page, 'copy');
  if (!copied) return [];
  const { elements } = JSON.parse(copied) as { elements: { kind: string; id: string }[] };
  return elements.filter((element) => element.kind === 'box' || element.kind === 'frame').map((element) => element.id).sort();
}

async function startSelectionTiming(feel: FeelBoard, expectedHeading: string | null): Promise<void> {
  await feel.page.evaluate(({ selector, heading, timeoutMs }) => {
    const observed = Reflect.get(window, 'harnessDecorationPosts') as { postedAt: number[] };
    const timing = { downAt: 0, upAt: 0, shownAt: 0 };
    Reflect.set(window, 'harnessSelectionTiming', timing);
    const isShown = () => {
      const inspect = document.querySelector<HTMLElement>(`${selector} .wb-inspect`);
      const shownHeading = inspect && !inspect.hidden ? inspect.querySelector('.wb-inspect-heading')?.textContent?.trim() ?? null : null;
      const isHeadingRight = shownHeading !== null && (heading === null || shownHeading === heading);
      return isHeadingRight && observed.postedAt.some((postedAt) => postedAt >= timing.downAt);
    };
    const watch = () => requestAnimationFrame(() => {
      if (isShown()) {
        timing.shownAt = performance.now();
        return;
      }
      if (performance.now() - timing.upAt > timeoutMs) {
        timing.shownAt = -1;
        return;
      }
      watch();
    });
    window.addEventListener('pointerdown', () => {
      timing.downAt = performance.now();
    }, { capture: true, once: true });
    window.addEventListener('pointerup', () => {
      timing.upAt = performance.now();
      watch();
    }, { capture: true, once: true });
  }, { selector: feel.panelSelector, heading: expectedHeading, timeoutMs: SELECTION_TIMEOUT_MS });
}

async function selectionShownMs(feel: FeelBoard, what: string): Promise<number> {
  const timing = await pollFor(`B4 ${what} outline`, SELECTION_TIMEOUT_MS * 3, async () => {
    const read = await feel.page.evaluate(() => Reflect.get(window, 'harnessSelectionTiming') as { upAt: number; shownAt: number });
    return read.shownAt !== 0 ? read : null;
  });
  assert.ok(timing.shownAt > 0, `B4 ${feel.viewportName} ${what}: the selection never reached the page within ${SELECTION_TIMEOUT_MS} ms`);
  return timing.shownAt - timing.upAt;
}

async function dragMarquee(feel: FeelBoard, start: ScreenPoint, end: ScreenPoint): Promise<void> {
  const { page } = feel;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 10 });
  await page.mouse.up();
}

interface MarqueeOutcome {
  what: string;
  line: string;
  selectedIds: string[];
  expectedIds: string[];
}

function assertMarqueeExact(feel: FeelBoard, outcome: MarqueeOutcome): void {
  assert.deepEqual(outcome.selectedIds, outcome.expectedIds, `B4 ${feel.viewportName} marquee ${outcome.what} selects exactly the boxes it touches and the frames it contains`);
}

async function assertMarqueeSelects(feel: FeelBoard, what: string, start: ScreenPoint, end: ScreenPoint, frames: readonly ScreenFrame[]): Promise<MarqueeOutcome> {
  const outcome = await marqueeOutcomeOf(feel, what, start, end, frames);
  assertMarqueeExact(feel, outcome);
  return outcome;
}

async function marqueeOutcomeOf(feel: FeelBoard, what: string, start: ScreenPoint, end: ScreenPoint, frames: readonly ScreenFrame[]): Promise<MarqueeOutcome> {
  const marqueeRect = rectBetween(start, end);
  const touchedBoxIds = (await boxesOnScreen(feel)).filter((box) => isDrawnBoxTouching(box, marqueeRect)).map((box) => box.id);
  const containedFrameIds = frames.filter((frame) => isContaining(marqueeRect, frame.rect)).map((frame) => frame.id);
  const expectedIds = [...touchedBoxIds, ...containedFrameIds].sort();
  await clearSelection(feel);
  await dragMarquee(feel, start, end);
  await nextFrame(feel.page);
  const selectedIds = await selectedIdsOf(feel);
  const missedIds = expectedIds.filter((elementId) => !selectedIds.includes(elementId));
  const extraIds = selectedIds.filter((elementId) => !expectedIds.includes(elementId));
  const line = reportFact(feel, 'B4', `marquee ${what}: expected ${expectedIds.join(' ')}, selected ${selectedIds.join(' ')}, missed ${missedIds.length}, extra ${extraIds.length} (must be exactly the touched boxes and the contained frames)`);
  return { what, line, selectedIds, expectedIds };
}

async function addFeelFrame(feel: FeelBoard, boxIds: readonly string[]): Promise<ScreenFrame> {
  await controlReplyOf(feel.page, 'whiteboard-op', { boardId: feel.boardId, ops: [{ op: 'add', element: { kind: 'frame', id: FEEL_FRAME_ID, title: 'Feel frame', contains: [...boxIds] } }] });
  await pollFor('the board feel frame lands', SETTLE_TIMEOUT_MS, async () => ((await shownBoardOf(openOf(feel))).elements.has(FEEL_FRAME_ID) ? true : null));
  await waitForSceneToSettle(feel);
  const laidOutFrame = layoutBoard(await shownBoardOf(openOf(feel))).elements.find((laidOut) => laidOut.kind === 'frame' && laidOut.id === FEEL_FRAME_ID);
  assert.ok(laidOutFrame?.kind === 'frame', 'the board feel frame is laid out');
  return { id: FEEL_FRAME_ID, rect: screenRectOn(await cameraOf(openOf(feel)), laidOutFrame) };
}

async function removeFeelFrame(feel: FeelBoard): Promise<void> {
  await controlReplyOf(feel.page, 'whiteboard-op', { boardId: feel.boardId, ops: [{ op: 'remove', id: FEEL_FRAME_ID }] });
  await pollFor('the board feel frame is removed', SETTLE_TIMEOUT_MS, async () => ((await shownBoardOf(openOf(feel))).elements.has(FEEL_FRAME_ID) ? null : true));
  await waitForSceneToSettle(feel);
}

async function panBoardPointToCenter(feel: FeelBoard, boardPoint: ScreenPoint): Promise<void> {
  const camera = await cameraOf(openOf(feel));
  const viewportCenter = centerOf(await viewportBoxOf(feel));
  const shownAt = screenRectOn(camera, { ...boardPoint, width: 0, height: 0 });
  await feel.page.mouse.move(viewportCenter.x, viewportCenter.y);
  await feel.page.mouse.wheel(shownAt.x - viewportCenter.x, shownAt.y - viewportCenter.y);
  await waitForSceneToSettle(feel);
}

async function measureTurnedSelect(feel: FeelBoard): Promise<string[]> {
  const turnedBoxes = [
    { kind: 'box', id: TURNED_BOX_IDS.upright, title: 'Feel upright', width: 400, height: 80, angle: 90, place: { at: { x: 2400, y: -700 } } },
    { kind: 'box', id: TURNED_BOX_IDS.slanted, title: 'Feel slanted', width: 400, height: 80, angle: 45, place: { at: { x: 3000, y: -700 } } },
  ];
  await controlReplyOf(feel.page, 'whiteboard-op', { boardId: feel.boardId, ops: turnedBoxes.map((element) => ({ op: 'add', element })) });
  await pollFor('the turned boxes land', SETTLE_TIMEOUT_MS, async () => ((await shownBoardOf(openOf(feel))).elements.has(TURNED_BOX_IDS.slanted) ? true : null));
  await panBoardPointToCenter(feel, { x: 3000, y: -660 });
  const boxes = await boxesOnScreen(feel);
  const upright = boxes.find((box) => box.id === TURNED_BOX_IDS.upright);
  const slanted = boxes.find((box) => box.id === TURNED_BOX_IDS.slanted);
  assert.ok(upright && slanted, `B4 ${feel.viewportName}: both turned boxes on screen`);
  const uprightCenter = centerOf(upright.rect);
  const uprightHalfLength = upright.rect.width / 2;
  const uprightHalfThickness = upright.rect.height / 2;
  const acrossTipStart = { x: uprightCenter.x - uprightHalfThickness / 2, y: uprightCenter.y - uprightHalfLength - 30 };
  const acrossTipEnd = { x: uprightCenter.x + uprightHalfThickness / 2, y: uprightCenter.y - (uprightHalfLength + uprightHalfThickness) / 2 };
  const acrossTip = rectBetween(acrossTipStart, acrossTipEnd);
  assert.ok(isDrawnBoxTouching(upright, acrossTip) && !isOverlapping(upright.rect, acrossTip), `B4 ${feel.viewportName}: the marquee over the upright box tip crosses its drawn part and not its unturned rect`);
  const cornerStart = { x: slanted.rect.x + slanted.rect.width * 0.0125, y: slanted.rect.y + slanted.rect.height * 0.0625 };
  const cornerEnd = { x: slanted.rect.x + slanted.rect.width * 0.125, y: slanted.rect.y + slanted.rect.height * 0.4375 };
  const emptyCorner = rectBetween(cornerStart, cornerEnd);
  assert.ok(!isDrawnBoxTouching(slanted, emptyCorner) && isOverlapping(slanted.rect, emptyCorner), `B4 ${feel.viewportName}: the marquee in the slanted box corner lies inside its unturned rect and off its drawn part`);
  const tip = await marqueeOutcomeOf(feel, 'across only the drawn tip of a box turned 90 degrees', acrossTipStart, acrossTipEnd, []);
  const corner = await marqueeOutcomeOf(feel, 'in the empty corner of a box turned 45 degrees', cornerStart, cornerEnd, []);
  assertMarqueeExact(feel, tip);
  assertMarqueeExact(feel, corner);
  assert.ok(tip.selectedIds.includes(TURNED_BOX_IDS.upright), `B4 ${feel.viewportName}: a marquee across the drawn part of a turned box selects it`);
  assert.ok(!corner.selectedIds.includes(TURNED_BOX_IDS.slanted), `B4 ${feel.viewportName}: a marquee off the drawn part of a turned box does not select it`);
  await clearSelection(feel);
  await controlReplyOf(feel.page, 'whiteboard-op', { boardId: feel.boardId, ops: Object.values(TURNED_BOX_IDS).map((id) => ({ op: 'remove', id })) });
  await pollFor('the turned boxes are removed', SETTLE_TIMEOUT_MS, async () => ((await shownBoardOf(openOf(feel))).elements.has(TURNED_BOX_IDS.slanted) ? null : true));
  return [tip.line, corner.line];
}

async function measureSelectTiming(feel: FeelBoard, first: ScreenBox, second: ScreenBox): Promise<string[]> {
  const { page } = feel;
  await clearSelection(feel);
  await startSelectionTiming(feel, first.title);
  await page.mouse.click(centerOf(first.rect).x, centerOf(first.rect).y);
  const clickMs = await selectionShownMs(feel, 'click select');
  await startSelectionTiming(feel, '2 selected');
  await page.keyboard.down('Shift');
  await page.mouse.click(centerOf(second.rect).x, centerOf(second.rect).y);
  await page.keyboard.up('Shift');
  const shiftClickMs = await selectionShownMs(feel, 'shift-click select');
  await clearSelection(feel);
  const marqueeStart = await emptyPointNear(feel, { x: first.rect.x - 8, y: first.rect.y - 8 });
  await startSelectionTiming(feel, null);
  await dragMarquee(feel, marqueeStart, { x: first.rect.x + first.rect.width + 4, y: first.rect.y + first.rect.height + 4 });
  const marqueeMs = await selectionShownMs(feel, 'marquee select');
  await clearSelection(feel);
  return [
    assertWithinBudget(feel, { row: 'B4', what: 'click select to outline handed to the painter', measured: clickMs, budget: SELECTION_OUTLINE_BUDGET_MS, unit: 'ms' }),
    assertWithinBudget(feel, { row: 'B4', what: 'shift-click select to outline handed to the painter', measured: shiftClickMs, budget: SELECTION_OUTLINE_BUDGET_MS, unit: 'ms' }),
    assertWithinBudget(feel, { row: 'B4', what: 'marquee select to outline handed to the painter', measured: marqueeMs, budget: SELECTION_OUTLINE_BUDGET_MS, unit: 'ms' }),
  ];
}

async function measureSelect(feel: FeelBoard): Promise<string[]> {
  if (feel.isPhone) {
    return [
      reportNotOffered(feel, 'B4', 'click and shift-click select', 'a press on a box pans on phone, public/whiteboard/board-edit.ts:737 and :744'),
      reportNotOffered(feel, 'B4', 'marquee select', 'mouse on desktop only, public/whiteboard/board-edit.ts:748'),
    ];
  }
  await showWorkingView(feel, 'B4');
  await observeDecorationPosts(feel.page);
  const everyBox = await boxesOnScreen(feel);
  const wiredBoxIds = await wiredBoxIdsOf(feel);
  const sideBySide = threeSideBySide(everyBox, () => true);
  assert.ok(sideBySide, `B4 ${feel.viewportName}: three boxes side by side on screen`);
  const [covered, halfCovered, untouched] = sideBySide;
  const lines = await measureSelectTiming(feel, covered, halfCovered);
  const halfwayStart = await emptyPointNear(feel, { x: covered.rect.x - 8, y: covered.rect.y - 8 });
  const halfwayEnd = { x: centerOf(halfCovered.rect).x, y: Math.max(covered.rect.y + covered.rect.height, centerOf(halfCovered.rect).y) + 4 };
  const halfway = await assertMarqueeSelects(feel, 'over one box and half its neighbour', halfwayStart, halfwayEnd, []);
  lines.push(halfway.line);
  assert.ok(halfway.selectedIds.includes(covered.id) && halfway.selectedIds.includes(halfCovered.id), `B4 ${feel.viewportName}: the covered box ${covered.id} and the half covered box ${halfCovered.id} are both selected`);
  assert.ok(!halfway.selectedIds.includes(untouched.id), `B4 ${feel.viewportName}: the untouched box ${untouched.id} is not selected`);
  const isClearOfWires = await wireClearanceOf(feel);
  const gapStartOf = (left: ScreenBox, middle: ScreenBox) => ({ x: (left.rect.x + left.rect.width + middle.rect.x) / 2, y: left.rect.y + left.rect.height / 4 });
  const framedRow = threeSideBySide(everyBox, (left, middle) => !wiredBoxIds.has(left.id) && !wiredBoxIds.has(middle.id) && isClearOfWires(gapStartOf(left, middle)));
  assert.ok(framedRow, `B4 ${feel.viewportName}: three boxes side by side on screen, the first two unwired with no wire in their gap, to frame`);
  const [framedLeft, framedMiddle, framedRight] = framedRow;
  const frame = await addFeelFrame(feel, framedRow.map((box) => box.id));
  const insideStart = gapStartOf(framedLeft, framedMiddle);
  assert.ok((await wireClearanceOf(feel))(insideStart), `B4 ${feel.viewportName}: no wire runs through ${JSON.stringify(insideStart)} inside the frame`);
  const inside = await assertMarqueeSelects(feel, 'drawn inside a frame', insideStart, centerOf(framedRight.rect), [frame]);
  lines.push(inside.line);
  assert.ok(inside.selectedIds.includes(framedMiddle.id) && inside.selectedIds.includes(framedRight.id), `B4 ${feel.viewportName}: a marquee drawn inside a frame selects the framed boxes ${framedMiddle.id} and ${framedRight.id} it touches`);
  assert.ok(!inside.selectedIds.includes(FEEL_FRAME_ID), `B4 ${feel.viewportName}: a marquee drawn inside a frame does not select the frame`);
  const aroundStart = await emptyPointNear(feel, { x: frame.rect.x - 12, y: frame.rect.y - 12 }, (point) => point.x < frame.rect.x && point.y < frame.rect.y);
  const aroundEnd = { x: frame.rect.x + frame.rect.width + 12, y: frame.rect.y + frame.rect.height + 12 };
  const around = await assertMarqueeSelects(feel, 'around a frame', aroundStart, aroundEnd, [frame]);
  lines.push(around.line);
  assert.ok(around.selectedIds.includes(FEEL_FRAME_ID), `B4 ${feel.viewportName}: a marquee around a frame selects the frame`);
  await clearSelection(feel);
  await removeFeelFrame(feel);
  lines.push(...await measureTurnedSelect(feel));
  return lines;
}

async function startCaretTiming(feel: FeelBoard, editorSelector: string): Promise<void> {
  await feel.page.evaluate(({ selector, timeoutMs }) => {
    const timing = { upAt: 0, caretAt: 0 };
    Reflect.set(window, 'harnessBoardFeelCaret', timing);
    const watch = () => requestAnimationFrame(() => {
      const focused = document.activeElement;
      const hasCaret = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused.matches(selector) && focused.selectionStart !== null : false;
      if (hasCaret) {
        timing.caretAt = performance.now();
        return;
      }
      if (performance.now() - timing.upAt > timeoutMs) {
        timing.caretAt = -1;
        return;
      }
      watch();
    });
    window.addEventListener('pointerup', () => {
      timing.upAt = performance.now();
      watch();
    }, { capture: true, once: true });
  }, { selector: editorSelector, timeoutMs: SIGNAL_TIMEOUT_MS });
}

async function openDialogCountOf(feel: FeelBoard): Promise<number> {
  return feel.page.locator('[role="dialog"]').count();
}

async function caretShownMs(feel: FeelBoard): Promise<number> {
  const timing = await pollFor('B7 the note editor takes focus', SIGNAL_TIMEOUT_MS * 3, async () => {
    const read = await feel.page.evaluate(() => Reflect.get(window, 'harnessBoardFeelCaret') as { upAt: number; caretAt: number });
    return read.caretAt !== 0 ? read : null;
  });
  const openDialogCount = await openDialogCountOf(feel);
  assert.ok(timing.caretAt > 0, `B7 ${feel.viewportName}: the note editor never took focus within ${SIGNAL_TIMEOUT_MS} ms (${openDialogCount} dialogs open)`);
  return timing.caretAt - timing.upAt;
}

async function typingFrames(feel: FeelBoard, text: string): Promise<number> {
  await feel.page.evaluate((maxFrames) => {
    const typing = { framesToShow: [] as number[], typed: '', stop: () => {} };
    Reflect.set(window, 'harnessBoardFeelTyping', typing);
    const record = (expected: string, frame: number) => requestAnimationFrame(() => {
      const focused = document.activeElement;
      const shown = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused.value : '';
      if (shown === expected) {
        typing.framesToShow.push(frame);
        return;
      }
      if (frame >= maxFrames) {
        typing.framesToShow.push(maxFrames + 1);
        return;
      }
      record(expected, frame + 1);
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key.length !== 1) return;
      typing.typed += event.key;
      record(typing.typed, 1);
    };
    window.addEventListener('keydown', onKey, true);
    typing.stop = () => window.removeEventListener('keydown', onKey, true);
  }, MAX_TRACKING_FRAMES);
  for (const character of text) {
    await feel.page.keyboard.type(character);
    await nextFrame(feel.page);
  }
  await nextFrame(feel.page);
  const framesToShow = await feel.page.evaluate(() => {
    const typing = Reflect.get(window, 'harnessBoardFeelTyping') as { framesToShow: number[]; stop: () => void };
    typing.stop();
    return typing.framesToShow;
  });
  assert.equal(framesToShow.length, text.length, `B7 ${feel.viewportName}: every typed key was sampled`);
  return Math.max(...framesToShow);
}

async function tapAt(page: Page, at: ScreenPoint): Promise<void> {
  const driver = await touchDriver(page);
  await driver.press(at);
  await page.waitForTimeout(TAP_HOLD_MS);
  await driver.release();
}

async function backdropPointOf(feel: FeelBoard): Promise<ScreenPoint> {
  const backdropPoint = await feel.page.evaluate(() => {
    const overlay = document.querySelector('.dialog-overlay');
    const dialogRect = overlay?.querySelector('[role="dialog"]')?.getBoundingClientRect();
    if (!overlay || !dialogRect) return null;
    const candidates = [{ x: window.innerWidth / 2, y: (dialogRect.bottom + window.innerHeight) / 2 }, { x: window.innerWidth / 2, y: dialogRect.top / 2 }];
    return candidates.find((point) => document.elementFromPoint(point.x, point.y) === overlay) ?? null;
  });
  assert.ok(backdropPoint, `B7 ${feel.viewportName}: a point on the dialog backdrop outside the dialog`);
  return backdropPoint;
}

async function measurePhoneNote(feel: FeelBoard): Promise<string[]> {
  const { page } = feel;
  const [tapped, panned] = await boxesOnScreen(feel);
  assert.ok(tapped && panned, `B7 ${feel.viewportName}: two boxes on screen, one to tap and one to pan from`);
  await startCaretTiming(feel, NOTE_DIALOG_FIELD_SELECTOR);
  await tapAt(page, centerOf(tapped.rect));
  const caretMs = await caretShownMs(feel);
  const framesToShow = await typingFrames(feel, TYPED_NOTE_TEXT);
  assert.equal(await page.locator(NOTE_DIALOG_FIELD_SELECTOR).inputValue(), TYPED_NOTE_TEXT, `B7 ${feel.viewportName}: the Pin a note dialog is still open and holds the typed text`);
  await tapAt(page, await backdropPointOf(feel));
  await pollFor('B7 a backdrop tap closes the Pin a note dialog', SIGNAL_TIMEOUT_MS, async () => ((await openDialogCountOf(feel)) === 0 ? true : null));
  const panFrom = centerOf(panned.rect);
  const driver = await touchDriver(page);
  await driver.press(panFrom);
  await movePaced(page, driver, panFrom, { x: panFrom.x - 60, y: panFrom.y - 30 }, 10);
  await driver.release();
  await page.waitForTimeout(TAP_HOLD_MS);
  await nextFrame(page);
  assert.equal(await openDialogCountOf(feel), 0, `B7 ${feel.viewportName}: a pan that starts and ends on a box opens no dialog`);
  return [
    reportFact(feel, 'B7', 'the phone note is the Pin a note dialog a box tap opens; a backdrop tap closes it and a pan from a box opens none'),
    assertWithinBudget(feel, { row: 'B7', what: 'pin note caret after tap', measured: caretMs, budget: NOTE_CARET_BUDGET_MS, unit: 'ms' }),
    assertWithinBudget(feel, { row: 'B7', what: 'pin note typing frames until the text shows', measured: framesToShow, budget: TRACKING_FRAME_BUDGET, unit: 'frames' }),
  ];
}

async function measureNote(feel: FeelBoard): Promise<string[]> {
  const { page, panel } = feel;
  await showWorkingView(feel, 'B7');
  if (feel.isPhone) return measurePhoneNote(feel);
  const boardBefore = await boardOf(openOf(feel));
  const placeAt = await emptyPointNear(feel, centerOf(await viewportBoxOf(feel)));
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  await startCaretTiming(feel, '.wb-title-input');
  await page.mouse.click(placeAt.x, placeAt.y);
  const caretMs = await caretShownMs(feel);
  const framesToShow = await typingFrames(feel, TYPED_NOTE_TEXT);
  await page.keyboard.press('Escape');
  const placed = await pollFor('B7 the placed note saves', SAVE_TIMEOUT_MS, async () => [...(await boardOf(openOf(feel))).elements.values()].find((element) => element.kind === 'box' && element.shape === 'note' && !boardBefore.elements.get(element.id)) ?? null);
  await controlReplyOf(page, 'whiteboard-op', { boardId: feel.boardId, ops: [{ op: 'remove', id: placed.id }] });
  await pollFor('B7 the placed note is removed', SETTLE_TIMEOUT_MS, async () => ((await shownBoardOf(openOf(feel))).elements.has(placed.id) ? null : true));
  return [
    assertWithinBudget(feel, { row: 'B7', what: 'note caret after placing', measured: caretMs, budget: NOTE_CARET_BUDGET_MS, unit: 'ms' }),
    assertWithinBudget(feel, { row: 'B7', what: 'note typing frames until the text shows', measured: framesToShow, budget: TRACKING_FRAME_BUDGET, unit: 'frames' }),
  ];
}

interface InkProbe {
  downAt: number;
  inkAt: number;
  samplesPerMove: number[];
  pathPx: number;
  firstSampleAt: number;
  lastSample: { x: number; y: number; at: number } | null;
}

interface DrawnInk {
  probe: InkProbe;
  keptPoints: ScreenPoint[];
  savedPoints: readonly number[];
  scale: number;
}

async function startInkProbe(feel: FeelBoard): Promise<void> {
  await feel.page.evaluate(({ selector, timeoutMs }) => {
    const probe: InkProbe = { downAt: 0, inkAt: 0, samplesPerMove: [], pathPx: 0, firstSampleAt: 0, lastSample: null };
    Reflect.set(window, 'harnessBoardFeelInk', probe);
    const watch = () => requestAnimationFrame(() => {
      const pointsText = document.querySelector(`${selector} .wb-ink-draft`)?.getAttribute('points')?.trim() ?? '';
      if (pointsText.split(/\s+/).filter(Boolean).length >= 2) {
        probe.inkAt = performance.now();
        return;
      }
      if (performance.now() - probe.downAt > timeoutMs) {
        probe.inkAt = -1;
        return;
      }
      watch();
    });
    window.addEventListener('pointerdown', () => {
      probe.downAt = performance.now();
      watch();
    }, { capture: true, once: true });
    const onMove = (event: PointerEvent) => {
      if (probe.downAt === 0) return;
      const samples = event.getCoalescedEvents();
      probe.samplesPerMove.push(samples.length);
      for (const sample of samples) {
        if (probe.lastSample) probe.pathPx += Math.hypot(sample.clientX - probe.lastSample.x, sample.clientY - probe.lastSample.y);
        if (probe.firstSampleAt === 0) probe.firstSampleAt = sample.timeStamp;
        probe.lastSample = { x: sample.clientX, y: sample.clientY, at: sample.timeStamp };
      }
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', onMove, true), { capture: true, once: true });
  }, { selector: feel.panelSelector, timeoutMs: SIGNAL_TIMEOUT_MS });
}

async function inkDraftPointsOf(feel: FeelBoard): Promise<ScreenPoint[]> {
  const pointsText = await feel.page.evaluate((selector) => document.querySelector(`${selector} .wb-ink-draft`)?.getAttribute('points') ?? '', feel.panelSelector);
  return pointsText.trim().split(/\s+/).filter(Boolean).map((pair) => {
    const [x, y] = pair.split(',').map(Number);
    return { x: x ?? 0, y: y ?? 0 };
  });
}

function inkSamplesAlong(corners: readonly ScreenPoint[], samplePx: number): ScreenPoint[] {
  return corners.slice(1).flatMap((corner, index) => {
    const start = corners[index] ?? corner;
    const stepCount = Math.round(Math.hypot(corner.x - start.x, corner.y - start.y) / samplePx);
    return Array.from({ length: stepCount }, (_unused, step) => ({ x: start.x + ((corner.x - start.x) * (step + 1)) / stepCount, y: start.y + ((corner.y - start.y) * (step + 1)) / stepCount }));
  });
}

async function drawInkWithCoalescedInput(feel: FeelBoard, from: ScreenPoint, samples: readonly ScreenPoint[]): Promise<DrawnInk> {
  const { page, panel } = feel;
  const strokeIdsBefore = new Set([...(await boardOf(openOf(feel))).elements.values()].filter((element) => element.kind === 'stroke').map((element) => element.id));
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('p');
  await page.mouse.move(from.x, from.y);
  await startInkProbe(feel);
  const camera = await cameraOf(openOf(feel));
  const input = await page.context().newCDPSession(page);
  await input.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
  const pendingMoves: Promise<unknown>[] = [];
  const startedAt = performance.now();
  const startedAtSeconds = Date.now() / 1000;
  for (let sentCount = 0; sentCount < samples.length; await delay(sentCount === 0 ? INK_SAMPLE_SPACING_MS : INK_BURST_SPACING_MS)) {
    const dueCount = Math.min(samples.length, Math.floor((performance.now() - startedAt) / INK_SAMPLE_SPACING_MS));
    for (; sentCount < dueCount; sentCount += 1) {
      const sample = samples[sentCount] ?? from;
      pendingMoves.push(input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sample.x, y: sample.y, button: 'left', buttons: 1, timestamp: startedAtSeconds + ((sentCount + 1) * INK_SAMPLE_SPACING_MS) / 1000 }));
    }
  }
  await Promise.all(pendingMoves);
  await nextFrame(page);
  await nextFrame(page);
  const keptPoints = await inkDraftPointsOf(feel);
  const releasedAt = samples[samples.length - 1] ?? from;
  await input.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: releasedAt.x, y: releasedAt.y, button: 'left', buttons: 0, clickCount: 1 });
  await input.detach();
  const probe = await page.evaluate(() => Reflect.get(window, 'harnessBoardFeelInk') as InkProbe);
  const saved = await pollFor('B6 the pen stroke saves', SAVE_TIMEOUT_MS, async () => [...(await boardOf(openOf(feel))).elements.values()].find((element) => element.kind === 'stroke' && !strokeIdsBefore.has(element.id)) ?? null);
  await controlReplyOf(page, 'whiteboard-op', { boardId: feel.boardId, ops: [{ op: 'remove', id: saved.id }] });
  await pollFor('B6 the pen stroke is removed', SETTLE_TIMEOUT_MS, async () => ((await shownBoardOf(openOf(feel))).elements.has(saved.id) ? null : true));
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  assert.ok(saved.kind === 'stroke');
  return { probe, keptPoints, savedPoints: saved.points, scale: camera.scale };
}

function widestInkGapPx(drawn: DrawnInk): number {
  const widestGapPx = drawn.keptPoints.slice(1).reduce((widest, point, index) => {
    const previous = drawn.keptPoints[index] ?? point;
    return Math.max(widest, Math.hypot(point.x - previous.x, point.y - previous.y) * drawn.scale);
  }, 0);
  return Math.round(widestGapPx / INK_GAP_PRECISION_PX) * INK_GAP_PRECISION_PX;
}

function assertCoalescedInput(feel: FeelBoard, what: string, drawn: DrawnInk, samples: readonly ScreenPoint[], samplePx: number): string {
  const { probe, keptPoints } = drawn;
  const moveCount = probe.samplesPerMove.length;
  const sampleTotal = probe.samplesPerMove.reduce((sum, count) => sum + count, 0);
  const samplesPerMove = moveCount === 0 ? 0 : sampleTotal / moveCount;
  const seenSpanMs = probe.lastSample ? probe.lastSample.at - probe.firstSampleAt : 0;
  const seenSpeedPxPerSecond = seenSpanMs > 0 ? (probe.pathPx * 1000) / seenSpanMs : 0;
  const inputLine = reportFact(feel, 'B6', `pen ${what}: real CDP mouse moves, ${samples.length} samples ${samplePx} px and ${INK_SAMPLE_SPACING_MS} ms apart by their timestamps over ${Math.round(probe.pathPx)} px of path, sent once per ${INK_BURST_SPACING_MS} ms without awaiting; page got ${moveCount} pointermoves holding ${sampleTotal} coalesced samples (${formatMeasured(samplesPerMove)} per move, per move ${probe.samplesPerMove.join(',')}) at ${Math.round(seenSpeedPxPerSecond)} px/s; draft kept ${keptPoints.length} points, saved ${drawn.savedPoints.length / 2}; widest gap ${formatMeasured(widestInkGapPx(drawn))} px`);
  assert.ok(probe.inkAt > 0, `B6 ${feel.viewportName}: the ink draft never painted within ${SIGNAL_TIMEOUT_MS} ms of pointer down`);
  assert.ok(keptPoints.length >= 2, `${inputLine}: the ink draft holds no stroke to measure`);
  assert.equal(sampleTotal, samples.length, `${inputLine}: the page did not see every sample sent`);
  assert.ok(samplesPerMove >= MIN_SAMPLES_PER_MOVE, `${inputLine}: the input did not coalesce, so the row cannot tell a dropped sample from a missing one`);
  assert.ok(Math.abs(seenSpeedPxPerSecond - INK_SPEED_PX_PER_SECOND) <= INK_SPEED_PX_PER_SECOND * INK_SPEED_TOLERANCE, `${inputLine}: the page saw the stroke at ${Math.round(seenSpeedPxPerSecond)} px/s, not about ${INK_SPEED_PX_PER_SECOND}`);
  return inputLine;
}

async function measureLongPenStroke(feel: FeelBoard, from: ScreenPoint, samplePx: number): Promise<string[]> {
  const corners = Array.from({ length: INK_LONG_STROKE_LAPS + 1 }, (_unused, lap) => ({ x: lap % 2 === 0 ? from.x : from.x + INK_STROKE_LENGTH_PX, y: from.y + lap * INK_LONG_STROKE_LAP_STEP_PX }));
  const lapCorners = corners.flatMap((corner, lap) => (lap === 0 ? [corner] : [{ x: corner.x, y: corner.y - INK_LONG_STROKE_LAP_STEP_PX }, corner]));
  const samples = inkSamplesAlong(lapCorners, samplePx);
  const drawn = await drawInkWithCoalescedInput(feel, from, samples);
  const inputLine = assertCoalescedInput(feel, 'long stroke', drawn, samples, samplePx);
  const lastSample = samples[samples.length - 1] ?? from;
  const firstKept = drawn.keptPoints[0] ?? { x: 0, y: 0 };
  const lastKept = drawn.keptPoints[drawn.keptPoints.length - 1] ?? firstKept;
  const draftEndOffPx = Math.hypot(from.x + (lastKept.x - firstKept.x) * drawn.scale - lastSample.x, from.y + (lastKept.y - firstKept.y) * drawn.scale - lastSample.y);
  const savedFirst = { x: drawn.savedPoints[0] ?? 0, y: drawn.savedPoints[1] ?? 0 };
  const savedLast = { x: drawn.savedPoints[drawn.savedPoints.length - 2] ?? 0, y: drawn.savedPoints[drawn.savedPoints.length - 1] ?? 0 };
  const savedEndOffPx = Math.hypot(from.x + (savedLast.x - savedFirst.x) * drawn.scale - lastSample.x, from.y + (savedLast.y - savedFirst.y) * drawn.scale - lastSample.y);
  const endLine = reportFact(feel, 'B6', `pen long stroke end: draft ends ${formatMeasured(draftEndOffPx)} px and saved stroke ${formatMeasured(savedEndOffPx)} px from the pointer's last position, ${drawn.keptPoints.length} points kept (cap ${WHITEBOARD_LIMITS.strokePoints}, one sample is ${samplePx} px)`);
  assert.ok(drawn.keptPoints.length <= WHITEBOARD_LIMITS.strokePoints, `${endLine}: over the stroke cap`);
  assert.ok(draftEndOffPx <= samplePx, `${endLine}: the draft stopped following the pointer`);
  assert.ok(savedEndOffPx <= samplePx, `${endLine}: the saved stroke stops short of the pointer`);
  return [inputLine, endLine];
}

async function measurePen(feel: FeelBoard): Promise<string[]> {
  if (feel.isPhone) return [reportNotOffered(feel, 'B6', 'pen stroke', 'the tools island holding the pen is hidden on phone, public/whiteboard/whiteboard.css:847')];
  await showWorkingView(feel, 'B6');
  const viewportBox = await viewportBoxOf(feel);
  const from = { x: Math.round(viewportBox.x + 40), y: Math.round(viewportBox.y + viewportBox.height * 0.4) };
  const samplePx = (INK_SPEED_PX_PER_SECOND * INK_SAMPLE_SPACING_MS) / 1000;
  const samples = inkSamplesAlong([from, { x: from.x + INK_STROKE_LENGTH_PX, y: from.y }], samplePx);
  const drawn = await drawInkWithCoalescedInput(feel, from, samples);
  const inputLine = assertCoalescedInput(feel, 'stroke', drawn, samples, samplePx);
  const gapLines = [
    inputLine,
    assertWithinBudget(feel, { row: 'B6', what: 'pen first ink after pointer down', measured: drawn.probe.inkAt - drawn.probe.downAt, budget: FIRST_INK_BUDGET_MS, unit: 'ms' }),
    assertWithinBudget(feel, { row: 'B6', what: `pen widest gap at ${INK_SPEED_PX_PER_SECOND} px/s`, measured: widestInkGapPx(drawn), budget: INK_GAP_BUDGET_PX, unit: 'px' }),
  ];
  return [...gapLines, ...await measureLongPenStroke(feel, from, samplePx)];
}

interface UndoableAction {
  name: string;
  prepare?: () => Promise<void>;
  act: () => Promise<void>;
}

function listDifferenceOf(expected: Board, shown: Board): string | null {
  const expectedIds = [...expected.elements.keys()];
  const shownIds = [...shown.elements.keys()];
  const firstMismatchIndex = expectedIds.findIndex((elementId, index) => shownIds[index] !== elementId);
  const differingIndex = firstMismatchIndex === -1 && expectedIds.length !== shownIds.length ? expectedIds.length : firstMismatchIndex;
  if (differingIndex !== -1) {
    const expectedId = expectedIds[differingIndex];
    const expectedIdNowAt = expectedId === undefined ? -1 : shownIds.indexOf(expectedId);
    return `ids differ first at index ${differingIndex} of ${expectedIds.length}: expected ${expectedId ?? 'the end'}, got ${shownIds[differingIndex] ?? 'the end'}${expectedId === undefined ? '' : `, ${expectedId} is ${expectedIdNowAt === -1 ? 'missing' : `at ${expectedIdNowAt}`}`}`;
  }
  const changedId = expectedIds.find((elementId) => JSON.stringify(expected.elements.get(elementId)) !== JSON.stringify(shown.elements.get(elementId)));
  return changedId === undefined ? null : `same ids in the same order, but ${changedId} at index ${expectedIds.indexOf(changedId)} has other fields`;
}

async function settledBoardAfter(feel: FeelBoard, versionBefore: number, label: string): Promise<Board> {
  let changed = await pollFor(label, SAVE_TIMEOUT_MS, async () => {
    const board = await boardOf(openOf(feel));
    return board.version > versionBefore ? board : null;
  });
  for (;;) {
    await delay(SETTLED_FOR_MS);
    const latest = await boardOf(openOf(feel));
    if (latest.version === changed.version) return latest;
    changed = latest;
  }
}

async function pressHistoryKey(feel: FeelBoard, key: string, versionBefore: number, label: string): Promise<Board> {
  await feel.panel.locator('.wb-viewport').focus();
  await feel.page.keyboard.press(key);
  return settledBoardAfter(feel, versionBefore, label);
}

async function selectOnly(feel: FeelBoard, box: ScreenBox): Promise<void> {
  await clearSelection(feel);
  await feel.page.mouse.click(centerOf(box.rect).x, centerOf(box.rect).y);
  await feel.panel.locator('.wb-inspect .wb-inspect-heading', { hasText: box.title }).waitFor();
}

async function drawPenStroke(feel: FeelBoard, from: ScreenPoint): Promise<void> {
  const { page, panel } = feel;
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('p');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + UNDO_STROKE_LENGTH_PX, from.y, { steps: 10 });
  await page.mouse.up();
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
}

async function undoRedoLineOf(feel: FeelBoard, action: UndoableAction): Promise<{ line: string; isIdentical: boolean }> {
  await clearSelection(feel);
  const before = await boardOf(openOf(feel));
  await action.act();
  const after = await settledBoardAfter(feel, before.version, `B8 the ${action.name} saves`);
  const undone = await pressHistoryKey(feel, 'ControlOrMeta+z', after.version, `B8 undo of ${action.name}`);
  const redone = await pressHistoryKey(feel, 'ControlOrMeta+Shift+z', undone.version, `B8 redo of ${action.name}`);
  const undoneAgain = await pressHistoryKey(feel, 'ControlOrMeta+z', redone.version, `B8 second undo of ${action.name}`);
  const undoDifference = listDifferenceOf(before, undone);
  const redoDifference = listDifferenceOf(after, redone);
  const secondUndoDifference = listDifferenceOf(before, undoneAgain);
  const isIdentical = undoDifference === null && redoDifference === null && secondUndoDifference === null;
  const verdictOf = (difference: string | null) => difference ?? 'identical';
  const line = reportFact(feel, 'B8', `${action.name} (${before.elements.size} to ${after.elements.size} elements): undo ${verdictOf(undoDifference)}; redo ${verdictOf(redoDifference)}; undo again ${verdictOf(secondUndoDifference)} (must all be identical)`);
  return { line, isIdentical };
}

async function sequenceLineOf(feel: FeelBoard, name: string, steps: readonly UndoableAction[]): Promise<{ line: string; isIdentical: boolean }> {
  await clearSelection(feel);
  const original = await boardOf(openOf(feel));
  let latestVersion = original.version;
  for (const step of steps) {
    await clearSelection(feel);
    await step.act();
    latestVersion = (await settledBoardAfter(feel, latestVersion, `B8 ${name}: the ${step.name} saves`)).version;
  }
  for (const step of [...steps].reverse()) latestVersion = (await pressHistoryKey(feel, 'ControlOrMeta+z', latestVersion, `B8 ${name}: undo of ${step.name}`)).version;
  const difference = listDifferenceOf(original, await boardOf(openOf(feel)));
  const line = reportFact(feel, 'B8', `${name}, then undo each in reverse: ${difference ?? 'identical to the list before'} (must be identical)`);
  return { line, isIdentical: difference === null };
}

async function measureUndoRedo(feel: FeelBoard): Promise<string[]> {
  if (feel.isPhone) return [reportNotOffered(feel, 'B8', 'undo and redo', 'Undo and Redo are hidden on phone, public/whiteboard/whiteboard.css:846; only the board menu and Fit are phone-visible, public/whiteboard/boards-view.ts:1632 and :1654')];
  const { page, panel } = feel;
  await showWorkingView(feel, 'B8');
  const foundBoard = await boardOf(openOf(feel));
  const everyBox = await boxesOnScreen(feel);
  const wiredBoxIds = await wiredBoxIdsOf(feel);
  const unwiredBoxes = everyBox.filter((box) => !wiredBoxIds.has(box.id));
  const wiredBox = everyBox.find((box) => wiredBoxIds.has(box.id));
  const framedRow = threeSideBySide(unwiredBoxes, () => true);
  const [first, second, third] = unwiredBoxes;
  assert.ok(first && second && third && wiredBox && framedRow, `B8 ${feel.viewportName}: three unwired boxes, a wired box and a row of three unwired boxes on screen`);
  const [framedBox, framedNeighbour] = framedRow;
  const pressOnSelected = (box: ScreenBox, key: string) => async () => {
    await selectOnly(feel, box);
    await page.keyboard.press(key);
  };
  await addFeelFrame(feel, [framedBox.id, framedNeighbour.id]);
  const isClearOfBoxes = await boxClearanceOf(feel);
  const isClearOfWires = await wireClearanceOf(feel);
  const strokeReach = [{ x: 0, y: 0 }, { x: UNDO_STROKE_LENGTH_PX, y: 0 }, { x: UNDO_STROKE_LENGTH_PX / 2, y: -UNDO_ERASE_REACH_PX }, { x: UNDO_STROKE_LENGTH_PX / 2, y: UNDO_ERASE_REACH_PX }];
  const strokeFrom = await emptyPointNear(feel, { x: centerOf(first.rect).x, y: first.rect.y - 40 }, (point) => strokeReach.every((offset) => isClearOfBoxes({ x: point.x + offset.x, y: point.y + offset.y }) && isClearOfWires({ x: point.x + offset.x, y: point.y + offset.y })));
  const actions: UndoableAction[] = [
    { name: 'move', act: async () => {
      const target = await emptyPointNear(feel, { x: centerOf(first.rect).x + 120, y: centerOf(first.rect).y + 40 });
      await page.mouse.move(centerOf(first.rect).x, centerOf(first.rect).y);
      await page.mouse.down();
      await page.mouse.move(target.x, target.y, { steps: 8 });
      await page.mouse.up();
    } },
    { name: 'nudge', act: pressOnSelected(first, 'ArrowRight') },
    { name: 'restyle (Gradient title)', act: async () => {
      await selectOnly(feel, first);
      await panel.locator('.wb-inspect details[data-disclosure="more"]').evaluate((details) => details.setAttribute('open', ''));
      await panel.locator('.wb-inspect input[data-field="titleGradient"]').click();
    } },
    { name: 'duplicate', act: pressOnSelected(first, 'ControlOrMeta+d') },
    { name: 'add a note', act: async () => {
      const placeAt = await emptyPointNear(feel, centerOf(second.rect));
      await panel.locator('.wb-viewport').focus();
      await page.keyboard.press('s');
      await page.mouse.click(placeAt.x, placeAt.y);
      await panel.locator('.wb-title-input').waitFor();
      await page.keyboard.press('Escape');
    } },
    { name: 'delete a box', act: pressOnSelected(first, 'Delete') },
    { name: `delete a box with wires (${wiredBox.id})`, act: pressOnSelected(wiredBox, 'Delete') },
    { name: 'delete a box inside a frame', act: pressOnSelected(framedBox, 'Delete') },
    { name: 'multi-select delete', act: async () => {
      await selectOnly(feel, first);
      await page.keyboard.down('Shift');
      await page.mouse.click(centerOf(third.rect).x, centerOf(third.rect).y);
      await page.keyboard.up('Shift');
      await panel.locator('.wb-inspect .wb-inspect-heading', { hasText: '2 selected' }).waitFor();
      await page.keyboard.press('Delete');
    } },
    { name: 'bring to front', act: pressOnSelected(second, 'ControlOrMeta+Shift+BracketRight') },
    { name: 'send to back', act: pressOnSelected(second, 'ControlOrMeta+Shift+BracketLeft') },
    { name: 'pen stroke', act: () => drawPenStroke(feel, strokeFrom) },
    { name: 'erase a stroke', prepare: async () => {
      const versionBeforeStroke = (await boardOf(openOf(feel))).version;
      await drawPenStroke(feel, strokeFrom);
      await settledBoardAfter(feel, versionBeforeStroke, 'B8 the stroke to erase saves');
    }, act: async () => {
      await panel.locator('.wb-viewport').focus();
      await page.keyboard.press('e');
      const across = strokeFrom.x + UNDO_STROKE_LENGTH_PX / 2;
      await page.mouse.move(across, strokeFrom.y - UNDO_ERASE_REACH_PX);
      await page.mouse.down();
      await page.mouse.move(across, strokeFrom.y + UNDO_ERASE_REACH_PX, { steps: 6 });
      await page.mouse.up();
      await panel.locator('.wb-viewport').focus();
      await page.keyboard.press('Escape');
    } },
  ];
  const lines = [reportNotOffered(feel, 'B8', 'resize', 'no resize handle: a box hit is only its body or its media, public/whiteboard/board-gl-renderer.ts:38')];
  const mismatched: string[] = [];
  for (const action of actions) {
    await action.prepare?.();
    const outcome = await undoRedoLineOf(feel, action);
    lines.push(outcome.line);
    if (!outcome.isIdentical) mismatched.push(action.name);
  }
  const sequences: { name: string; steps: UndoableAction[] }[] = [
    { name: `delete ${first.id}, delete ${third.id}`, steps: [{ name: `delete ${first.id}`, act: pressOnSelected(first, 'Delete') }, { name: `delete ${third.id}`, act: pressOnSelected(third, 'Delete') }] },
    { name: `delete ${first.id}, bring ${second.id} to front`, steps: [{ name: `delete ${first.id}`, act: pressOnSelected(first, 'Delete') }, { name: `bring ${second.id} to front`, act: pressOnSelected(second, 'ControlOrMeta+Shift+BracketRight') }] },
  ];
  for (const sequence of sequences) {
    const outcome = await sequenceLineOf(feel, sequence.name, sequence.steps);
    lines.push(outcome.line);
    if (!outcome.isIdentical) mismatched.push(sequence.name);
  }
  await clearSelection(feel);
  const addedIds = [...(await boardOf(openOf(feel))).elements.keys()].filter((elementId) => elementId !== FEEL_FRAME_ID && !foundBoard.elements.has(elementId));
  if (addedIds.length > 0) await controlReplyOf(page, 'whiteboard-op', { boardId: feel.boardId, ops: addedIds.map((id) => ({ op: 'remove', id })) });
  await removeFeelFrame(feel);
  const leftDifference = listDifferenceOf(foundBoard, await shownBoardOf(openOf(feel)));
  assert.deepEqual(mismatched, [], `B8 ${feel.viewportName} every operator action undoes and redoes to an identical element list`);
  assert.equal(leftDifference, null, `B8 ${feel.viewportName}: the row leaves the board as it found it`);
  return lines;
}

async function grabSelection(feel: FeelBoard, row: BoardFeelRowId): Promise<{ driver: PointerDriver; grabAt: ScreenPoint; movedIds: string[] }> {
  const { page } = feel;
  await showWorkingView(feel, row);
  const [first, second] = await boxesOnScreen(feel);
  assert.ok(first && second, 'two boxes on screen to move');
  const grabAt = centerOf(first.rect);
  if (feel.isPhone) {
    const driver = await touchDriver(page, CDP_CONTROL_MODIFIER);
    await driver.press(grabAt);
    await delay(LIFT_HOLD_WAIT_MS);
    return { driver, grabAt, movedIds: [first.id] };
  }
  await clearSelection(feel);
  await page.mouse.click(grabAt.x, grabAt.y);
  await page.keyboard.down('Shift');
  await page.mouse.click(centerOf(second.rect).x, centerOf(second.rect).y);
  await page.keyboard.up('Shift');
  await feel.panel.locator('.wb-inspect .wb-inspect-heading', { hasText: '2 selected' }).waitFor();
  await waitForSceneToSettle(feel);
  const driver = mouseDriver(page, 'left');
  await driver.press(grabAt);
  await page.keyboard.down('Control');
  return { driver, grabAt, movedIds: [first.id, second.id] };
}

function minLaidOutCornerOf(board: Board, boxIds: readonly string[]): ScreenPoint {
  const corners = layoutBoard(board).elements.flatMap((laidOut) => (laidOut.kind === 'box' && boxIds.includes(laidOut.id) ? [{ x: laidOut.x, y: laidOut.y }] : []));
  assert.equal(corners.length, boxIds.length, 'every moved box is laid out');
  return { x: Math.min(...corners.map((corner) => corner.x)), y: Math.min(...corners.map((corner) => corner.y)) };
}

async function dropAndMeasureJump(feel: FeelBoard, driver: PointerDriver, movedIds: readonly string[], boardBefore: Board, tracking: TrackingResult): Promise<number> {
  await driver.release();
  if (!feel.isPhone) await feel.page.keyboard.up('Control');
  const saved = await pollFor('the drop saves the moved boxes', SAVE_TIMEOUT_MS, async () => {
    const after = await boardOf(openOf(feel));
    return after.version > boardBefore.version ? after : null;
  });
  const restingCorner = minLaidOutCornerOf(boardBefore, movedIds);
  const savedCorner = minLaidOutCornerOf(saved, movedIds);
  assert.ok(savedCorner.x !== restingCorner.x || savedCorner.y !== restingCorner.y, 'the drop moved the boxes, so the drag was not cancelled');
  const { lastPreview } = tracking;
  assert.ok(lastPreview, 'the drag painted a preview');
  const scale = (await cameraOf(openOf(feel))).scale;
  return Math.hypot(lastPreview.minX - savedCorner.x, lastPreview.minY - savedCorner.y) * scale;
}

async function leadIntoDrag(feel: FeelBoard, driver: PointerDriver, grabAt: ScreenPoint, target: ScreenPoint): Promise<ScreenPoint> {
  const distance = Math.max(1, Math.hypot(target.x - grabAt.x, target.y - grabAt.y));
  const leadAt = { x: grabAt.x + ((target.x - grabAt.x) / distance) * DRAG_LEAD_PX, y: grabAt.y + ((target.y - grabAt.y) / distance) * DRAG_LEAD_PX };
  await driver.moveTo(leadAt);
  await nextFrame(feel.page);
  await nextFrame(feel.page);
  return leadAt;
}

async function measureMove(feel: FeelBoard): Promise<string[]> {
  const boardBefore = await shownBoardOf(openOf(feel));
  const { driver, grabAt, movedIds } = await grabSelection(feel, 'B5');
  const target = await emptyPointNear(feel, { x: grabAt.x + 140, y: grabAt.y + 60 });
  const scale = (await cameraOf(openOf(feel))).scale;
  await startTracking(feel, { client: grabAt, scale, restingCorner: minLaidOutCornerOf(boardBefore, movedIds) });
  const leadAt = await leadIntoDrag(feel, driver, grabAt, target);
  await startFrameRecorder(feel.page);
  await movePaced(feel.page, driver, leadAt, target, GESTURE_FRAME_COUNT);
  const tracking = await stopTracking(feel);
  const frames = await stopFrameRecorder(feel.page);
  const jumpPx = await dropAndMeasureJump(feel, driver, movedIds, boardBefore, tracking);
  const lines = [
    assertWithinBudget(feel, previewTrackingOf('B5', `move of ${movedIds.length} boxes, frames until the preview follows`, tracking)),
    assertWithinBudget(feel, p95Of('B5', 'move p95 frame', frames)),
  ];
  assertMovesChecked(feel, 'B5', tracking);
  lines.push(reportFact(feel, 'B5', `drop jump ${formatMeasured(jumpPx)} px (must not jump)`));
  assert.ok(jumpPx < 0.5, `B5 ${feel.viewportName} no element jumps on pointer up, jumped ${jumpPx} px`);
  return lines;
}

async function measureAgentEditMidDrag(feel: FeelBoard): Promise<string[]> {
  const boardBefore = await shownBoardOf(openOf(feel));
  const { driver, grabAt, movedIds } = await grabSelection(feel, 'B9');
  const target = await emptyPointNear(feel, { x: grabAt.x + 140, y: grabAt.y + 60 });
  const scale = (await cameraOf(openOf(feel))).scale;
  await startTracking(feel, { client: grabAt, scale, restingCorner: minLaidOutCornerOf(boardBefore, movedIds) });
  const leadAt = await leadIntoDrag(feel, driver, grabAt, target);
  const halfway = { x: (leadAt.x + target.x) / 2, y: (leadAt.y + target.y) / 2 };
  await movePaced(feel.page, driver, leadAt, halfway, GESTURE_FRAME_COUNT / 3);
  const cameraBeforeOp = await cameraOf(openOf(feel));
  const untouchedBoxId = [...boardBefore.elements.values()].find((element) => element.kind === 'box' && !movedIds.includes(element.id))?.id ?? '';
  const versionBeforeOp = (await boardOf(openOf(feel))).version;
  await controlReplyOf(feel.page, 'whiteboard-op', { boardId: feel.boardId, ops: [{ op: 'set', id: untouchedBoxId, fields: { title: 'Changed while dragging' } }] });
  await feel.panel.locator(`.wb-board-meta[data-board-version="${versionBeforeOp + 1}"]`).waitFor({ timeout: SAVE_TIMEOUT_MS });
  const cameraAfterOp = await cameraOf(openOf(feel));
  await movePaced(feel.page, driver, halfway, target, GESTURE_FRAME_COUNT / 3);
  const tracking = await stopTracking(feel);
  const jumpPx = await dropAndMeasureJump(feel, driver, movedIds, { ...boardBefore, version: versionBeforeOp + 1 }, tracking);
  const cameraMovedPx = Math.hypot(cameraAfterOp.translateX - cameraBeforeOp.translateX, cameraAfterOp.translateY - cameraBeforeOp.translateY);
  const lines = [
    reportFact(feel, 'B9', `camera moved ${formatMeasured(cameraMovedPx)} px and zoom ${cameraBeforeOp.scale} to ${cameraAfterOp.scale} when the op landed (must not move)`),
    assertWithinBudget(feel, previewTrackingOf('B9', 'across the op, frames until the preview follows', tracking)),
    reportFact(feel, 'B9', `drop after the op jumped ${formatMeasured(jumpPx)} px and saved the move (drag not cancelled)`),
  ];
  assertMovesChecked(feel, 'B9', tracking);
  assert.ok(cameraMovedPx === 0 && cameraAfterOp.scale === cameraBeforeOp.scale, `B9 ${feel.viewportName} the mid-drag op leaves the viewport where it was`);
  assert.ok(jumpPx < 0.5, `B9 ${feel.viewportName} the drag continues to the pointer after the op, jumped ${jumpPx} px`);
  return lines;
}

export async function assertBoardFeel(page: Page, viewport: Viewport): Promise<string> {
  const feel = await openFeelBoard(page, viewport);
  const rowMeasures = [measureWheelZoom, measureTouchPinch, measurePan, measureSelect, measurePen, measureNote, measureUndoRedo, measureMove, measureAgentEditMidDrag];
  const lines: string[] = [];
  for (const measureRow of rowMeasures) lines.push(...await measureRow(feel));
  return lines.join('; ');
}
