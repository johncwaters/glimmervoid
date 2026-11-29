import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import type { Viewport } from './cases-core.ts';
import {
  BOARD_FEEL_ELEMENT_COUNT,
  GESTURE_P95_FRAME_BUDGET_MS,
  TRACKING_FRAME_BUDGET,
  ZOOM_ANCHOR_DRIFT_BUDGET_PX,
} from './board-budgets.ts';
import {
  LARGE_MOVE_BOARD_TITLE,
  boardOf,
  cameraOf,
  centerOf,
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
import { layoutBoard } from '../../shared/whiteboard-layout-core.ts';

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

interface TrackingResult {
  framesToTrack: number[];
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

async function touchDriver(page: Page): Promise<PointerDriver> {
  const session = await page.context().newCDPSession(page);
  return {
    press: async (at) => {
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y, id: 1 }] });
    },
    moveTo: async (at) => {
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y: at.y, id: 1 }] });
    },
    release: async () => {
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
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

async function emptyPointNear(feel: FeelBoard, preferred: ScreenPoint): Promise<ScreenPoint> {
  const board = await shownBoardOf(openOf(feel));
  const camera = await cameraOf(openOf(feel));
  const viewportBox = await viewportBoxOf(feel);
  const boxRects = layoutBoard(board).elements.flatMap((laidOut) => (laidOut.kind === 'box' || laidOut.kind === 'frame' ? [screenRectOn(camera, laidOut)] : []));
  const isClearOfBoxes = (point: ScreenPoint) => boxRects.every((rect) => point.x < rect.x - 6 || point.x > rect.x + rect.width + 6 || point.y < rect.y - 6 || point.y > rect.y + rect.height + 6);
  const isInViewport = (point: ScreenPoint) => point.x > viewportBox.x + VIEWPORT_MARGIN_PX && point.y > viewportBox.y + VIEWPORT_MARGIN_PX && point.x < viewportBox.x + viewportBox.width - VIEWPORT_MARGIN_PX && point.y < viewportBox.y + viewportBox.height - VIEWPORT_MARGIN_PX;
  const candidates: ScreenPoint[] = [];
  for (let radius = 0; radius <= 400; radius += 8) {
    for (let turn = 0; turn < 16; turn += 1) {
      const angle = (turn / 16) * Math.PI * 2;
      const point = { x: preferred.x + Math.cos(angle) * radius, y: preferred.y + Math.sin(angle) * radius };
      if (isInViewport(point) && isClearOfBoxes(point)) candidates.push(point);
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

async function startTracking(feel: FeelBoard): Promise<void> {
  await feel.page.evaluate(({ selector, maxFrames }) => {
    const world = document.querySelector<HTMLElement>(`${selector} .wb-world`);
    const tracker = { framesToTrack: [] as number[], stop: () => {} };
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
  }, { selector: feel.panelSelector, maxFrames: MAX_TRACKING_FRAMES });
}

async function stopTracking(feel: FeelBoard): Promise<TrackingResult> {
  await nextFrame(feel.page);
  await nextFrame(feel.page);
  return feel.page.evaluate(() => {
    const tracker = Reflect.get(window, 'harnessBoardFeelTracker') as { framesToTrack: number[]; stop: () => void };
    tracker.stop();
    return { framesToTrack: tracker.framesToTrack };
  });
}

function trackingFramesOf(row: BoardFeelRowId, what: string, tracking: TrackingResult): BoardFeelMeasurement {
  assert.ok(tracking.framesToTrack.length > 0, `${row} ${what}: the gesture gave tracking samples`);
  return { row, what, measured: Math.max(...tracking.framesToTrack), budget: TRACKING_FRAME_BUDGET, unit: 'frames' };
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
  await startTracking(feel);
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

export async function assertBoardFeel(page: Page, viewport: Viewport): Promise<string> {
  const feel = await openFeelBoard(page, viewport);
  const rowMeasures = [measureWheelZoom, measureTouchPinch, measurePan];
  const lines: string[] = [];
  for (const measureRow of rowMeasures) lines.push(...await measureRow(feel));
  return lines.join('; ');
}
