import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page, WebSocket as PageWebSocket } from 'playwright-core';
import { BOARD_ASK_QUESTION, DIRECTOR_DIGEST_TEXT, DIRECTOR_MISFIT_TEXT, KEPT_WORKING_AFTER_QUESTION_TEXT, RESUMED_AFTER_QUESTION_TEXT, SHOWN_PAGE_REPLY, SHOWN_PAGE_TICKED_TEXT, SHOW_CARD_BELOW_COMMAND, STUDIO_PROGRESS_ANSWER } from './cases-core.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readableFloorScale } from '../../public/board-session/board-session-core.ts';
import { NO_PRESENCE, foldPresence } from '../../public/board-session/presence-core.ts';
import { PROGRESS_QUESTION_MAX_CHARS } from '../../shared/contracts/control/board-session-messages.ts';
import { boardElementsOf, boardOf, boxBoardRectsOf, boxScreenRectsOf, cameraOf, clickBoardBoxWhere, controlReplyOf, createBoardOverControl, screenRectOn, showBoardInFocus, shownBoardOf } from './boards.ts';
import { layoutBoard } from '../../shared/whiteboard-layout-core.ts';
import type { ControlFaultController } from './continuity.ts';
import { DRAFT_PR_STATE, FAKE_PR_NUMBER, FAKE_PR_STATE_ENV, FAKE_PR_URL, READY_PR_STATE } from './fake-pr.ts';
import type { Element as BoardElement } from '../../shared/contracts/whiteboard.ts';
import { doesFocusSettleOn } from './menu-record.ts';
import { commitFile, pollFor } from './review-changes.ts';
import { createProject, git } from '../site-capture/isolated-glimmervoid.ts';

const MENU_DIALOG_MS = 1_000;
const BOARD_SESSION_TIMEOUT_MS = 20000;
const ADDRESS_SETTLE_MS = 1500;
const MESSAGE_BAR_SELECTOR = '.bs-pill textarea.chat-composer-input';
const LAYOUT_TOLERANCE_PX = 0.5;
const MERGE_POLL_MS = 250;
const DIRECTOR_TIMEOUT_MS = 60000;
const RAIL_REPAINT_WAIT_MS = 35000;
const DIRECTOR_AWAY_MS = 15000;
const HELD_REPLY_MS = 3000;
const MENU_TIMEOUT_MS = 1000;
const ORCHESTRATOR_MARK = '.bs-mark[data-kind="orchestrator"]';
const MARK_PRESS_TRIAL_MS = 2000;
const WORKING_ORCHESTRATOR_MARK = '.bs-mark[data-kind="orchestrator"][data-state="RUNNING"]';
const REPLY_ROW_HOLD_MS = 3000;
const STOPPED_ORCHESTRATOR_REASON = 'The harness stopped the Orchestrator to pick its agent.';
const REFUSED_AGENT_LIST_TEXT = 'The harness refused the agent list.';
const REFUSED_AGENT_SWITCH_TEXT = 'The harness refused the agent switch.';
const REFUSED_ANSWER_TEXT = 'The harness refused the answer.';
const STALE_REFUSED_ANSWER_TEXT = 'The harness refused an answer sent before Studio closed.';
const REFUSED_MESSAGE_TEXT = 'The harness refused the message.';
const REFUSED_SET_TEXT = 'The harness refused the set.';
const TYPED_MESSAGE = 'Read the staging notes instead.';
const SOCKET_DOWN_MS = 4000;
const CLOSED_SOCKET_TEXT = 'Not connected to the server';
const ALLOWED_PERMISSION_REPLY = 'The operator picked allow-once.';

type StudioControlFaults = Pick<ControlFaultController, 'setPushDelayMs' | 'setReplyDelayMs' | 'failRequestType' | 'clearFailedRequestTypes' | 'stubRequestReply' | 'clearStubbedReplies' | 'dropControlSocketFor' | 'startCountingClientFrames' | 'stopCountingClientFrames'>;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MAP_PAN_STEPS = 10;
const STEADY_PAN_STEPS = 6;
const STEADY_PAN_STEP_PX = 50;
const STEADY_PAN_SETTLE_MS = 1500;
const MAP_PAN_STEP_PX = 1500;
const MAP_GLIDE_SETTLE_MS = 800;
const FIRST_VIEW_CENTER_TOLERANCE_PX = 2;

async function boxOf(page: Page, selector: string): Promise<Box> {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, `${selector} is laid out`);
  return box;
}

function assertSameBox(before: Box, after: Box, what: string): void {
  for (const edge of ['x', 'y', 'width', 'height'] as const) {
    assert.ok(Math.abs(before[edge] - after[edge]) <= LAYOUT_TOLERANCE_PX, `${what} keeps its ${edge} (${before[edge]} then ${after[edge]})`);
  }
}

const StudioMapBoxes = z.object({
  boardId: z.string().nullable().default(null),
  areas: z.array(z.object({ anchorBoxId: z.string(), repoKey: z.string(), repoName: z.string(), repoDir: z.string() })).default([]),
  boxRectById: z.record(z.string(), z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })).default({}),
  boxesBySessionId: z.record(z.string(), z.object({ boxIdByPath: z.record(z.string(), z.string()).default({}) })).default({}),
});

async function studioMapBoardIdOf(page: Page, root: Locator): Promise<string | null> {
  return (await studioMapBoxesOf(page, root)).boardId;
}

async function studioMapBoxesOf(page: Page, root: Locator, pathsBySessionId: Readonly<Record<string, readonly string[]>> = {}): Promise<z.infer<typeof StudioMapBoxes>> {
  const mapSessionId = await orchestratorIdOf(root);
  const cardSessionIds = await studioSessionIdsOf(root);
  return StudioMapBoxes.parse(await page.evaluate(async ({ sessionId, watchedIds, askedPathsBySessionId }) => {
    const tokenReply: unknown = await fetch('/control-token', { credentials: 'same-origin', cache: 'no-store' }).then((response) => response.json());
    const token = typeof tokenReply === 'object' && tokenReply !== null && 'token' in tokenReply && typeof tokenReply.token === 'string' ? tokenReply.token : '';
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/control?token=${encodeURIComponent(token)}`);
    const requestId = `harness-boxes-${Date.now()}`;
    return new Promise<unknown>((resolve) => {
      socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'codemap-boxes-of', requestId, id: sessionId, pathsBySessionId: Object.fromEntries(watchedIds.map((watchedId) => [watchedId, askedPathsBySessionId[watchedId] ?? []])) })));
      socket.addEventListener('message', (event) => {
        const reply: unknown = JSON.parse(String(event.data));
        if (typeof reply !== 'object' || reply === null || Reflect.get(reply, 'requestId') !== requestId) return;
        socket.close();
        resolve(reply);
      });
    });
  }, { sessionId: mapSessionId, watchedIds: [...new Set([...cardSessionIds, ...Object.keys(pathsBySessionId)])], askedPathsBySessionId: pathsBySessionId }));
}

async function shownPageBoundsOf(page: Page): Promise<Box> {
  const deadline = Date.now() + BOARD_SESSION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const hasTick = await frame.locator('#tick').count().then((count) => count > 0, () => false);
      const bounds = hasTick ? await (await frame.frameElement()).boundingBox() : null;
      if (bounds) return bounds;
    }
    await delay(MERGE_POLL_MS);
  }
  assert.fail('the shown page renders on the Studio map');
}

async function mapScaleOf(page: Page): Promise<number> {
  return page.evaluate(() => {
    const world = document.querySelector<HTMLElement>('.board-session-view .wb-world');
    return world ? new DOMMatrixReadOnly(getComputedStyle(world).transform).a : Number.NaN;
  });
}

async function shownPageInViewBoundsOf(page: Page): Promise<Box> {
  const notice = page.locator('.board-session-view .wb-island-agent-change');
  const deadline = Date.now() + BOARD_SESSION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    assert.equal(await notice.isVisible(), false, 'a card a Studio agent shows needs no Show me notice');
    const shownPageBounds = await shownPageBoundsOf(page);
    const viewBounds = await boxOf(page, '.board-session-view .wb-viewport');
    const isInView = shownPageBounds.x >= viewBounds.x && shownPageBounds.y >= viewBounds.y && shownPageBounds.x + shownPageBounds.width <= viewBounds.x + viewBounds.width && shownPageBounds.y + shownPageBounds.height <= viewBounds.y + viewBounds.height;
    if (isInView) return shownPageBounds;
    await delay(MERGE_POLL_MS);
  }
  assert.fail('a card a Studio agent shows comes into the Studio view');
}

function clearMapPointIn(page: Page, bounds: Box): Promise<{ x: number; y: number } | null> {
  return page.evaluate((rect) => {
    for (let row = 1; row < 10; row += 1) {
      for (let column = 1; column < 10; column += 1) {
        const point = { x: rect.x + (rect.width * column) / 10, y: rect.y + (rect.height * row) / 10 };
        const hit = document.elementFromPoint(point.x, point.y);
        if (hit?.closest('.wb-viewport')) return point;
      }
    }
    return null;
  }, bounds);
}

async function studioCameraOf(page: Page): Promise<{ x: number; y: number; scale: number }> {
  return page.evaluate(() => {
    const world = document.querySelector<HTMLElement>('.board-session-view .wb-world');
    const transform = world ? new DOMMatrixReadOnly(getComputedStyle(world).transform) : null;
    return transform ? { x: -transform.e / transform.a, y: -transform.f / transform.a, scale: transform.a } : { x: Number.NaN, y: Number.NaN, scale: Number.NaN };
  });
}

async function verifyStudioCameraKeptAcrossFocusBoard(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  await page.locator('#tab-focus').click();
  const focusSessionId = await page.locator('.focus-rail .session-row[data-id]').first().getAttribute('data-id', { timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.ok(focusSessionId, 'Focus lists a session to show a board beside');
  await page.locator('#tab-board-session').click();
  await root.locator('.wb-viewport').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const viewport = await boxOf(page, '.board-session-view .wb-viewport');
  await page.mouse.move(viewport.x + 30, viewport.y + viewport.height / 2);
  for (let step = 0; step < STEADY_PAN_STEPS; step += 1) await page.mouse.wheel(STEADY_PAN_STEP_PX * 3, STEADY_PAN_STEP_PX * 2);
  const leftCamera = await studioCameraOf(page);
  const focusBoardTitle = `Focus board ${focusSessionId.slice(0, 8)}`;
  const focusBoardId = await createBoardOverControl(page, focusBoardTitle);
  await controlReplyOf(page, 'whiteboard-connect', { boardId: focusBoardId, sessionId: focusSessionId });
  await page.locator('#tab-focus').click();
  await showBoardInFocus(page, focusSessionId, focusBoardTitle);
  await page.locator('#tab-board-session').click();
  await root.locator('.wb-viewport').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  let backCamera = await studioCameraOf(page);
  const isLeftCamera = (camera: { x: number; y: number; scale: number }) => Math.abs(camera.x - leftCamera.x) < 1 && Math.abs(camera.y - leftCamera.y) < 1 && Math.abs(camera.scale - leftCamera.scale) < 0.001;
  await pollFor('the Studio map to paint again after Focus', BOARD_SESSION_TIMEOUT_MS, async () => {
    backCamera = await studioCameraOf(page);
    return isLeftCamera(backCamera) ? true : null;
  }).catch(() => undefined);
  assert.ok(isLeftCamera(backCamera), `the Studio map keeps the camera the operator left after Focus shows another board (left ${JSON.stringify(leftCamera)}, back ${JSON.stringify(backCamera)})`);
  await page.mouse.move(viewport.x + 30, viewport.y + viewport.height / 2);
  for (let step = 0; step < STEADY_PAN_STEPS; step += 1) await page.mouse.wheel(-STEADY_PAN_STEP_PX * 3, -STEADY_PAN_STEP_PX * 2);
}

async function verifyFirstViewClearOfBar(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map has a board on open');
  const barCoveredBoxIds = async () => {
    const bar = await boxOf(page, '.board-session-view .bs-pill');
    const boxRects = await boxScreenRectsOf(page, root, boardId);
    return [...boxRects].filter(([, rect]) => rectsOverlap(rect, bar)).map(([boxId]) => boxId);
  };
  await pollFor('the first map view to settle above the message bar', BOARD_SESSION_TIMEOUT_MS, async () => (await barCoveredBoxIds()).length === 0 ? true : null).catch(() => undefined);
  assert.deepEqual(await barCoveredBoxIds(), [], 'the first map view keeps every box clear of the folded message bar');
}

async function verifyShowOnBoard(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await pillInput.click();
  const showOnBoard = root.locator('.bs-row-agent:not([hidden])', { hasText: SHOWN_PAGE_REPLY }).getByRole('button', { name: 'Show on board', exact: true }).last();
  await showOnBoard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map has a board for the shown page');
  const pageBounds = await shownPageBoundsOf(page);
  const pageCenter = { x: pageBounds.x + pageBounds.width / 2, y: pageBounds.y + pageBounds.height / 2 };
  const shownBoxId = [...await boxScreenRectsOf(page, root, boardId)].find(([, rect]) => pageCenter.x > rect.x && pageCenter.x < rect.x + rect.width && pageCenter.y > rect.y && pageCenter.y < rect.y + rect.height)?.[0];
  assert.ok(shownBoxId, 'the shown page sits in a map box');
  const viewport = await boxOf(page, '.board-session-view .wb-viewport');
  await page.mouse.move(viewport.x + 30, viewport.y + viewport.height / 2);
  for (let step = 0; step < MAP_PAN_STEPS; step += 1) await page.mouse.wheel(MAP_PAN_STEP_PX, MAP_PAN_STEP_PX);
  const isPageInView = async () => {
    const shownBoxRect = (await boxScreenRectsOf(page, root, boardId)).get(shownBoxId);
    return shownBoxRect !== undefined && rectsOverlap(shownBoxRect, viewport);
  };
  assert.equal(await isPageInView(), false, 'panning moves the shown page out of view');
  await pillInput.click();
  await showOnBoard.click();
  await pollFor('Show on board to bring the shown page back into view', BOARD_SESSION_TIMEOUT_MS, async () => await isPageInView() ? true : null);
}

function isRectWithin(inner: Box, outer: Box): boolean {
  const slackPx = 2;
  return inner.x >= outer.x - slackPx && inner.y >= outer.y - slackPx && inner.x + inner.width <= outer.x + outer.width + slackPx && inner.y + inner.height <= outer.y + outer.height + slackPx;
}

async function clearMapArea(page: Page): Promise<Box> {
  return page.evaluate(() => {
    const viewport = document.querySelector('.board-session-view .wb-viewport')?.getBoundingClientRect();
    const dockSlot = document.querySelector('.board-session-view .bs-dock-slot')?.getBoundingClientRect();
    const guide = document.querySelector<HTMLElement>('.board-session-view .bs-guide');
    if (!viewport || !dockSlot) return { x: 0, y: 0, width: 0, height: 0 };
    const guideReservePx = guide && !guide.hidden ? Math.max(0, viewport.right - guide.getBoundingClientRect().left) : 0;
    return { x: viewport.x + 24, y: viewport.y + 64, width: viewport.width - 48 - guideReservePx, height: dockSlot.top - viewport.y - 64 };
  });
}

async function verifyShownCardKeepsMapInView(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map is known');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await pillInput.click();
  await root.locator('.bs-log').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const pageReplyRow = root.locator('.bs-row-agent:not([hidden])', { hasText: SHOWN_PAGE_REPLY }).last();
  const pageReplyChangeAt = await pageReplyRow.getAttribute('data-board-change-at');
  const anchorBox = (await boardElementsOf(page, root, boardId)).find((element) => element.kind === 'box' && element.title.startsWith('Map at'));
  assert.ok(anchorBox, 'the map has its freshness box to show a card below');
  await root.getByRole('button', { name: 'Fit', exact: true }).click();
  const viewport = await boxOf(page, '.board-session-view .wb-viewport');
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const anchorRect = (await boxScreenRectsOf(page, root, boardId)).get(anchorBox.id);
    const dockTop = (await boxOf(page, '.board-session-view .bs-dock-slot')).y;
    assert.ok(anchorRect, 'the freshness box is laid out');
    const shiftPx = dockTop - 16 - (anchorRect.y + anchorRect.height);
    if (Math.abs(shiftPx) < 4) break;
    await page.mouse.move(viewport.x + 30, viewport.y + viewport.height / 2);
    await page.mouse.wheel(0, -shiftPx);
    await delay(MAP_GLIDE_SETTLE_MS);
  }
  const shownBefore = await boxScreenRectsOf(page, root, boardId);
  const clearBefore = await clearMapArea(page);
  const visibleBefore = [...shownBefore].filter(([, rect]) => isRectWithin(rect, clearBefore)).map(([boxId]) => boxId);
  assert.ok(visibleBefore.includes(anchorBox.id), 'the freshness box sits just above the open log before the card is shown');
  await pillInput.fill(`${SHOW_CARD_BELOW_COMMAND}${anchorBox.id}`);
  await pillInput.press('Enter');
  const shownCardBoxId = await pollFor('the shown card to land on the map', BOARD_SESSION_TIMEOUT_MS, async () => [...(await boxScreenRectsOf(page, root, boardId)).keys()].find((boxId) => !shownBefore.has(boxId)) ?? null);
  const isCardRevealed = async () => {
    const shownCardRect = (await boxScreenRectsOf(page, root, boardId)).get(shownCardBoxId);
    return shownCardRect !== undefined && isRectWithin(shownCardRect, await clearMapArea(page));
  };
  await pollFor('the shown card to come inside the clear map area', BOARD_SESSION_TIMEOUT_MS, async () => await isCardRevealed() ? true : null);
  const shownAfter = await boxScreenRectsOf(page, root, boardId);
  const clearAfter = await clearMapArea(page);
  const stillVisible = visibleBefore.filter((boxId) => { const rect = shownAfter.get(boxId); return rect !== undefined && isRectWithin(rect, clearAfter); });
  assert.ok(stillVisible.length > 0, `revealing a card below the map keeps a box that was in view (before: ${visibleBefore.join(', ')})`);
  assert.equal(await pageReplyRow.getAttribute('data-board-change-at'), pageReplyChangeAt, 'a later turn\'s board change leaves an earlier reply\'s Show on board where it was');
}

async function verifyShownPageOnMap(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const scaleBefore = await mapScaleOf(page);
  await pillInput.fill('show-page');
  await pillInput.press('Enter');
  const shownPageBounds = await shownPageInViewBoundsOf(page);
  assert.equal(await mapScaleOf(page), scaleBefore, 'the map keeps its zoom while a shown card comes into view');
  const openPoint = await page.evaluate((bounds) => {
    for (let row = 1; row < 10; row += 1) {
      for (let column = 1; column < 10; column += 1) {
        const point = { x: bounds.x + (bounds.width * column) / 10, y: bounds.y + (bounds.height * row) / 10 };
        const hit = document.elementFromPoint(point.x, point.y);
        if (hit?.closest('.wb-viewport')) return point;
      }
    }
    return null;
  }, shownPageBounds);
  assert.ok(openPoint, 'part of the shown page is clear of the Studio cards and log');
  await page.mouse.click(openPoint.x, openPoint.y);
  const viewerPage = page.frameLocator('iframe.wb-image-viewer-page');
  await viewerPage.getByRole('button', { name: 'Tick', exact: true }).click({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await viewerPage.getByRole('button', { name: SHOWN_PAGE_TICKED_TEXT, exact: true }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.keyboard.press('Escape');
  assert.equal(await root.locator('.bs-pill-address').isHidden(), true, 'a page an agent showed on the map takes no address');
  await verifyShowOnBoard(page);
  await verifyShownCardKeepsMapInView(page);
}

async function waitForSteadyStudioCamera(page: Page, reason: string): Promise<void> {
  await pollFor(reason, BOARD_SESSION_TIMEOUT_MS, async () => {
    const cameraBefore = await studioCameraOf(page);
    await nextFrames(page);
    const cameraAfter = await studioCameraOf(page);
    return cameraBefore.x === cameraAfter.x && cameraBefore.y === cameraAfter.y && cameraBefore.scale === cameraAfter.scale ? true : null;
  });
}

async function verifyShowOnBoardFramesLatestMapChange(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map is known');
  const anchorBox = (await boardElementsOf(page, root, boardId)).find((element) => element.kind === 'box' && element.title.startsWith('Map at'));
  assert.ok(anchorBox, 'the map has its freshness box to show cards beside');
  const otherBoardId = await createBoardOverControl(page, 'Elsewhere board');
  const boxIdsBefore = new Set((await boxScreenRectsOf(page, root, boardId)).keys());
  await pillInput.click();
  await pillInput.fill(`show-twice-then-elsewhere ${anchorBox.id} ${otherBoardId}`);
  await pillInput.press('Enter');
  const showOnBoard = root.locator('.bs-row-agent:not([hidden])', { hasText: 'Shown on both sides of the map card' }).getByRole('button', { name: 'Show on board', exact: true });
  await showOnBoard.waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  const shownCardIds = await pollFor('both shown cards to land on the map', BOARD_SESSION_TIMEOUT_MS, async () => {
    const newBoxIds = [...(await boxScreenRectsOf(page, root, boardId)).keys()].filter((boxId) => !boxIdsBefore.has(boxId));
    return newBoxIds.length === 2 ? newBoxIds : null;
  });
  const anchorRect = (await boxScreenRectsOf(page, root, boardId)).get(anchorBox.id);
  assert.ok(anchorRect, 'the freshness box is laid out');
  const shownRectOf = async (boxId: string) => (await boxScreenRectsOf(page, root, boardId)).get(boxId);
  const firstShownId = await pollFor('the card shown first to sit left of the freshness box', BOARD_SESSION_TIMEOUT_MS, async () => {
    for (const boxId of shownCardIds) {
      const rect = await shownRectOf(boxId);
      if (rect && rect.x + rect.width <= anchorRect.x) return boxId;
    }
    return null;
  });
  const secondShownId = shownCardIds.find((boxId) => boxId !== firstShownId);
  assert.ok(secondShownId, 'the second shown card is on the map');
  const secondRectBefore = await shownRectOf(secondShownId);
  assert.ok(secondRectBefore && secondRectBefore.x >= anchorRect.x + anchorRect.width, 'the card shown second sits right of the freshness box');
  await waitForSteadyStudioCamera(page, 'the map to settle after the shown cards arrive');
  const viewport = await boxOf(page, '.board-session-view .wb-viewport');
  await page.mouse.move(viewport.x + 30, viewport.y + viewport.height / 2);
  for (let step = 0; step < MAP_PAN_STEPS; step += 1) await page.mouse.wheel(MAP_PAN_STEP_PX, 0);
  await waitForSteadyStudioCamera(page, 'the map to settle after panning');
  const isLeftOfView = (rect: Box | undefined) => rect !== undefined && rect.x + rect.width < viewport.x;
  assert.ok(isLeftOfView(await shownRectOf(secondShownId)), 'panning moves both shown cards out of view to the left');
  await pillInput.click();
  await showOnBoard.click();
  await pollFor('Show on board to bring the card shown last on the map into view', BOARD_SESSION_TIMEOUT_MS, async () => {
    const secondRect = await shownRectOf(secondShownId);
    return secondRect !== undefined && isRectWithin(secondRect, await clearMapArea(page)) ? true : null;
  });
  await waitForSteadyStudioCamera(page, 'the map to settle after Show on board');
  const firstRect = await shownRectOf(firstShownId);
  assert.ok(firstRect, 'the card shown first is laid out');
  assert.equal(rectsOverlap(firstRect, await clearMapArea(page)), false, 'Show on board frames the reply\'s latest map change, not its first, and a change on another board is not its to show');
}

async function verifyBranchNewsTurnShowsNoReply(page: Page, studioMainId: string): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const mainTurnRows = root.locator(`.bs-row-agent[data-session-id="${studioMainId}"]`);
  const mainTurnPartIdsOf = () => mainTurnRows.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-part-id') ?? ''));
  const knownPartIds = new Set(await mainTurnPartIdsOf());
  await addressBranch(page);
  await pillInput.fill('branch-follow-up');
  await pillInput.press('Enter');
  const newsTurnPartId = await pollFor('branch news to start a turn on the Orchestrator', DIRECTOR_TIMEOUT_MS, async () => (await mainTurnPartIdsOf()).find((partId) => !knownPartIds.has(partId)) ?? null);
  const newsReplyRow = root.locator(`.bs-row-agent[data-session-id="${studioMainId}"][data-part-id="${newsTurnPartId}"]:not([hidden])`);
  const hasShownNewsReply = await newsReplyRow.waitFor({ state: 'attached', timeout: REPLY_ROW_HOLD_MS }).then(() => true, () => false);
  assert.equal(hasShownNewsReply, false, 'the log shows no reply row for a turn branch news started when the director gave no chat line');
  await clearAddress(page);
}

function prCardLinesOf(element: BoardElement | undefined): Record<string, string> | null {
  if (element?.kind !== 'box' || element.pullRequest?.url !== FAKE_PR_URL) return null;
  return Object.fromEntries(element.lines.map((line) => [line.key ?? '', line.text]));
}

async function prCardWith(page: Page, root: Locator, boardId: string, expectedLines: Record<string, string>): Promise<BoardElement> {
  return pollFor(`the pull request card showing ${JSON.stringify(expectedLines)}`, BOARD_SESSION_TIMEOUT_MS, async () => {
    const card = (await boardElementsOf(page, root, boardId)).find((element) => prCardLinesOf(element) !== null);
    const lines = prCardLinesOf(card);
    if (!card || !lines) return null;
    return Object.entries(expectedLines).every(([key, text]) => lines[key] === text) ? card : null;
  });
}

function rectsOverlap(first: Box, second: Box): boolean {
  return first.x < second.x + second.width && second.x < first.x + first.width && first.y < second.y + second.height && second.y < first.y + first.height;
}

const CLEAR_CANVAS_INSET_PX = 40;

async function bringBoxIntoView(page: Page, root: Locator, boardId: string, boxId: string): Promise<void> {
  const viewport = await root.locator('.wb-viewport').boundingBox();
  const cardOnScreen = (await boxScreenRectsOf(page, root, boardId)).get(boxId);
  assert.ok(viewport && cardOnScreen, 'the map and the card are laid out');
  const center = { x: cardOnScreen.x + cardOnScreen.width / 2, y: cardOnScreen.y + cardOnScreen.height / 2 };
  const isInView = center.x > viewport.x && center.x < viewport.x + viewport.width && center.y > viewport.y && center.y < viewport.y + viewport.height;
  if (isInView && (await clearMapPointIn(page, cardOnScreen)) !== null) return;
  if (isInView) {
    await page.mouse.move(viewport.x + viewport.width - CLEAR_CANVAS_INSET_PX, viewport.y + CLEAR_CANVAS_INSET_PX * 3);
    await page.mouse.wheel(0, cardOnScreen.y - (viewport.y + CLEAR_CANVAS_INSET_PX * 3));
    await delay(MAP_GLIDE_SETTLE_MS);
    return;
  }
  await page.locator('.wb-island-agent-change', { hasText: `#${FAKE_PR_NUMBER}` }).getByRole('button', { name: 'Show me', exact: true }).click({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await delay(MAP_GLIDE_SETTLE_MS);
}

async function verifyPrCardOnMap(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const statePath = process.env[FAKE_PR_STATE_ENV] ?? '';
  assert.ok(statePath.length > 0, 'the harness serves a fake gh with a pull request state file');
  fs.writeFileSync(statePath, JSON.stringify(DRAFT_PR_STATE));
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map board is known');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await addressBranch(page);
  await pillInput.fill('open-pr');
  await pillInput.press('Enter');
  const draftCard = await prCardWith(page, root, boardId, { State: 'Draft', Checks: 'Running', Review: 'Needs review' });
  assert.ok(draftCard.kind === 'box' && draftCard.title === `#${FAKE_PR_NUMBER} Add refunds beside the card module`, 'the card names the pull request number and title');
  const rectsBefore = await boxBoardRectsOf(page, root, boardId);
  const cardBefore = rectsBefore.get(draftCard.id);
  assert.ok(cardBefore, 'the pull request card is laid out on the map');
  const coveredBoxIds = [...rectsBefore].filter(([boxId, rect]) => boxId !== draftCard.id && rectsOverlap(cardBefore, rect)).map(([boxId]) => boxId);
  assert.deepEqual(coveredBoxIds, [], 'the pull request card covers no map box');

  fs.writeFileSync(statePath, JSON.stringify(READY_PR_STATE));
  await pillInput.fill('mark-pr-ready');
  await pillInput.press('Enter');
  const readyCard = await prCardWith(page, root, boardId, { State: 'Open', Checks: 'Passing', Review: 'Approved', Merge: 'Ready' });
  assert.equal(readyCard.id, draftCard.id, 'the status changes on the same card');
  const cardAfter = (await boxBoardRectsOf(page, root, boardId)).get(readyCard.id);
  assert.ok(cardAfter, 'the updated card is still laid out');
  assertSameBox(cardBefore, cardAfter, 'the pull request card');

  await page.evaluate(() => {
    const openedUrls: string[] = [];
    Reflect.set(window, '__openedPrUrls', openedUrls);
    window.open = (url) => {
      openedUrls.push(String(url));
      return null;
    };
  });
  await page.route('**/open-external', async (route) => {
    const requested: unknown = JSON.parse(route.request().postData() ?? '{}');
    await page.evaluate((url) => (Reflect.get(window, '__openedPrUrls') as string[]).push(url), String(Reflect.get(requested as object, 'url')));
    await route.fulfill({ status: 200, body: '{}' });
  });
  await bringBoxIntoView(page, root, boardId, readyCard.id);
  const cardOnScreen = (await boxScreenRectsOf(page, root, boardId)).get(readyCard.id);
  assert.ok(cardOnScreen, 'the card is on screen');
  const clearPoint = await clearMapPointIn(page, cardOnScreen);
  assert.ok(clearPoint, 'part of the pull request card is clear of the Studio cards and log');
  await page.mouse.click(clearPoint.x, clearPoint.y);
  await page.waitForFunction((url) => (Reflect.get(window, '__openedPrUrls') as string[]).includes(url), FAKE_PR_URL, { timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.unroute('**/open-external');
  assert.match(String(await root.locator('.bs-pill-address-text').textContent()), /^To /, 'clicking the pull request card leaves the message bar addressed as it was');
  await clearAddress(page);
}

async function orchestratorIdOf(root: Locator): Promise<string> {
  const orchestratorMark = root.locator(ORCHESTRATOR_MARK).first();
  await orchestratorMark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const orchestratorId = await orchestratorMark.getAttribute('data-agent-id');
  assert.ok(orchestratorId, 'the Orchestrator mark names its session');
  return orchestratorId;
}

function studioSessionIdsOf(root: Locator): Promise<string[]> {
  return root.locator('.bs-mark:is([data-kind="orchestrator"], [data-kind="branch"])').evaluateAll((marks) => marks.flatMap((mark) => mark.getAttribute('data-agent-id') ?? []));
}

async function openInspectorOf(root: Locator, agentId: string): Promise<Locator> {
  const inspector = root.locator(`.bs-inspector[data-agent-id="${agentId}"]`);
  if (await inspector.count() > 0) return inspector;
  await closeInspector(root);
  const mark = root.locator(`.bs-mark[data-agent-id="${agentId}"]`);
  const canPressMark = await mark.click({ trial: true, timeout: MARK_PRESS_TRIAL_MS }).then(() => true, () => false);
  if (!canPressMark) {
    await root.getByRole('button', { name: 'Fit', exact: true }).click();
    await delay(MAP_GLIDE_SETTLE_MS);
  }
  await mark.click();
  await inspector.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  return inspector;
}

async function openOrchestratorInspector(root: Locator): Promise<Locator> {
  return openInspectorOf(root, await orchestratorIdOf(root));
}

async function closeInspector(root: Locator): Promise<void> {
  const inspector = root.locator('.bs-inspector');
  if (await inspector.count() === 0) return;
  await inspector.locator('[data-action="board-session-inspector-close"]').click();
  await inspector.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function addressCardBox(page: Page, pillBefore: Box): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await pillInput.fill('@card');
  const mention = root.getByRole('option').first();
  await mention.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.match(await mention.textContent() ?? '', /card/, 'the box picker offers the card file');
  const [studioArea] = (await studioMapBoxesOf(page, root)).areas;
  assert.ok(studioArea, 'Studio has a repo area');
  assert.equal(await root.locator('.bs-mention-group').first().textContent(), studioArea.repoName, 'the box picker groups its boxes under the name of their repo');
  await pillInput.press('Enter');
  await page.waitForFunction((addressStart) => (document.querySelector('.board-session-view .bs-pill-address-text')?.textContent ?? '').startsWith(addressStart), `New branch on ${studioArea.repoName} `, { timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await pillInput.inputValue(), '', 'picking a box takes the @ mention out of the pill');
  assertSameBox(pillBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill with a branch address');
}

async function addressBranch(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  await root.locator(MESSAGE_BAR_SELECTOR).click();
  await root.locator('.bs-row-agent.bs-row-branch .bs-face').last().click();
  const [studioArea] = (await studioMapBoxesOf(page, root)).areas;
  assert.ok(studioArea, 'Studio has a repo area');
  await page.waitForFunction((addressStart) => (document.querySelector('.board-session-view .bs-pill-address-text')?.textContent ?? '').startsWith(addressStart), `To ${studioArea.repoName} `, { timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.match(await root.locator('.bs-row-you.bs-row-branch .bs-bubble-who').last().textContent() ?? '', new RegExp(`^To ${studioArea.repoName} `), 'a log row to a branch names its repo');
}

async function clearAddress(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  await root.locator('.bs-pill-address-clear').click();
  await root.locator('.bs-pill-address-text').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function verifyBranch(page: Page, pillBefore: Box): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await verifyMentionKeys(root);
  await addressCardBox(page, pillBefore);
  await pillInput.fill('Add refunds');
  await pillInput.press('Enter');
  const branchReply = root.locator('.bs-row-agent.bs-row-branch', { hasText: 'Committed refunds' }).first();
  await branchReply.waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  await root.locator('.bs-row-you.bs-row-branch', { hasText: 'Add refunds' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-row-you.bs-row-branch', { hasText: 'You are a branch' }).count(), 0, 'the branch bubble shows only what the operator typed');
  const branchMark = root.locator('.bs-mark[data-kind="branch"]').first();
  await branchMark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const branchSessionId = await branchMark.getAttribute('data-agent-id');
  assert.ok(branchSessionId, 'the branch mark names its session');
  await closeInspector(root);
  assert.equal(await branchMark.locator('.bs-mark-name').isVisible(), false, 'a branch mark shows no name on the map until it is hovered or picked');
  await branchMark.hover();
  assert.equal(await branchMark.locator('.bs-mark-name').isVisible(), true, 'hovering a branch mark shows its name');
  await page.mouse.move(0, 0);
  assert.equal(await root.locator('.bs-inspector').count(), 0, 'a closed inspector leaves no panel until a mark is picked');
  const branchInspector = await openInspectorOf(root, branchSessionId);
  assert.equal(await branchMark.locator('.bs-mark-name').isVisible(), true, 'a picked mark keeps its name shown');
  assert.equal(await branchInspector.getAttribute('data-kind'), 'branch', 'picking a branch mark opens its inspector');
  assertSameBox(pillBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill with the inspector open');
  await branchInspector.locator('.bs-inspector-misfit:not([hidden])').waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  assert.equal(await branchInspector.locator('.bs-inspector-misfit-text').textContent(), DIRECTOR_MISFIT_TEXT, 'a branch turn the Director judges off its task flags the inspector with the reason');
  assert.equal(await branchInspector.locator('.bs-inspector-group', { hasText: 'Parent' }).locator('.bs-inspector-ref').count(), 1, 'the branch inspector names its parent');
  const orchestratorId = await orchestratorIdOf(root);
  await branchInspector.locator('.bs-inspector-ref').first().click();
  const orchestratorInspector = root.locator(`.bs-inspector[data-agent-id="${orchestratorId}"]`);
  await orchestratorInspector.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await orchestratorInspector.locator(`.bs-inspector-ref[data-agent-id="${branchSessionId}"]`).count(), 1, 'the Orchestrator inspector lists the branch among its children');
  await orchestratorInspector.locator(`.bs-inspector-ref[data-agent-id="${branchSessionId}"]`).click();
  await branchInspector.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const branchMenu = root.locator('.bs-inspector-menu');
  await branchInspector.locator('[data-action="board-session-agent-menu"]').click();
  await branchMenu.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.keyboard.press('Escape');
  await branchMenu.waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await branchInspector.isVisible(), true, 'Escape in the agent menu closes only the menu');
  await verifyOpenInspectorMenuLocksStudio(page, branchInspector);
  await verifyLeavingStudioClosesInspectorMenu(page, branchInspector);
  await verifyOnePressSwitchesInspector(page, root, branchSessionId);
  await verifyInspectorMenuItemsOpenTheirDialogs(page, branchInspector);
  await branchInspector.locator('[data-action="board-session-agent-menu"]').click();
  await root.locator('.bs-inspector-menu [data-action="board-session-agent-close"]').click();
  const closeRefusal = branchInspector.locator('.bs-inspector-refusal:not([hidden])');
  await closeRefusal.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.match(await closeRefusal.textContent() ?? '', /uncommitted changes or commits/, 'Close refuses a branch holding unlanded work and says why in its inspector');
  await branchInspector.locator('[data-action="board-session-message"]').click();
  await page.waitForFunction((addressStart) => (document.querySelector('.board-session-view .bs-pill-address-text')?.textContent ?? '').startsWith(addressStart), 'To ', { timeout: BOARD_SESSION_TIMEOUT_MS });

  await clearAddress(page);
  await addressBranch(page);
  assert.equal(await pillInput.inputValue(), '', 'the message bar is empty before Backspace');
  await pillInput.press('Backspace');
  await root.locator('.bs-pill-address').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await addressBranch(page);
  await pillInput.fill('branch-follow-up');
  await pillInput.press('Enter');
  await root.locator('.bs-row-agent.bs-row-branch', { hasText: 'Refunds reuse' }).first().waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  await root.locator('.bs-inspector[data-flagged]').first().waitFor({ state: 'detached', timeout: DIRECTOR_TIMEOUT_MS }).catch(() => undefined);
  assert.equal(await root.locator('.bs-inspector[data-flagged]').count(), 0, 'the flag leaves once a later turn fits the task');
  await verifyWorkingBranchShowsActivity(page, root, branchSessionId);
  await pillInput.fill('edit-shop');
  await pillInput.press('Enter');
  await verifyBranchMarkRestsOnItsStep(page, root, branchSessionId);
  await verifyStepCardOpensBranchInspector(page, root, branchSessionId);
  await verifyBranchTurnWithoutChatLineShowsNoReply(root, branchSessionId);
  await closeInspector(root);
  assertSameBox(pillBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill after the branch agent edits');
}

type PlantedRecordsOf = (sessionId: string, vendorSessionId: string) => Record<string, unknown>[];

const PLANTED_TINT_REACH_PX = 3;
const PLANTED_RESET_PROMPT = 'harness presence reset';
const MARK_CHAIN_MAX_MS = 2000;
const MARK_FRAME_SLACK_MS = 100;
const STUDIO_MAP_SHOT_PATH = process.env.GLIMMERVOID_STUDIO_MAP_SHOT ?? null;
const STUDIO_PULSE_SHOT_PATH = process.env.GLIMMERVOID_STUDIO_PULSE_SHOT ?? null;
const DIRECTOR_ANSWER_SHOT_PATH = process.env.GLIMMERVOID_DIRECTOR_ANSWER_SHOT ?? null;
const PULSE_SHOT_WAIT_MS = 3000;
const PULSE_SHOT_MARGIN_PX = 120;
const PulseLog = z.array(z.object({ atMs: z.number(), event: z.enum(['pulse', 'ping']), agentId: z.string() }));
const TraceReply = z.looseObject({ type: z.literal('session-trace-response'), id: z.string(), records: z.array(z.looseObject({ vendorSessionId: z.string() })) });
const MarkPhaseLog = z.array(z.object({ atMs: z.number(), agentId: z.string(), phase: z.string() }));

async function tintTiersAt(root: Locator, rect: Box): Promise<string[]> {
  const tints = await root.locator('.bs-mark-tint').evaluateAll((elements) => elements.map((element) => {
    const bounds = element.getBoundingClientRect();
    return { tier: element.getAttribute('data-tier') ?? '', x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  }));
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  return tints.filter((tint) => Math.hypot(tint.x - center.x, tint.y - center.y) <= PLANTED_TINT_REACH_PX).map((tint) => tint.tier);
}

async function recordMarkPhases(page: Page): Promise<void> {
  await page.evaluate(() => {
    const phaseLog: { atMs: number; agentId: string; phase: string }[] = [];
    Reflect.set(window, 'harnessMarkPhaseLog', phaseLog);
    const note = (mark: Element) => phaseLog.push({ atMs: performance.now(), agentId: mark.getAttribute('data-agent-id') ?? '', phase: mark.getAttribute('data-phase') ?? '' });
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes' && mutation.target instanceof Element) note(mutation.target);
        for (const added of mutation.addedNodes) {
          if (!(added instanceof Element)) continue;
          for (const mark of [added, ...added.querySelectorAll('.bs-mark')].filter((element) => element.matches('.bs-mark'))) note(mark);
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase'] });
  });
}

async function markPhasesOf(page: Page, agentId: string): Promise<z.infer<typeof MarkPhaseLog>> {
  const phaseLog = MarkPhaseLog.parse(await page.evaluate(() => Reflect.get(window, 'harnessMarkPhaseLog') ?? []));
  return phaseLog.filter((entry) => entry.agentId === agentId);
}

async function homeBoxIdOf(page: Page, branchSessionId: string): Promise<string> {
  const homeBoxId = await page.evaluate(async (sessionId) => {
    const sessionsUrl = '/state/collections/sessions.ts';
    const { default: sessionsCollection } = await import(sessionsUrl);
    const parentBox: unknown = Reflect.get(Reflect.get(sessionsCollection.state.byId[sessionId] ?? {}, 'parent') ?? {}, 'box');
    if (typeof parentBox !== 'object' || parentBox === null) return null;
    const stepId: unknown = Reflect.get(parentBox, 'stepId');
    const boxId: unknown = Reflect.get(parentBox, 'id');
    return typeof stepId === 'string' ? stepId : typeof boxId === 'string' ? boxId : null;
  }, branchSessionId);
  assert.ok(homeBoxId, `the branch ${branchSessionId} names the step card it rests on`);
  return homeBoxId;
}

async function verifyBranchMarkRestsOnItsStep(page: Page, root: Locator, branchSessionId: string): Promise<void> {
  const homeBoxId = await homeBoxIdOf(page, branchSessionId);
  const restingMark = root.locator(`.bs-mark[data-agent-id="${branchSessionId}"][data-phase="resting"][data-box-id="${homeBoxId}"]`);
  const hasRested = await restingMark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(hasRested, true, `a branch whose turn ended rests its mark on its plan step card ${homeBoxId}`);
  assert.equal(await root.locator('.bs-mark[data-kind="orchestrator"] .bs-mark-brand').count(), 1, 'the Orchestrator shows on the map as the brand mark');
  assert.equal(await root.locator('.bs-repo-agent').count(), 0, 'repo cards carry no branch agent mark');
}

async function assertMarkOnBox(root: Locator, agentId: string, boxRect: Box, reason: string): Promise<void> {
  const mark = root.locator(`.bs-mark[data-agent-id="${agentId}"][data-phase="working"]`);
  const isWorking = await mark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
  const shownMarks = await root.locator(`.bs-mark[data-agent-id="${agentId}"]`).evaluateAll((elements) => elements.map((element) => ({ phase: element.getAttribute('data-phase'), state: element.getAttribute('data-state'), boxId: element.getAttribute('data-box-id') })));
  assert.equal(isWorking, true, `${reason}: the mark shows working (marks ${JSON.stringify(shownMarks)})`);
  const markBounds = await mark.boundingBox();
  assert.ok(markBounds, `the mark of ${agentId} is laid out`);
  const center = { x: markBounds.x + markBounds.width / 2, y: markBounds.y + markBounds.height / 2 };
  const isOnBoxTop = center.x >= boxRect.x && center.x <= boxRect.x + boxRect.width && Math.abs(center.y - boxRect.y) <= markBounds.height;
  assert.equal(isOnBoxTop, true, `${reason} (mark ${JSON.stringify(center)}, box ${JSON.stringify(boxRect)})`);
}

function assertTravelledWithinChain(phases: z.infer<typeof MarkPhaseLog>, arrivalPhase: string, reason: string): void {
  const arrivalIndex = phases.findLastIndex((entry) => entry.phase === arrivalPhase);
  const departure = phases.slice(0, arrivalIndex).findLast((entry) => entry.phase === 'travelling');
  const arrival = phases[arrivalIndex];
  assert.ok(departure && arrival, `${reason}: the mark travelled then arrived (${JSON.stringify(phases)})`);
  assert.ok(arrival.atMs - departure.atMs <= MARK_CHAIN_MAX_MS + MARK_FRAME_SLACK_MS, `${reason}: the move lands within ${MARK_CHAIN_MAX_MS} ms (${arrival.atMs - departure.atMs} ms)`);
}

interface LivePlant {
  sessionId: string;
  plantedRecordsOf: (vendorSessionId: string) => Record<string, unknown>[];
}

interface PlantedTraceRoute {
  plantOnNextLoad: (plantedRecordsOf: PlantedRecordsOf | null) => void;
  plantInLiveReplies: (livePlant: LivePlant | null) => void;
  announceTraceChanged: (sessionId: string) => void;
  delayMapBoxesReplies: (delayMs: number) => void;
  delayPlantedReplyOf: (sessionId: string | null, delayMs: number) => void;
  plantInEveryLoadReply: (shouldPlantEveryReply: boolean) => void;
  livePlantCount: () => number;
  plantedSessionIds: () => ReadonlySet<string>;
}

async function routePlantedTraceRecords(page: Page): Promise<PlantedTraceRoute> {
  let armedRecordsOf: PlantedRecordsOf | null = null;
  let armedLivePlant: LivePlant | null = null;
  let livePlantCount = 0;
  let mapBoxesReplyDelayMs = 0;
  let plantedReplyDelay: { sessionId: string; delayMs: number } | null = null;
  let plantsEveryLoadReply = false;
  const plantedSessionIds = new Set<string>();
  const vendorSessionIdBySessionId = new Map<string, string>();
  const sendToPageSides = new Set<(frameText: string) => void>();
  await page.routeWebSocket((url) => url.pathname === '/control', (pageSide) => {
    const serverSide = pageSide.connectToServer();
    const sendToPage = (frameText: string) => pageSide.send(frameText);
    sendToPageSides.add(sendToPage);
    let isPageSideOpen = true;
    pageSide.onMessage((message) => serverSide.send(message));
    serverSide.onMessage((message) => {
      const frameText = typeof message === 'string' ? message : message.toString('utf8');
      if (mapBoxesReplyDelayMs > 0 && frameText.includes('"codemap-boxes-of-response"') && !frameText.includes('harness-boxes-')) {
        void delay(mapBoxesReplyDelayMs).then(() => {
          if (isPageSideOpen) pageSide.send(message);
        });
        return;
      }
      const traceReply = frameText.includes('"session-trace-response"') ? TraceReply.safeParse(JSON.parse(frameText)) : null;
      if (traceReply?.success !== true) {
        pageSide.send(message);
        return;
      }
      const lastVendorSessionId = traceReply.data.records.at(-1)?.vendorSessionId;
      if (lastVendorSessionId !== undefined) vendorSessionIdBySessionId.set(traceReply.data.id, lastVendorSessionId);
      const livePlant = armedLivePlant;
      const liveVendorSessionId = livePlant?.sessionId === traceReply.data.id ? vendorSessionIdBySessionId.get(traceReply.data.id) : undefined;
      if (livePlant !== null && liveVendorSessionId !== undefined) {
        livePlantCount += 1;
        pageSide.send(JSON.stringify({ ...traceReply.data, records: [...traceReply.data.records, ...livePlant.plantedRecordsOf(liveVendorSessionId)] }));
        return;
      }
      const vendorSessionId = plantsEveryLoadReply || !plantedSessionIds.has(traceReply.data.id) ? lastVendorSessionId : undefined;
      if (armedRecordsOf === null || vendorSessionId === undefined) {
        pageSide.send(message);
        return;
      }
      plantedSessionIds.add(traceReply.data.id);
      const plantedFrameText = JSON.stringify({ ...traceReply.data, records: [...traceReply.data.records, ...armedRecordsOf(traceReply.data.id, vendorSessionId)] });
      if (plantedReplyDelay?.sessionId !== traceReply.data.id) {
        pageSide.send(plantedFrameText);
        return;
      }
      void delay(plantedReplyDelay.delayMs).then(() => {
        if (isPageSideOpen) pageSide.send(plantedFrameText);
      });
    });
    pageSide.onClose(() => {
      isPageSideOpen = false;
      sendToPageSides.delete(sendToPage);
      serverSide.close();
    });
    serverSide.onClose(() => pageSide.close());
  });
  return {
    plantOnNextLoad: (plantedRecordsOf) => {
      plantedSessionIds.clear();
      armedRecordsOf = plantedRecordsOf;
    },
    plantInLiveReplies: (livePlant) => {
      armedLivePlant = livePlant;
      livePlantCount = 0;
    },
    announceTraceChanged: (sessionId) => {
      for (const sendToPage of sendToPageSides) sendToPage(JSON.stringify({ type: 'session-trace-changed', id: sessionId }));
    },
    delayMapBoxesReplies: (delayMs) => {
      mapBoxesReplyDelayMs = delayMs;
    },
    delayPlantedReplyOf: (sessionId, delayMs) => {
      plantedReplyDelay = sessionId === null ? null : { sessionId, delayMs };
    },
    plantInEveryLoadReply: (shouldPlantEveryReply) => {
      plantsEveryLoadReply = shouldPlantEveryReply;
    },
    livePlantCount: () => livePlantCount,
    plantedSessionIds: () => plantedSessionIds,
  };
}

const SLOW_MAP_BOXES_REPLY_MS = 1500;
const LATE_BRANCH_TRACE_REPLY_MS = 1500;
const OLD_BRANCH_PROMPT = 'harness old branch question';
const OLD_BRANCH_NOTICE = 'harness old branch notice';
const OLD_BRANCH_AGE_MS = 24 * 60 * 60 * 1000;

async function verifyLateOldBranchHistoryStaysAboveNewerChat(page: Page, root: Locator, plantedRoute: PlantedTraceRoute, branchSessionId: string): Promise<void> {
  const oldBranchAt = Date.now() - OLD_BRANCH_AGE_MS;
  plantedRoute.delayPlantedReplyOf(branchSessionId, LATE_BRANCH_TRACE_REPLY_MS);
  plantedRoute.plantInEveryLoadReply(true);
  plantedRoute.plantOnNextLoad((sessionId, vendorSessionId) => sessionId !== branchSessionId ? [] : [
    { ts: oldBranchAt, uuid: null, parentUuid: null, vendorSessionId, kind: 'prompt', text: OLD_BRANCH_PROMPT },
    { ts: oldBranchAt + 1, uuid: null, parentUuid: null, vendorSessionId, kind: 'notice', text: OLD_BRANCH_NOTICE },
  ]);
  await reloadStudio(page, root);
  await root.locator('.bs-log .bs-row-card', { hasText: OLD_BRANCH_NOTICE }).waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
  const shownRows = await root.locator('.bs-log').evaluate((log) => [...log.querySelectorAll<HTMLElement>('.bs-row[data-session-id]')].map((row) => ({ sessionId: row.dataset.sessionId ?? '', text: row.textContent ?? '' })));
  plantedRoute.delayPlantedReplyOf(null, 0);
  plantedRoute.plantInEveryLoadReply(false);
  plantedRoute.plantOnNextLoad(null);
  const firstOtherSessionIndex = shownRows.findIndex((row) => row.sessionId !== branchSessionId);
  const oldPromptIndex = shownRows.findIndex((row) => row.text.includes(OLD_BRANCH_PROMPT));
  const oldNoticeIndex = shownRows.findIndex((row) => row.text.includes(OLD_BRANCH_NOTICE));
  assert.ok(firstOtherSessionIndex >= 0, 'the Studio log shows the Orchestrator beside the branch');
  assert.deepEqual([oldPromptIndex, oldNoticeIndex].map((index) => index >= 0 && index < firstOtherSessionIndex), [true, true], `an old branch history loading after the Orchestrator's stays above the Orchestrator's newer messages, its notice with it (rows ${JSON.stringify(shownRows.map((row) => row.sessionId === branchSessionId ? 'branch' : 'other'))})`);
}
const BUSY_TRACE_BATCH_MS = 300;

async function verifyBusyAgentLeavesMapDrawn(page: Page, root: Locator, plantedRoute: PlantedTraceRoute, branchSessionId: string, branchWorkingDirectory: string, workedPath: string, recordBaseOf: (vendorSessionId: string) => Record<string, unknown>): Promise<void> {
  const mapBoxes = await studioMapBoxesOf(page, root, { [branchSessionId]: [workedPath] });
  const boxId = mapBoxes.boxesBySessionId[branchSessionId]?.boxIdByPath[workedPath];
  assert.ok(mapBoxes.boardId && boxId, `the map has a box for ${workedPath}`);
  const boardId = mapBoxes.boardId;
  const readRecordOf = (vendorSessionId: string, readPath: string, toolUseId: string) => ({ ...recordBaseOf(vendorSessionId), toolUseId, name: 'Read', input: null, toolKind: 'read', locations: [{ path: `${branchWorkingDirectory}/${readPath}` }] });
  let busyReadCount = 0;
  let isWorkedPathPlanted = false;
  plantedRoute.plantInLiveReplies({
    sessionId: branchSessionId,
    plantedRecordsOf: (vendorSessionId) => {
      busyReadCount += 1;
      const busyRead = readRecordOf(vendorSessionId, `harness-busy/file-${busyReadCount}.js`, `harness-busy-read-${busyReadCount}`);
      return isWorkedPathPlanted ? [busyRead, readRecordOf(vendorSessionId, workedPath, `harness-busy-worked-${busyReadCount}`)] : [busyRead];
    },
  });
  plantedRoute.delayMapBoxesReplies(SLOW_MAP_BOXES_REPLY_MS);
  let isBusy = true;
  const keepAnnouncingNewReads = (async () => {
    while (isBusy) {
      plantedRoute.announceTraceChanged(branchSessionId);
      await delay(BUSY_TRACE_BATCH_MS);
    }
  })();
  try {
    await page.reload();
    await page.locator('#tab-board-session').click();
    const studioRoot = root.locator('.bs-root');
    const mapState = await pollFor('Studio to draw its map while a branch reads new files faster than the map answers', BOARD_SESSION_TIMEOUT_MS, async () => await studioRoot.getAttribute('data-map') === 'shown' ? 'shown' : null).catch(() => studioRoot.getAttribute('data-map'));
    assert.ok(plantedRoute.livePlantCount() > SLOW_MAP_BOXES_REPLY_MS / BUSY_TRACE_BATCH_MS, `the harness planted new reads faster than the map answered (${plantedRoute.livePlantCount()} batches)`);
    assert.equal(mapState, 'shown', 'Studio draws its map while a busy branch keeps reading new files faster than each map answer arrives');
    assert.equal(await root.locator('.wb-viewport').isVisible(), true, 'the map boxes show while the branch stays busy');
    isWorkedPathPlanted = true;
    const boxRect = await pollFor(`the box of ${workedPath} to show`, BOARD_SESSION_TIMEOUT_MS, () => shownScreenRectOfBox(page, root, boardId, boxId));
    await assertMarkOnBox(root, branchSessionId, boxRect, `while answers keep arriving late, the busy branch's mark reaches the box of ${workedPath}`);
  } finally {
    isBusy = false;
    await keepAnnouncingNewReads;
    plantedRoute.delayMapBoxesReplies(0);
    plantedRoute.plantInLiveReplies(null);
  }
}

async function reloadStudio(page: Page, root: Locator): Promise<void> {
  await page.reload();
  await page.locator('#tab-board-session').click();
  await root.locator(ORCHESTRATOR_MARK).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.waitForFunction(() => {
    const world = document.querySelector('.board-session-view .wb-viewport .wb-world');
    return world instanceof HTMLElement && world.style.transform.includes('scale(');
  }, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
}

const SHELL_PRESENCE_CASES: readonly { command: string; field?: string; keepsOutsidePaths?: boolean; worked: string | null; read: string[]; edited: string[] }[] = [
  { command: "sed -i 's/a/b/' src/app.js", field: 'CommandLine', worked: 'src/app.js', read: [], edited: ['src/app.js'] },
  { command: "sed -i 's/1.0/1.1/' package.json", worked: 'package.json', read: [], edited: ['package.json'] },
  { command: "echo '- note' >> CHANGELOG.md", worked: null, read: [], edited: ['CHANGELOG.md'] },
  { command: "sed -i 's|a|b|' src/app.js", worked: 'src/app.js', read: [], edited: ['src/app.js'] },
  { command: "sed -i 's/a/b/;s/c/d/' src/app.js", worked: 'src/app.js', read: [], edited: ['src/app.js'] },
  { command: "cat > src/new.ts <<'EOF'\nimport { x } from './lib/util.ts';\nrm src/legacy.ts\nEOF\ncat src/after.ts", worked: null, read: ['src/after.ts'], edited: ['src/new.ts'] },
  { command: "git commit -m \"$(cat <<'EOF'\nfix: drop dead helper\n\nrm src/legacy.ts was unused\nEOF\n)\"", worked: null, read: ['commit'], edited: [] },
  { command: 'npm test 2>/dev/null >&2 2>&1', keepsOutsidePaths: true, worked: null, read: ['test'], edited: [] },
  { command: 'cat ../other/secret.js /repo/../etc/passwd.d/x ~/notes.md', worked: null, read: [], edited: [] },
  { command: `cat ${'a/'.repeat(600)}b ${Array.from({ length: 300 }, (_, index) => `lib/mod${index}.js`).join(' ')}`, worked: null, read: Array.from({ length: 50 }, (_, index) => `lib/mod${index}.js`), edited: [] },
];

function verifyShellCommandPresenceCases(): void {
  for (const { command, field = 'command', keepsOutsidePaths = false, worked, read, edited } of SHELL_PRESENCE_CASES) {
    const shellRecord = { ts: 1, uuid: null, parentUuid: null, vendorSessionId: 'harness', kind: 'tool_call', toolUseId: 'harness-shell', name: 'Bash', input: { [field]: command }, toolKind: 'execute' } as const;
    const presence = foldPresence(NO_PRESENCE, [shellRecord], '/repo', keepsOutsidePaths);
    assert.deepEqual({ worked: presence.workedPath, read: presence.readPaths, edited: presence.editedPaths }, { worked, read, edited }, `presence of shell command ${JSON.stringify(command.slice(0, 80))}`);
  }
}

async function verifyRestingMarkLeavesForLiveWork(page: Page, root: Locator, plantedRoute: PlantedTraceRoute, branchSessionId: string, workedPath: string, recordBaseOf: (vendorSessionId: string) => Record<string, unknown>): Promise<void> {
  const mapBoxes = await studioMapBoxesOf(page, root, { [branchSessionId]: [workedPath] });
  const boxId = mapBoxes.boxesBySessionId[branchSessionId]?.boxIdByPath[workedPath];
  assert.ok(mapBoxes.boardId && boxId, `the map has a box for ${workedPath}`);
  const branchWorkingDirectory = await page.evaluate(async (sessionId) => {
    const cardModelUrl = '/session-card/card-model.ts';
    const cardModel = await import(cardModelUrl);
    const workingDirectory: unknown = cardModel.sessionWorkingDirectoryOf(sessionId);
    return typeof workingDirectory === 'string' ? workingDirectory : null;
  }, branchSessionId);
  assert.ok(branchWorkingDirectory, 'the branch names its working directory');
  await recordMarkPhases(page);
  await controlReplyOf(page, 'chat-send', { id: branchSessionId, text: 'work', attachments: [] });
  await root.locator(`.bs-mark[data-agent-id="${branchSessionId}"][data-state="RUNNING"][data-phase="resting"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  plantedRoute.plantInLiveReplies({
    sessionId: branchSessionId,
    plantedRecordsOf: (vendorSessionId) => [{ ...recordBaseOf(vendorSessionId), toolUseId: 'harness-live-read', name: 'Read', input: null, toolKind: 'read', locations: [{ path: `${branchWorkingDirectory}/${workedPath}` }] }],
  });
  plantedRoute.announceTraceChanged(branchSessionId);
  await pollFor('the harness to plant live work in the running turn', BOARD_SESSION_TIMEOUT_MS, async () => plantedRoute.livePlantCount() > 0 ? true : null);
  const boxRect = await shownScreenRectOfBox(page, root, mapBoxes.boardId, boxId);
  assert.ok(boxRect, `the box of ${workedPath} is shown`);
  await assertMarkOnBox(root, branchSessionId, boxRect, `a mark resting on its step card leaves for the box of ${workedPath} when its next turn works there`);
  assertTravelledWithinChain(await markPhasesOf(page, branchSessionId), 'working', `the resting branch mark travels to the box of ${workedPath}`);
  plantedRoute.plantInLiveReplies(null);
  await stopAgentTurn(page, branchSessionId);
  await verifyBranchMarkRestsOnItsStep(page, root, branchSessionId);
}

async function recordPulses(page: Page): Promise<void> {
  await page.evaluate(() => {
    const pulseLog: { atMs: number; event: 'pulse' | 'ping'; agentId: string }[] = [];
    Reflect.set(window, 'harnessPulseLog', pulseLog);
    new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        const isPing = mutation.type === 'attributes' && mutation.target instanceof Element && mutation.target.hasAttribute('data-pinged');
        if (isPing && mutation.target instanceof Element) pulseLog.push({ atMs: performance.now(), event: 'ping', agentId: mutation.target.getAttribute('data-agent-id') ?? '' });
        for (const added of mutation.addedNodes) {
          if (added instanceof Element && added.matches('.bs-pulse')) pulseLog.push({ atMs: performance.now(), event: 'pulse', agentId: '' });
        }
      }
    }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-pinged'] });
  });
}

async function pulseLogOf(page: Page): Promise<z.infer<typeof PulseLog>> {
  return PulseLog.parse(await page.evaluate(() => Reflect.get(window, 'harnessPulseLog') ?? []));
}

function agentMessageRecordOf(vendorSessionId: string, toSessionId: string, sentAt: number): Record<string, unknown> {
  return { ts: sentAt, uuid: null, parentUuid: null, vendorSessionId, kind: 'agent-message', toSessionId, direction: 'toParent' };
}

async function plantLiveRecords(plantedRoute: PlantedTraceRoute, sessionId: string, plantedRecordsOf: (vendorSessionId: string) => Record<string, unknown>[]): Promise<void> {
  plantedRoute.plantInLiveReplies({ sessionId, plantedRecordsOf });
  plantedRoute.announceTraceChanged(sessionId);
  await pollFor('the harness to plant live records in the running turn', BOARD_SESSION_TIMEOUT_MS, async () => plantedRoute.livePlantCount() > 0 ? true : null);
}

async function dimmedAgentIdsOf(root: Locator): Promise<string[]> {
  return root.locator('.bs-mark[data-dimmed]').evaluateAll((marks) => marks.map((mark) => mark.getAttribute('data-agent-id') ?? ''));
}

async function verifyPipsLineageAndMessagePulse(page: Page, root: Locator, plantedRoute: PlantedTraceRoute, branchSessionId: string, branchWorkingDirectory: string, filePaths: readonly [string, string], recordBaseOf: (vendorSessionId: string) => Record<string, unknown>): Promise<void> {
  const orchestratorId = await orchestratorIdOf(root);
  const [firstSubagentId, secondSubagentId] = ['harness-sub-a', 'harness-sub-b'].map((subagentId) => `${branchSessionId}/${subagentId}`) as [string, string];
  await recordMarkPhases(page);
  await recordPulses(page);
  await controlReplyOf(page, 'chat-send', { id: branchSessionId, text: 'work', attachments: [] });
  await root.locator(`.bs-mark[data-agent-id="${branchSessionId}"][data-state="RUNNING"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const sentAt = Date.now();
  await plantLiveRecords(plantedRoute, branchSessionId, (vendorSessionId) => [
    ...filePaths.map((filePath, index) => ({ ...recordBaseOf(vendorSessionId), toolUseId: `harness-sub-read-${index}`, agentId: index === 0 ? 'harness-sub-a' : 'harness-sub-b', name: 'Read', input: null, toolKind: 'read', locations: [{ path: `${branchWorkingDirectory}/${filePath}` }] })),
    agentMessageRecordOf(vendorSessionId, orchestratorId, sentAt),
  ]);
  const firstSubagentMark = root.locator(`.bs-mark[data-kind="subagent"][data-agent-id="${firstSubagentId}"]`);
  const secondSubagentMark = root.locator(`.bs-mark[data-kind="subagent"][data-agent-id="${secondSubagentId}"]`);
  await firstSubagentMark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await secondSubagentMark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  if (STUDIO_PULSE_SHOT_PATH !== null) {
    await root.locator('.bs-pulse').first().waitFor({ timeout: PULSE_SHOT_WAIT_MS }).catch(() => undefined);
    const markBounds = await root.locator('.bs-mark').evaluateAll((marks) => marks.map((mark) => mark.getBoundingClientRect()).map(({ left, top, right, bottom }) => ({ left, top, right, bottom })));
    const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
    const left = Math.max(0, Math.min(...markBounds.map((bounds) => bounds.left)) - PULSE_SHOT_MARGIN_PX);
    const top = Math.max(0, Math.min(...markBounds.map((bounds) => bounds.top)) - PULSE_SHOT_MARGIN_PX);
    const right = Math.min(viewport.width, Math.max(...markBounds.map((bounds) => bounds.right)) + PULSE_SHOT_MARGIN_PX);
    const bottom = Math.min(viewport.height, Math.max(...markBounds.map((bounds) => bounds.bottom)) + PULSE_SHOT_MARGIN_PX);
    await page.screenshot({ path: STUDIO_PULSE_SHOT_PATH, clip: { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) } });
  }
  const pulseLog = await pollFor('the Orchestrator to ping when a message from its branch arrives', BOARD_SESSION_TIMEOUT_MS, async () => {
    const loggedPulses = await pulseLogOf(page);
    return loggedPulses.some((entry) => entry.event === 'ping' && entry.agentId === orchestratorId) ? loggedPulses : null;
  });
  const pulseAt = pulseLog.find((entry) => entry.event === 'pulse')?.atMs;
  const pingAt = pulseLog.find((entry) => entry.event === 'ping' && entry.agentId === orchestratorId)?.atMs;
  assert.ok(pulseAt !== undefined && pingAt !== undefined && pingAt >= pulseAt, `a message travels as a pulse before its receiver pings (${JSON.stringify(pulseLog)})`);
  await root.locator('.bs-pulse').first().waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  const branchPips = await root.locator(`.bs-mark[data-agent-id="${branchSessionId}"] .bs-mark-pip`).evaluateAll((pips) => pips.map((pip) => pip.getAttribute('data-state')));
  assert.deepEqual(branchPips, ['RUNNING', 'RUNNING'], 'a branch with two live subagents shows two pips in their state color');
  const orchestratorPips = await root.locator(`.bs-mark[data-agent-id="${orchestratorId}"] .bs-mark-pip`).evaluateAll((pips) => pips.map((pip) => pip.getAttribute('data-state')));
  assert.ok(orchestratorPips.includes('RUNNING'), `the Orchestrator shows a pip for its working branch (${JSON.stringify(orchestratorPips)})`);
  const assertLineageDim = async (reason: string) => {
    const dimmedAgentIds = await dimmedAgentIdsOf(root);
    const lineageIds = [firstSubagentId, branchSessionId, orchestratorId];
    assert.ok(dimmedAgentIds.includes(secondSubagentId) && lineageIds.every((agentId) => !dimmedAgentIds.includes(agentId)), `${reason} (dimmed ${JSON.stringify(dimmedAgentIds)})`);
  };
  await closeInspector(root);
  await firstSubagentMark.hover();
  await assertLineageDim('hovering a subagent dims its sibling and keeps its session and the Orchestrator lit');
  await page.mouse.move(0, 0);
  assert.deepEqual(await dimmedAgentIdsOf(root), [], 'leaving a mark with none picked undims every mark');
  await firstSubagentMark.click();
  await page.mouse.move(0, 0);
  await assertLineageDim('a picked subagent keeps the marks outside its lineage dimmed');
  await closeInspector(root);
  await plantLiveRecords(plantedRoute, branchSessionId, (vendorSessionId) => [{ ...recordBaseOf(vendorSessionId), kind: 'subagent', phase: 'stop', subagentId: 'harness-sub-b', subagentType: null, task: null }]);
  await secondSubagentMark.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.ok((await markPhasesOf(page, secondSubagentId)).some((entry) => entry.phase === 'travelling'), 'a subagent that stops mid-turn travels back into its session before it leaves');
  assert.equal(await firstSubagentMark.count(), 1, 'a sibling subagent still working stays out on its box');
  const pipsAfterStop = await root.locator(`.bs-mark[data-agent-id="${branchSessionId}"] .bs-mark-pip`).evaluateAll((pips) => pips.map((pip) => pip.getAttribute('data-state')));
  assert.deepEqual(pipsAfterStop, ['RUNNING'], 'a subagent that stops mid-turn drops its pip from its session');
  plantedRoute.plantInLiveReplies(null);
  await stopAgentTurn(page, branchSessionId);
  await firstSubagentMark.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.ok((await markPhasesOf(page, firstSubagentId)).some((entry) => entry.phase === 'travelling'), 'a stopped subagent travels back into its session before it leaves');
  await verifyBranchMarkRestsOnItsStep(page, root, branchSessionId);
}

async function verifyReducedMotionMessagePings(page: Page, root: Locator, plantedRoute: PlantedTraceRoute, branchSessionId: string): Promise<void> {
  const orchestratorId = await orchestratorIdOf(root);
  await recordPulses(page);
  await controlReplyOf(page, 'chat-send', { id: branchSessionId, text: 'work', attachments: [] });
  await root.locator(`.bs-mark[data-agent-id="${branchSessionId}"][data-state="RUNNING"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const sentAt = Date.now();
  await plantLiveRecords(plantedRoute, branchSessionId, (vendorSessionId) => [agentMessageRecordOf(vendorSessionId, orchestratorId, sentAt)]);
  await pollFor('the receiver to ping under reduced motion', BOARD_SESSION_TIMEOUT_MS, async () => (await pulseLogOf(page)).some((entry) => entry.event === 'ping' && entry.agentId === orchestratorId) ? true : null);
  assert.deepEqual((await pulseLogOf(page)).filter((entry) => entry.event === 'pulse'), [], 'under reduced motion a message lands without a travelling pulse');
  plantedRoute.plantInLiveReplies(null);
}

async function verifyLocatedAndShellWorkLightsBoxes(page: Page, root: Locator): Promise<void> {
  verifyShellCommandPresenceCases();
  const branchMark = root.locator('.bs-mark[data-kind="branch"]').first();
  await branchMark.waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  const branchSessionId = await branchMark.getAttribute('data-agent-id');
  assert.ok(branchSessionId, 'the branch mark names its session');
  const [studioArea] = (await studioMapBoxesOf(page, root)).areas;
  assert.ok(studioArea, 'Studio has a repo area');
  const [readPath, editedPath] = (await git(studioArea.repoDir, ['ls-files'])).split('\n').filter((line) => line.includes('/') && line.endsWith('.js'));
  assert.ok(readPath && editedPath, 'the repo has two nested files to plant work on');
  await reloadStudio(page, root);
  const branchWorkingDirectory = await page.evaluate(async (sessionId) => {
    const cardModelUrl = '/session-card/card-model.ts';
    const cardModel = await import(cardModelUrl);
    const workingDirectory: unknown = cardModel.sessionWorkingDirectoryOf(sessionId);
    return typeof workingDirectory === 'string' ? workingDirectory : null;
  }, branchSessionId);
  assert.ok(branchWorkingDirectory, 'the branch names its working directory');
  const plantedRoute = await routePlantedTraceRecords(page);
  const isReducedMotionAtStart = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await controlReplyOf(page, 'chat-send', { id: branchSessionId, text: 'work', attachments: [] });
  await root.locator(`.bs-mark[data-agent-id="${branchSessionId}"][data-state="RUNNING"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const recordBaseOf = (vendorSessionId: string) => ({ ts: Date.now(), uuid: null, parentUuid: null, vendorSessionId, kind: 'tool_call' });
  await verifyBusyAgentLeavesMapDrawn(page, root, plantedRoute, branchSessionId, branchWorkingDirectory, readPath, recordBaseOf);
  const plantThenReadTiers = async (plantedPath: string, branchWorkOf: (vendorSessionId: string) => Record<string, unknown>) => {
    plantedRoute.plantOnNextLoad((sessionId, vendorSessionId) => {
      const resetPrompt = { ts: Date.now(), uuid: null, parentUuid: null, vendorSessionId, kind: 'prompt', text: PLANTED_RESET_PROMPT };
      return sessionId === branchSessionId ? [resetPrompt, branchWorkOf(vendorSessionId)] : [resetPrompt];
    });
    await reloadStudio(page, root);
    await pollFor('the harness to plant work in the branch trace', BOARD_SESSION_TIMEOUT_MS, async () => plantedRoute.plantedSessionIds().has(branchSessionId) ? true : null);
    const mapBoxes = await studioMapBoxesOf(page, root, { [branchSessionId]: [plantedPath] });
    const boxId = mapBoxes.boxesBySessionId[branchSessionId]?.boxIdByPath[plantedPath];
    assert.ok(mapBoxes.boardId && boxId, `the map has a box for ${plantedPath}`);
    const boardId = mapBoxes.boardId;
    const tiersNow = async (): Promise<string[]> => {
      const rect = await shownScreenRectOfBox(page, root, boardId, boxId);
      return rect === null ? [] : tintTiersAt(root, rect);
    };
    const tiers = await pollFor(`the planted work on ${plantedPath} to tint its box`, BOARD_SESSION_TIMEOUT_MS, async () => {
      const tintTiers = await tiersNow();
      return tintTiers.length > 0 ? tintTiers : null;
    }).catch(tiersNow);
    const boxRect = await shownScreenRectOfBox(page, root, boardId, boxId);
    assert.ok(boxRect, `the box of ${plantedPath} is shown`);
    await assertMarkOnBox(root, branchSessionId, boxRect, `the working branch's mark moves onto the box of ${plantedPath}`);
    return { tiers, tiersNow };
  };
  const { tiers: readTiers } = await plantThenReadTiers(readPath, (vendorSessionId) => ({ ...recordBaseOf(vendorSessionId), toolUseId: 'harness-located-read', name: 'Read', input: null, toolKind: 'read', locations: [{ path: `${branchWorkingDirectory}/${readPath}` }] }));
  assert.deepEqual(readTiers, ['read'], `a Codex located read with no input tints the box of ${readPath} at the read tier`);
  const { tiers: editedTiers, tiersNow: editedTiersNow } = await plantThenReadTiers(editedPath, (vendorSessionId) => ({ ...recordBaseOf(vendorSessionId), toolUseId: 'harness-shell-edit', name: 'Bash', input: { command: `sed -i 's/charge/payment/' ${editedPath}` }, toolKind: 'execute' }));
  assert.deepEqual(editedTiers, ['edited'], `a shell sed -i tints the box of ${editedPath} at the edited tier`);
  if (STUDIO_MAP_SHOT_PATH !== null) {
    await openInspectorOf(root, branchSessionId);
    await root.screenshot({ path: STUDIO_MAP_SHOT_PATH });
    await closeInspector(root);
  }
  plantedRoute.plantOnNextLoad(null);
  await recordMarkPhases(page);
  await stopAgentTurn(page, branchSessionId);
  await verifyBranchMarkRestsOnItsStep(page, root, branchSessionId);
  assertTravelledWithinChain(await markPhasesOf(page, branchSessionId), 'resting', `the branch mark travels home from the box of ${editedPath} when its turn ends`);
  assert.deepEqual(await editedTiersNow(), [], `the box of ${editedPath} untints once the branch turn ends`);
  await verifyRestingMarkLeavesForLiveWork(page, root, plantedRoute, branchSessionId, readPath, recordBaseOf);
  await verifyPipsLineageAndMessagePulse(page, root, plantedRoute, branchSessionId, branchWorkingDirectory, [readPath, editedPath], recordBaseOf);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await recordMarkPhases(page);
  await verifyReducedMotionMessagePings(page, root, plantedRoute, branchSessionId);
  await stopAgentTurn(page, branchSessionId);
  await verifyBranchMarkRestsOnItsStep(page, root, branchSessionId);
  assert.deepEqual((await markPhasesOf(page, branchSessionId)).filter((entry) => entry.phase === 'travelling'), [], 'under reduced motion a mark never shows travelling');
  await page.emulateMedia({ reducedMotion: isReducedMotionAtStart ? 'reduce' : 'no-preference' });
  await verifyLateOldBranchHistoryStaysAboveNewerChat(page, root, plantedRoute, branchSessionId);
}

async function verifyStepCardOpensBranchInspector(page: Page, root: Locator, branchId: string): Promise<void> {
  await closeInspector(root);
  const stepBoxId = await homeBoxIdOf(page, branchId);
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map has a board');
  await clickBoardBoxWhere(page, root, boardId, (element) => element.id === stepBoxId);
  const hasOpened = await root.locator(`.bs-inspector[data-agent-id="${branchId}"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(hasOpened, true, 'clicking a branch step card opens that branch in the inspector');
}

async function verifyWorkingBranchShowsActivity(page: Page, root: Locator, branchId: string): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const branchInspector = await openInspectorOf(root, branchId);
  await pillInput.fill('work');
  await pillInput.press('Enter');
  const workingInspector = root.locator(`.bs-inspector[data-phase="working"][data-agent-id="${branchId}"]`);
  const hasShownWork = await workingInspector.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(hasShownWork, true, 'a working branch shows working in its inspector');
  assert.equal(await workingInspector.locator('.chat-activity').isVisible(), true, 'a working branch inspector shows its working line');
  await branchInspector.locator('[data-action="board-session-agent-menu"]').click();
  await root.locator('.bs-inspector-menu').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await stopAgentTurn(page, branchId);
  await workingInspector.waitFor({ state: 'detached', timeout: DIRECTOR_TIMEOUT_MS });
  await page.keyboard.press('Escape');
  await assertInspectorMenuGone(page, 'a branch that stops working with its menu open');
  assert.equal(await branchInspector.isVisible(), true, 'the inspector stays open after its menu closes');
}

async function assertInspectorMenuGone(page: Page, reason: string): Promise<void> {
  const isGone = await page.waitForFunction(() => {
    const hasShownMenu = [...document.querySelectorAll('.bs-inspector-menu')].some((menu) => menu.checkVisibility());
    return !hasShownMenu && getComputedStyle(document.body).pointerEvents !== 'none';
  }, undefined, { timeout: MENU_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(isGone, true, `${reason} leaves no menu and a page that takes presses`);
}

async function verifyOpenInspectorMenuLocksStudio(page: Page, inspector: Locator): Promise<void> {
  const readPage = () => page.evaluate(() => ({
    body: document.body.getAttribute('style') ?? '',
    html: document.documentElement.getAttribute('style') ?? '',
    focus: document.activeElement?.closest('[data-agent-id]')?.getAttribute('data-agent-id') ?? null,
    focusedAction: document.activeElement?.getAttribute('data-action') ?? null,
  }));
  const assertFocusOnMenuButton = async (reason: string) => {
    const isOnButton = await page.waitForFunction((agentId) => {
      const focused = document.activeElement;
      return focused?.getAttribute('data-action') === 'board-session-agent-menu' && focused.closest('.bs-inspector')?.getAttribute('data-agent-id') === agentId;
    }, await inspector.getAttribute('data-agent-id'), { timeout: MENU_TIMEOUT_MS }).then(() => true, () => false);
    assert.equal(isOnButton, true, `${reason} leaves the focus on the inspector's menu button`);
  };
  await assertFocusOnMenuButton('Escape in the agent menu before the lock step');
  const pageBefore = await readPage();
  await inspector.locator('[data-action="board-session-agent-menu"]').click();
  await page.locator('.bs-inspector-menu').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const lock = await page.locator('.board-session-view').evaluate((view) => {
    const OPEN_CONTROLS = '.bs-inspector-menu, [data-action="board-session-agent-menu"]';
    const describe = (element: Element) => `${element.tagName.toLowerCase()}.${[...element.classList].join('.')}`;
    const takesPress = (element: Element) => !element.closest(OPEN_CONTROLS) && getComputedStyle(element).pointerEvents !== 'none';
    const pressRulesIn = (rules: CSSRuleList, outerSelector: string): string[] => [...rules].flatMap((rule) => {
      const { selectorText = '', style, cssRules } = rule as CSSStyleRule;
      const selector = `${outerSelector} ${selectorText}`.trim();
      const innerRules = rule instanceof CSSImportRule ? rule.styleSheet?.cssRules : cssRules;
      const nested = innerRules ? pressRulesIn(innerRules, selector) : [];
      return ['', 'none'].includes(style?.pointerEvents ?? '') ? nested : [selector, ...nested];
    });
    const lockSelectorIn = (rules: CSSRuleList): string[] => [...rules].flatMap((rule) => {
      const { selectorText = '', cssRules } = rule as CSSStyleRule;
      const inner = cssRules ? lockSelectorIn(cssRules) : [];
      return selectorText.startsWith('.board-session-view:has(.bs-inspector-menu[data-expanded]) :is(') ? [selectorText, ...inner] : inner;
    });
    const drawn = [...document.body.querySelectorAll('*')].filter((element) => (view.contains(element) || element.checkVisibility()) && takesPress(element)).map(describe);
    const sheets = [...document.styleSheets];
    const lockSelectors = sheets.flatMap((sheet) => lockSelectorIn(sheet.cssRules));
    const lockedSurfaces = lockSelectors.flatMap((selector) => selector.slice(selector.indexOf(':is(') + ':is('.length, -1).split(', '));
    const pressSelectors = sheets.flatMap((sheet) => pressRulesIn(sheet.cssRules, '')).filter((selector) => /\.(bs|wb)-|board-session/.test(selector)).flatMap((selector) => selector.split(', '));
    const isLocked = (selector: string) => lockedSurfaces.some((surface) => ` ${selector.replace(/\.is-[\w-]+$/, '')}`.endsWith(` ${surface}`));
    const unlisted = pressSelectors.filter((selector) => !selector.endsWith('[data-action="board-session-agent-menu"]') && !isLocked(selector));
    return { bodyPointerEvents: document.body.style.pointerEvents, menuTakesPress: getComputedStyle(view.querySelector('.bs-inspector-menu[data-expanded]') ?? view).pointerEvents, lockRuleCount: lockSelectors.length, drawn, unlisted };
  });
  assert.equal(lock.bodyPointerEvents, 'none', 'an open agent menu locks the page');
  assert.equal(lock.menuTakesPress, 'auto', 'the open agent menu takes presses');
  assert.equal(lock.lockRuleCount, 1, 'the rule that locks Studio under an open agent menu is found');
  assert.equal(lock.unlisted.length, 0, `the lock rule names every Studio surface a stylesheet gives its presses, and misses ${lock.unlisted.length}: ${lock.unlisted.join('; ')}`);
  assert.deepEqual(lock.drawn, [], 'no Studio surface takes a press under an open agent menu');
  await page.keyboard.press('Escape');
  await page.locator('.bs-inspector-menu').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await assertInspectorMenuGone(page, 'the lock step');
  await assertFocusOnMenuButton('the lock step');
  assert.deepEqual(await readPage(), pageBefore, 'the lock step leaves the page as it found it');
}

async function verifyLeavingStudioClosesInspectorMenu(page: Page, inspector: Locator): Promise<void> {
  await inspector.locator('[data-action="board-session-agent-menu"]').click();
  await page.locator('.bs-inspector-menu').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.keyboard.press('Alt+PageUp');
  await page.locator('.focus-view').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await assertInspectorMenuGone(page, 'leaving Studio with the agent menu open');
  await page.locator('#tab-board-session').click();
  await inspector.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await assertInspectorMenuGone(page, 'coming back to Studio');
}

async function verifyInspectorMenuItemsOpenTheirDialogs(page: Page, inspector: Locator): Promise<void> {
  const menuButton = inspector.locator('[data-action="board-session-agent-menu"]');
  const choices = [
    { item: 'account', title: /^Switch account$/, how: 'Enter' },
    { item: 'account', title: /^Switch account$/, how: 'click' },
    { item: 'restart', title: /^Restart/, how: 'Enter' },
    { item: 'restart', title: /^Restart/, how: 'click' },
  ] as const;
  for (const { item, title, how } of choices) {
    const menuItem = page.locator(`.bs-inspector-menu [data-action="board-session-agent-${item}"]`);
    if (how === 'Enter') {
      await menuButton.focus();
      await page.keyboard.press('Enter');
      assert.equal(await doesFocusSettleOn(page, 'board-session-agent-restart', MENU_TIMEOUT_MS), true, `the agent menu opened by Enter for ${item} gives its first item the focus`);
      await menuItem.focus();
      await page.keyboard.press('Enter');
    }
    if (how === 'click') {
      await menuButton.click();
      await menuItem.click();
    }
    const dialog = page.getByRole('dialog', { name: title });
    await dialog.waitFor({ timeout: MENU_DIALOG_MS });
    const dialogHeld = await dialog.evaluate((shownDialog, holdMs) => new Promise<{ isOpen: boolean; isFocusInside: boolean }>((resolve) => {
      const startedAt = performance.now();
      const look = () => {
        if (shownDialog.checkVisibility() && performance.now() - startedAt < holdMs) {
          requestAnimationFrame(look);
          return;
        }
        resolve({ isOpen: shownDialog.checkVisibility(), isFocusInside: shownDialog.contains(document.activeElement) });
      };
      look();
    }), MENU_DIALOG_MS);
    assert.deepEqual(dialogHeld, { isOpen: true, isFocusInside: true }, `choosing ${item} by ${how} leaves its dialog open with the focus inside`);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
    assert.equal(await menuButton.evaluate((element) => element === document.activeElement), true, `after Escape in the dialog ${item} opened by ${how}, the focus is on the inspector's menu button`);
    assert.equal(await inspector.isVisible(), true, `Escape in the dialog ${item} opened by ${how} leaves the inspector open`);
  }
}

async function verifyOnePressSwitchesInspector(page: Page, root: Locator, branchId: string): Promise<void> {
  const orchestratorId = await orchestratorIdOf(root);
  await root.locator(`.bs-inspector[data-agent-id="${branchId}"] .bs-inspector-ref[data-agent-id="${orchestratorId}"]`).click();
  await root.locator(`.bs-inspector[data-agent-id="${orchestratorId}"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const inspectorBefore = await boxOf(page, '.board-session-view .bs-inspector');
  await root.locator(`.bs-mark[data-agent-id="${branchId}"]`).click();
  const hasSwitched = await root.locator(`.bs-inspector[data-agent-id="${branchId}"]`).waitFor({ timeout: MENU_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(hasSwitched, true, 'one press on another mark switches the open inspector to that agent');
  assert.equal(await root.locator('.bs-inspector').count(), 1, 'Studio shows one inspector at a time');
  assert.equal((await boxOf(page, '.board-session-view .bs-inspector')).x, inspectorBefore.x, 'the inspector keeps its place when it switches agents');
}

async function verifyBranchTurnWithoutChatLineShowsNoReply(root: Locator, branchId: string): Promise<void> {
  const branchReplyRow = root.locator(`.bs-row-agent.bs-row-branch[data-session-id="${branchId}"]:not([hidden])`, { hasText: 'The charge goes through' });
  const hasShownReply = await branchReplyRow.first().waitFor({ timeout: REPLY_ROW_HOLD_MS }).then(() => true, () => false);
  assert.equal(hasShownReply, false, 'the log shows no reply row for a branch turn the director gave no chat line');
}

async function stopAgentTurn(page: Page, sessionId: string): Promise<void> {
  await controlReplyOf(page, 'chat-stop', { id: sessionId });
}

async function waitForLogAtNewest(page: Page, reason: string): Promise<void> {
  const isAtNewest = () => {
    const log = document.querySelector<HTMLElement>('.board-session-view .bs-log');
    return log !== null && log.clientHeight > 0 && log.scrollHeight > log.clientHeight && log.scrollHeight - log.clientHeight - log.scrollTop <= 1;
  };
  const reachedNewest = await page.waitForFunction(isAtNewest, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(reachedNewest, true, reason);
}

type HeldControlFrames = { startHolding: () => void; heldFrameCount: () => number; releaseHeldFrames: () => void };

async function routeHeldControlFrames(page: Page, isHeldFrame: (frameText: string) => boolean): Promise<HeldControlFrames> {
  const heldFrames: (() => void)[] = [];
  let isHolding = false;
  await page.routeWebSocket((url) => url.pathname === '/control', (pageSide) => {
    const serverSide = pageSide.connectToServer();
    pageSide.onMessage((message) => serverSide.send(message));
    serverSide.onMessage((message) => {
      const frameText = typeof message === 'string' ? message : message.toString('utf8');
      if (isHolding && isHeldFrame(frameText)) {
        heldFrames.push(() => pageSide.send(message));
        return;
      }
      pageSide.send(message);
    });
    pageSide.onClose(() => serverSide.close());
    serverSide.onClose(() => pageSide.close());
  });
  return {
    startHolding: () => {
      isHolding = true;
    },
    heldFrameCount: () => heldFrames.length,
    releaseHeldFrames: () => {
      isHolding = false;
      for (const sendHeldFrame of heldFrames.splice(0)) sendHeldFrame();
    },
  };
}

async function holdStudioMapBoxesReplies(page: Page): Promise<() => Promise<void>> {
  const isStudioBoxesReply = (frameText: string) => frameText.includes('"codemap-boxes-of-response"') && !frameText.includes('harness-boxes-');
  const heldReplies = await routeHeldControlFrames(page, isStudioBoxesReply);
  heldReplies.startHolding();
  return async () => {
    await pollFor('Studio to be sent its map boxes while the harness holds the replies', BOARD_SESSION_TIMEOUT_MS, async () => heldReplies.heldFrameCount() > 0 ? true : null).catch(() => undefined);
    const heldReplyCount = heldReplies.heldFrameCount();
    heldReplies.releaseHeldFrames();
    assert.ok(heldReplyCount > 0, 'Studio asked for its map boxes while the harness held the replies');
  };
}

async function verifyFirstViewFramesSessionBoxes(page: Page, root: Locator): Promise<void> {
  await root.locator('.bs-mark[data-kind="branch"]').first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
  const { areas, boxRectById } = await studioMapBoxesOf(page, root);
  const areaAnchorBoxIds = new Set(areas.map((area) => area.anchorBoxId));
  const sessionBoxIds = Object.keys(boxRectById).filter((boxId) => !areaAnchorBoxIds.has(boxId));
  const floorScale = readableFloorScale(await root.evaluate((element) => Number.parseFloat(getComputedStyle(element).getPropertyValue('--type-title'))));
  const viewport = await boxOf(page, '.board-session-view .wb-viewport');
  const sessionRects = sessionBoxIds.flatMap((boxId) => boxRectById[boxId] ?? []);
  const sessionLeft = Math.min(...sessionRects.map((rect) => rect.x));
  const sessionRight = Math.max(...sessionRects.map((rect) => rect.x + rect.width));
  const isFirstViewRight = (camera: { x: number; y: number; scale: number }) => {
    if (camera.scale < floorScale - 0.001 || camera.scale > 1.001) return false;
    if (sessionRects.length === 0) return Math.abs(camera.scale - floorScale) < 0.001;
    const sessionCenterPx = viewport.x + ((sessionLeft + sessionRight) / 2 - camera.x) * camera.scale;
    return Math.abs(sessionCenterPx - (viewport.x + viewport.width / 2)) <= FIRST_VIEW_CENTER_TOLERANCE_PX;
  };
  let camera = await studioCameraOf(page);
  await pollFor('the Studio first view to frame the session boxes', BOARD_SESSION_TIMEOUT_MS, async () => {
    camera = await studioCameraOf(page);
    return isFirstViewRight(camera) ? true : null;
  }).catch(() => undefined);
  assert.ok(isFirstViewRight(camera), `after a reload, with the map boxes arriving while Focus shows, Studio frames the session boxes ${JSON.stringify(sessionRects)} between the readable floor ${floorScale} and natural size (camera ${JSON.stringify(camera)})`);
}

async function verifyStudioChatOpensAtNewest(page: Page): Promise<void> {
  const root = page.locator('.board-session-view');
  const releaseMapBoxesReplies = await holdStudioMapBoxesReplies(page);
  await page.reload();
  await page.locator('#tab-board-session').click();
  await root.locator(WORKING_ORCHESTRATOR_MARK).first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-log').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-row-you', { hasText: 'delegate' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await waitForLogAtNewest(page, 'the Studio chat opens on its newest message');
  await page.locator('#tab-focus').click();
  await page.locator('.focus-view').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await releaseMapBoxesReplies();
  await page.locator('#tab-board-session').click();
  await root.locator('.bs-log').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await waitForLogAtNewest(page, 'the Studio chat reopens on its newest message after another tab');
  await verifyFirstViewFramesSessionBoxes(page, root);
}

async function verifyStudioRailShowsNoSubagents(page: Page, studioMainId: string): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await stopAgentTurn(page, studioMainId);
  await root.locator(WORKING_ORCHESTRATOR_MARK).waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await pillInput.fill('');
  await pillInput.press('Escape');
  await root.locator('.bs-pill-address').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await pillInput.fill('delegate');
  await pillInput.press('Enter');
  await root.locator('.bs-log .chat-activity', { hasText: 'Using Task' }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-inspector[data-kind="orchestrator"] .chat-activity').isVisible(), false, 'the Orchestrator inspector shows no working line; the chat does');
  await root.locator('.bs-row-you', { hasText: 'delegate' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await waitForLogAtNewest(page, 'the Studio chat stays on its newest message as rows arrive');
  const namesSubagent = await page.waitForFunction(() => /subagent/i.test(document.querySelector<HTMLElement>('.board-session-view .bs-dock')?.innerText ?? ''), undefined, { timeout: RAIL_REPAINT_WAIT_MS }).then(() => true, () => false);
  assert.equal(namesSubagent, false, 'the Studio chat names no subagent the main agent runs');
}

async function verifyQueuedMessagesDeliveredOnceInOrder(page: Page, studioMainId: string): Promise<void> {
  const root = page.locator('.board-session-view');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const sentRowsOf = (text: string) => root.locator('.bs-row-you:not(.bs-row-queued)', { hasText: text });
  const queuedRowOf = (text: string) => root.locator('.bs-row-queued', { hasText: text });
  const editSentBefore = await sentRowsOf('edit-shop').count();
  const longSentBefore = await sentRowsOf('long-shop').count();
  await root.locator('.bs-log-queue').evaluate((queue, watchedTexts) => {
    if (!(queue instanceof HTMLElement)) return;
    const shownTexts = new Set<string>();
    const noteQueuedRows = () => {
      const queuedTexts = [...queue.querySelectorAll('.bs-row-queued')].map((row) => row.textContent ?? '');
      for (const text of watchedTexts) {
        const isShown = queuedTexts.some((queuedText) => queuedText.includes(text));
        if (isShown) shownTexts.add(text);
        if (!isShown && shownTexts.has(text)) queue.dataset.leftQueueEarly = text;
      }
    };
    new MutationObserver(noteQueuedRows).observe(queue, { childList: true, subtree: true });
  }, ['edit-shop', 'long-shop']);
  for (const queuedText of ['edit-shop', 'long-shop']) {
    await pillInput.fill(queuedText);
    await pillInput.press('Enter');
    await queuedRowOf(queuedText).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  }
  await page.waitForFunction(() => {
    const queuedRows = [...document.querySelectorAll<HTMLElement>('.board-session-view .bs-row-queued')];
    const isHeld = (text: string) => queuedRows.some((row) => row.dataset.state === 'held' && (row.textContent ?? '').includes(text));
    return isHeld('edit-shop') && isHeld('long-shop') && queuedRows.every((row) => row.dataset.state !== 'pending');
  }, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-log-queue').getAttribute('data-left-queue-early'), null, 'a message sent mid-turn stays queued until the turn ends');
  assert.equal(await queuedRowOf('edit-shop').count(), 1, 'a message sent mid-turn shows once as queued');
  assert.equal(await sentRowsOf('edit-shop').count(), editSentBefore, 'a queued message shows no sent copy');
  await stopAgentTurn(page, studioMainId);
  await queuedRowOf('long-shop').waitFor({ state: 'detached', timeout: DIRECTOR_TIMEOUT_MS });
  await page.waitForFunction(({ editCount, longCount }) => {
    const sentTexts = [...document.querySelectorAll('.board-session-view .bs-row-you[data-part-id]:not(.bs-row-queued)')].map((row) => row.textContent ?? '');
    return sentTexts.filter((text) => text.includes('edit-shop')).length === editCount && sentTexts.filter((text) => text.includes('long-shop')).length === longCount;
  }, { editCount: editSentBefore + 1, longCount: longSentBefore + 1 }, { timeout: DIRECTOR_TIMEOUT_MS });
  await delay(1000);
  assert.equal(await sentRowsOf('edit-shop').count(), editSentBefore + 1, 'the queued message is delivered once');
  assert.equal(await sentRowsOf('long-shop').count(), longSentBefore + 1, 'the second queued message is delivered once');
  const sentOrder = await root.locator('.bs-row-you:not(.bs-row-queued)').evaluateAll((rows) => rows.map((row) => row.textContent ?? ''));
  assert.ok(sentOrder.findLastIndex((text) => text.includes('edit-shop')) < sentOrder.findLastIndex((text) => text.includes('long-shop')), 'queued messages are delivered in the order sent');
  await pillInput.fill('narrate');
  await pillInput.press('Enter');
  await root.locator(WORKING_ORCHESTRATOR_MARK).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
}

const SentControlFrame = z.object({ type: z.string(), endingAt: z.unknown().optional(), knownVersion: z.number().nullable().optional() }).passthrough();

async function verifyStudioReopenKeepsState(page: Page, orchestratorFace: Locator): Promise<void> {
  await page.evaluate(() => {
    const recorded: string[] = [];
    Reflect.set(window, '__sentControlFrames', recorded);
    const nativeSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function recordAndSend(frame) {
      if (typeof frame === 'string') recorded.push(frame);
      nativeSend.call(this, frame);
    };
  });
  await page.locator('#tab-settings').click();
  await page.locator('#tab-board-session').click();
  await orchestratorFace.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await delay(ADDRESS_SETTLE_MS);
  const sentFrames = z.array(z.string()).parse(await page.evaluate(() => Reflect.get(window, '__sentControlFrames'))).map((frame) => SentControlFrame.parse(JSON.parse(frame)));
  const seedTraceReads = sentFrames.filter((frame) => frame.type === 'session-trace' && frame.endingAt === 'tail');
  assert.equal(seedTraceReads.length, 0, `reopening Studio reads only new trace records, never a session's tail again (${seedTraceReads.length} tail reads)`);
  const freshTileViews = sentFrames.filter((frame) => frame.type === 'whiteboard-view' && frame.knownVersion === null);
  assert.equal(freshTileViews.length, 0, `reopening Studio asks for the map with the tile version it holds, so only missing tiles come back (${freshTileViews.length} fresh views)`);
}

async function verifyStudioModelSwitch(page: Page, root: Locator): Promise<void> {
  const railModelButton = root.locator('.bs-pill .chat-rail').getByRole('button', { name: /^Change model/ });
  await railModelButton.waitFor({ timeout: RAIL_REPAINT_WAIT_MS });
  await railModelButton.click();
  const modelPanel = root.locator('.bs-pill .chat-model-pick');
  await modelPanel.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const panelBox = await modelPanel.boundingBox();
  const pillBox = await boxOf(page, '.board-session-view .bs-pill');
  assert.ok(panelBox && panelBox.y + panelBox.height <= pillBox.y && panelBox.y >= 0, 'the model panel opens on screen above the Studio message bar');
  await page.keyboard.press('Escape');
  await modelPanel.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await railModelButton.click();
  const nextModelRow = modelPanel.locator('.add-session-row[aria-selected="false"][data-key^="native:"]').first();
  const nextModelKey = await nextModelRow.getAttribute('data-key');
  await nextModelRow.click();
  const defaultEffortRow = modelPanel.locator('.add-session-row[data-key="default"]');
  if ((await defaultEffortRow.count()) > 0) await defaultEffortRow.click();
  await modelPanel.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.waitForFunction((expectedKey) => {
    const railButton = document.querySelector<HTMLButtonElement>('.board-session-view .bs-pill .chat-rail-model');
    if (railButton === null || railButton.hidden) return false;
    if (document.querySelector('.board-session-view .bs-pill .chat-model-pick') !== null) railButton.click();
    railButton.click();
    const pickedRow = document.querySelector('.board-session-view .bs-pill .chat-model-pick .add-session-row[aria-selected="true"]');
    return pickedRow?.getAttribute('data-key') === expectedKey;
  }, nextModelKey, { timeout: RAIL_REPAINT_WAIT_MS, polling: 500 });
  await page.keyboard.press('Escape');
  await modelPanel.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function stopOrchestratorInPage(page: Page, orchestratorId: string): Promise<void> {
  await page.evaluate(async ({ sessionId, reason }) => {
    const sessionsUrl = '/state/collections/sessions.ts';
    const collectionUrl = '/state/define-collection.ts';
    const { default: sessionsCollection } = await import(sessionsUrl);
    const { addCollectionOptimisticOverlay } = await import(collectionUrl);
    const releaseStoppedOrchestrator = addCollectionOptimisticOverlay(sessionsCollection, (draft: { byId: Record<string, { state: string; failureReason?: string | null } | undefined> }) => {
      const sessionRecord = draft.byId[sessionId];
      if (!sessionRecord) return;
      sessionRecord.state = 'DORMANT';
      sessionRecord.failureReason = reason;
    });
    Reflect.set(window, '__releaseStoppedOrchestrator', releaseStoppedOrchestrator);
  }, { sessionId: orchestratorId, reason: STOPPED_ORCHESTRATOR_REASON });
}

async function releaseStoppedOrchestratorInPage(page: Page): Promise<void> {
  await page.evaluate(() => {
    const releaseStoppedOrchestrator: unknown = Reflect.get(window, '__releaseStoppedOrchestrator');
    if (typeof releaseStoppedOrchestrator === 'function') releaseStoppedOrchestrator();
  });
}

async function verifyPickAgentDialog(page: Page, root: Locator, controlFaults: StudioControlFaults): Promise<void> {
  const orchestratorId = await orchestratorIdOf(root);
  await stopOrchestratorInPage(page, orchestratorId);
  const orchestratorInspector = await openInspectorOf(root, orchestratorId);
  const pickAgentButton = orchestratorInspector.locator('[data-action="board-session-pick-agent"]:not([hidden])');
  await pickAgentButton.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const dialog = page.getByRole('dialog', { name: 'Pick Orchestrator agent', exact: true });
  const dialogStatus = dialog.locator('[role="status"]');
  const startButton = dialog.getByRole('button', { name: 'Start', exact: true });
  const agentRadios = dialog.locator('input[type="radio"]');
  const closeDialog = async () => {
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  };

  controlFaults.setReplyDelayMs(HELD_REPLY_MS);
  controlFaults.failRequestType('list-agents', REFUSED_AGENT_LIST_TEXT);
  try {
    await pickAgentButton.click();
    await dialogStatus.filter({ hasText: 'Loading ACP agents.' }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    assert.equal(await startButton.isDisabled(), true, 'Start waits while the agent list loads');
    await dialogStatus.filter({ hasText: 'The agent list did not load.' }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    assert.equal(await agentRadios.count(), 0, 'an agent list the server refused offers no agent');
    assert.equal(await startButton.isDisabled(), true, 'Start stays off when the agent list did not load');
  } finally {
    controlFaults.setReplyDelayMs(0);
    controlFaults.clearFailedRequestTypes();
  }
  await closeDialog();

  controlFaults.stubRequestReply('list-agents', () => ({ reply: { type: 'agents-listed', agents: REFUSED_AGENT_LIST_TEXT } }));
  try {
    await pickAgentButton.click();
    await dialogStatus.filter({ hasText: /^Could not load the agent list \(.+\)\.$/ }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    assert.equal(await startButton.isDisabled(), true, 'Start stays off when the agent list could not be read');
  } finally {
    controlFaults.clearStubbedReplies();
  }
  await closeDialog();
  await dismissOrdinaryNotice(page);

  await pickAgentButton.click();
  const chosenRadio = dialog.locator('input[type="radio"]:checked');
  await chosenRadio.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await dialogStatus.count(), 0, 'a loaded agent list shows no status line');
  assert.equal(await chosenRadio.evaluate((input) => input === document.activeElement), true, 'the chosen agent takes the focus once the list loads');
  assert.equal(await startButton.isEnabled(), true, 'Start turns on once an agent is chosen');
  const agentCount = await agentRadios.count();
  assert.ok(agentCount >= 2, `the agent list offers more than one ACP agent (${agentCount})`);
  const otherAgentId = await dialog.locator('input[type="radio"]:not(:checked)').first().getAttribute('value');
  assert.ok(otherAgentId, 'another agent names its id');
  const otherRadio = dialog.locator(`input[type="radio"][value="${otherAgentId}"]`);
  await dialog.locator('label').filter({ has: page.locator(`input[type="radio"][value="${otherAgentId}"]`) }).click();
  await dialog.locator(`input[type="radio"][value="${otherAgentId}"]:checked`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });

  controlFaults.setReplyDelayMs(HELD_REPLY_MS);
  controlFaults.failRequestType('switch-session-agent', REFUSED_AGENT_SWITCH_TEXT);
  try {
    await startButton.click();
    await dialogStatus.filter({ hasText: 'Starting the Orchestrator.' }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    assert.equal(await startButton.isDisabled(), true, 'Start stays off while the Orchestrator starts');
    assert.equal(await dialog.locator('input[type="radio"]:disabled').count(), agentCount, 'no agent can be picked while the Orchestrator starts');
    await dialogStatus.filter({ hasText: REFUSED_AGENT_SWITCH_TEXT }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    assert.equal(await startButton.isEnabled(), true, 'Start turns back on once the start failed');
    assert.equal(await otherRadio.isChecked(), true, 'the picked agent stays chosen after the start failed');
  } finally {
    controlFaults.setReplyDelayMs(0);
    controlFaults.clearFailedRequestTypes();
  }
  await closeDialog();
  await dismissOrdinaryNotice(page);
  await releaseStoppedOrchestratorInPage(page);
  await pickAgentButton.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function visibleNoticeTextsOf(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.notice:not([hidden])')].map((notice) => notice.innerText));
}

async function recordStudioNoticeTexts(root: Locator): Promise<void> {
  await root.locator('.bs-notice').evaluate((notice) => {
    const shownTexts: string[] = [];
    const noteShownText = () => {
      if (notice instanceof HTMLElement && !notice.hidden) shownTexts.push(notice.textContent ?? '');
    };
    const observer = new MutationObserver(noteShownText);
    observer.observe(notice, { attributes: true, childList: true, characterData: true, subtree: true });
    Reflect.set(window, '__stopRecordingStudioNotice', () => {
      observer.disconnect();
      return shownTexts;
    });
  });
}

async function shownStudioNoticeTextsOf(page: Page): Promise<string[]> {
  return z.array(z.string()).parse(await page.evaluate(() => {
    const stopRecording: unknown = Reflect.get(window, '__stopRecordingStudioNotice');
    return typeof stopRecording === 'function' ? stopRecording() : [];
  }));
}

async function assertOnlyTheHeaderNames(page: Page, refusalText: string): Promise<void> {
  const noticesNamingTheRefusal = (await visibleNoticeTextsOf(page)).filter((text) => text.includes(refusalText));
  assert.equal(noticesNamingTheRefusal.length, 1, `a refused answer raises exactly one notice (${JSON.stringify(noticesNamingTheRefusal)})`);
  const studioNoticeTexts = await shownStudioNoticeTextsOf(page);
  assert.equal(studioNoticeTexts.some((text) => text.includes(refusalText)), false, `Studio does not repeat the refusal inline (${JSON.stringify(studioNoticeTexts)})`);
  await dismissOrdinaryNotice(page);
}

async function pressAndBeRefused(page: Page, root: Locator, requestType: string, refusalText: string, controlFaults: StudioControlFaults, press: () => Promise<void>): Promise<void> {
  await recordStudioNoticeTexts(root);
  controlFaults.failRequestType(requestType, refusalText);
  try {
    await press();
    await page.locator('#header-error-notice', { hasText: refusalText }).waitFor({ state: 'visible', timeout: BOARD_SESSION_TIMEOUT_MS });
  } finally {
    controlFaults.clearFailedRequestTypes();
  }
}

async function verifyClosedSocketPressIsNeverSent(page: Page, requestType: string, heldCard: Locator, pressedControl: Locator, controlFaults: StudioControlFaults): Promise<void> {
  controlFaults.startCountingClientFrames();
  const pressWhileClosed = async () => {
    await page.locator('#connection-status:not([data-state="connected"])').waitFor({ state: 'attached', timeout: SOCKET_DOWN_MS });
    await pressedControl.dispatchEvent('click');
  };
  await Promise.all([controlFaults.dropControlSocketFor(SOCKET_DOWN_MS), pressWhileClosed()]);
  await delay(ADDRESS_SETTLE_MS);
  const sentAnswers = controlFaults.stopCountingClientFrames().filter((frameType) => frameType === requestType);
  assert.equal(sentAnswers.length, 0, `${requestType}: an answer pressed on a closed socket is never sent`);
  await page.locator('#header-error-notice', { hasText: CLOSED_SOCKET_TEXT }).waitFor({ state: 'visible', timeout: BOARD_SESSION_TIMEOUT_MS });
  await heldCard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await heldCard.count(), 1, `${requestType}: an answer pressed on a closed socket shows its card again, unanswered, once`);
  await dismissOrdinaryNotice(page);
}

async function verifyRefusedMessageKeepsItsText(page: Page, root: Locator, heldPermission: Locator, controlFaults: StudioControlFaults): Promise<void> {
  const messageInput = heldPermission.getByLabel('Message for the agent');
  await messageInput.fill(TYPED_MESSAGE);
  await pressAndBeRefused(page, root, 'decide-approval', REFUSED_MESSAGE_TEXT, controlFaults, () => messageInput.press('Enter'));
  await heldPermission.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await heldPermission.count(), 1, 'a refused message shows its permission again, undecided, once');
  assert.equal(await messageInput.inputValue(), TYPED_MESSAGE, 'a refused message keeps its text');
  assert.equal(await messageInput.evaluate((input) => input === document.activeElement), true, 'a refused message has the focus again');
  assert.equal(await heldPermission.getByRole('button', { name: /^Deny with message/ }).isEnabled(), true, 'a refused message can be sent again as it stands');
  await assertOnlyTheHeaderNames(page, REFUSED_MESSAGE_TEXT);
  await messageInput.fill('');
}

async function holdApprovalInPage(page: Page, sessionId: string, approval: Record<string, unknown> | null): Promise<void> {
  await page.evaluate(async ({ askedSessionId, heldApproval }) => {
    const chatSessionStateUrl = '/chat/chat-session-state.ts';
    const studioUrl = '/board-session/board-session-signals.ts';
    const { noteChatApproval } = await import(chatSessionStateUrl);
    const { noteBoardSessionStatusChanged } = await import(studioUrl);
    noteChatApproval(askedSessionId, heldApproval);
    noteBoardSessionStatusChanged(askedSessionId);
  }, { askedSessionId: sessionId, heldApproval: approval });
}

async function verifyRefusedSetComesBackWhole(page: Page, root: Locator, controlFaults: StudioControlFaults): Promise<void> {
  const sessionId = await orchestratorIdOf(root);
  const orchestratorInspector = await openInspectorOf(root, sessionId);
  const optionsOf = (labels: readonly string[]) => labels.map((label) => ({ label, description: '' }));
  const questions = [
    { question: 'Which shop?', header: 'Shop', multiSelect: false, options: optionsOf(['North', 'South']) },
    { question: 'Which parts?', header: 'Parts', multiSelect: true, options: optionsOf(['Cart', 'Search', 'Login']) },
  ];
  const approval = { requestId: 'harness-set', kind: 'question', summary: '', isSummaryTruncated: false, questions };
  await holdApprovalInPage(page, sessionId, approval);
  const questionCards = orchestratorInspector.locator('.chat-card[data-card-type="question"]');
  await questionCards.filter({ hasText: 'Which shop?' }).getByRole('button', { name: /^South/ }).click();
  const partsCard = questionCards.filter({ hasText: 'Which parts?' });
  await partsCard.getByRole('checkbox', { name: /^Search/ }).click();
  await pressAndBeRefused(page, root, 'answer-approval', REFUSED_SET_TEXT, controlFaults, () => partsCard.getByRole('button', { name: /^Send/ }).click());
  await partsCard.getByRole('checkbox', { name: /^Search/ }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await questionCards.count(), 2, 'a refused set shows each of its questions once');
  assert.match(await questionCards.filter({ hasText: 'Which shop?' }).innerText(), /Answered: South/, 'a refused set keeps its earlier answer');
  assert.deepEqual(await partsCard.getByRole('checkbox').evaluateAll((rows) => rows.map((row) => row.getAttribute('aria-checked'))), ['false', 'true', 'false'], 'a refused set keeps its picks');
  assert.equal(await partsCard.getByRole('button', { name: /^Send/ }).isEnabled(), true, 'a refused set can be sent again as it stands');
  await assertOnlyTheHeaderNames(page, REFUSED_SET_TEXT);
  await holdApprovalInPage(page, sessionId, null);
  await questionCards.first().waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function verifyAllowedPermissionReachesAgent(page: Page, root: Locator, controlFaults: StudioControlFaults): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await openOrchestratorInspector(root);
  await pillInput.fill('ask-permission');
  await pillInput.press('Enter');
  const askingMainCard = root.locator('.bs-inspector[data-kind="orchestrator"][data-asking]');
  const heldPermission = askingMainCard.locator('.chat-card[data-card-type="permission"][data-resolved="false"]');
  await heldPermission.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const allowButton = heldPermission.getByRole('button', { name: /^Allow/ });
  await verifyRefusedMessageKeepsItsText(page, root, heldPermission, controlFaults);
  await verifyClosedSocketPressIsNeverSent(page, 'decide-approval', heldPermission, allowButton, controlFaults);
  await allowButton.click();
  const allowedReply = root.locator('.bs-row-agent', { hasText: ALLOWED_PERMISSION_REPLY }).first();
  const hasAgentNamedAllowedOption = await allowedReply.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(hasAgentNamedAllowedOption, true, 'Allow on a permission card reaches the agent as the allow option');
  await askingMainCard.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function verifyPostedQuestionKeepsAgentWorking(root: Locator): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await pillInput.fill('ask-question-post');
  await pillInput.press('Enter');
  await root.locator('.bs-row-agent', { hasText: KEPT_WORKING_AFTER_QUESTION_TEXT }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const postedCard = root.locator('.bs-ask', { hasText: 'Which rollout?' });
  await postedCard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await postedCard.locator('.chat-card-topic').textContent(), 'Orchestrator', 'a posted question card names the agent that asked it');
  assert.equal(await root.locator('.bs-inspector[data-kind="orchestrator"][data-asking]').count(), 0, 'a posted question holds nothing in the inspector');
  await postedCard.getByRole('button', { name: /^Run both for a week/ }).click();
  await postedCard.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-row-you[hidden]', { hasText: 'Run both for a week' }).first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });

  await pillInput.fill('ask-question-post');
  await pillInput.press('Enter');
  const repeatedCard = root.locator('.bs-ask', { hasText: 'Answered: Run both for a week' });
  await repeatedCard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await repeatedCard.locator('.chat-card-step').textContent(), 'Director, from earlier answer: Which rollout?', 'a repeated question shows the Director\'s answer and where it came from');
  await root.locator('.bs-row-you[hidden]', { hasText: 'answered by the Studio Director' }).first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
  if (DIRECTOR_ANSWER_SHOT_PATH) await repeatedCard.screenshot({ path: DIRECTOR_ANSWER_SHOT_PATH });
  await repeatedCard.getByRole('button', { name: 'Keep' }).click();
  await repeatedCard.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function verifyRefusedAnswerRollsBack(page: Page, root: Locator, heldQuestion: Locator, controlFaults: StudioControlFaults): Promise<void> {
  await pressAndBeRefused(page, root, 'answer-approval', REFUSED_ANSWER_TEXT, controlFaults, () => heldQuestion.getByRole('button', { name: /^Run both for a week/ }).click());
  await heldQuestion.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await heldQuestion.count(), 1, 'a refused answer shows its question again, unanswered, once');
  await assertOnlyTheHeaderNames(page, REFUSED_ANSWER_TEXT);
}

async function verifyStaleRefusedAnswerIgnored(page: Page, root: Locator, heldQuestion: Locator, controlFaults: StudioControlFaults): Promise<void> {
  await recordStudioNoticeTexts(root);
  controlFaults.setReplyDelayMs(HELD_REPLY_MS);
  controlFaults.failRequestType('answer-approval', STALE_REFUSED_ANSWER_TEXT);
  try {
    await heldQuestion.getByRole('button', { name: /^Run both for a week/ }).click();
    await page.locator('#tab-focus').click();
    await page.locator('.focus-view').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    await page.locator('#tab-board-session').click();
    await root.locator('.bs-pill.chat-composer').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    await page.locator('#header-error-notice', { hasText: STALE_REFUSED_ANSWER_TEXT }).waitFor({ state: 'visible', timeout: BOARD_SESSION_TIMEOUT_MS });
  } finally {
    controlFaults.setReplyDelayMs(0);
    controlFaults.clearFailedRequestTypes();
  }
  await heldQuestion.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await delay(ADDRESS_SETTLE_MS);
  const studioNoticeTexts = await shownStudioNoticeTextsOf(page);
  assert.equal(studioNoticeTexts.some((text) => text.includes(STALE_REFUSED_ANSWER_TEXT)), false, `an answer refused after Studio closed and reopened shows no failure in Studio (${JSON.stringify(studioNoticeTexts)})`);
  await dismissOrdinaryNotice(page);
}

async function verifyMentionKeys(root: Locator): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const mentionOptions = root.getByRole('option');
  await pillInput.fill('@');
  await mentionOptions.first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const choiceCount = await mentionOptions.count();
  assert.ok(choiceCount >= 2, `an empty @ mention offers more than one box (${choiceCount})`);
  assert.equal(await root.locator('.bs-mention-group').count(), 1, 'boxes of one repo sit under one repo heading');
  assert.equal(await pillInput.getAttribute('aria-activedescendant'), 'bs-mention-0', 'the box picker starts on its first box');
  await pillInput.press('ArrowUp');
  assert.equal(await pillInput.getAttribute('aria-activedescendant'), `bs-mention-${choiceCount - 1}`, 'ArrowUp from the first box wraps to the last');
  await pillInput.press('ArrowDown');
  assert.equal(await pillInput.getAttribute('aria-activedescendant'), 'bs-mention-0', 'ArrowDown from the last box wraps to the first');
  const mentionList = root.locator('.bs-mentions');
  const heading = root.locator('.bs-mention-group').first();
  for (const [pressedPart, part, position] of [['padding', mentionList, { x: 20, y: 2 }], ['repo heading', heading, { x: 20, y: 8 }]] as const) {
    await part.click({ position });
    assert.equal(await mentionList.isVisible(), true, `a press on the box picker's ${pressedPart} keeps it open`);
    assert.equal(await pillInput.evaluate((element) => element === document.activeElement), true, `a press on the box picker's ${pressedPart} keeps the focus in the message bar`);
  }
  await pillInput.fill('');
  await mentionOptions.first().waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function branchBoxIdOf(page: Page, branchSessionId: string): Promise<string> {
  const boxId = await page.evaluate(async (sessionId) => {
    const sessionsUrl = '/state/collections/sessions.ts';
    const { default: sessionsCollection } = await import(sessionsUrl);
    const sessionRecord: unknown = sessionsCollection.state.byId[sessionId];
    const parentBoxId: unknown = typeof sessionRecord === 'object' && sessionRecord !== null ? Reflect.get(Reflect.get(Reflect.get(sessionRecord, 'parent') ?? {}, 'box') ?? {}, 'id') : null;
    return typeof parentBoxId === 'string' ? parentBoxId : null;
  }, branchSessionId);
  assert.ok(boxId, `the branch ${branchSessionId} names the box it works on`);
  return boxId;
}

async function shownBoardRectOfBox(page: Page, root: Locator, boardId: string, boxId: string): Promise<Box | null> {
  const board = await boardOf({ page, panel: root, boardId });
  const foldedStack = [...board.elements.values()].find((element) => element.kind === 'frame' && element.collapsed && element.contains.includes(boxId));
  const shownElementId = foldedStack?.id ?? boxId;
  const shownElement = layoutBoard(board).elements.find((element) => element.id === shownElementId && (element.kind === 'box' || element.kind === 'frame'));
  if (!shownElement || (shownElement.kind !== 'box' && shownElement.kind !== 'frame')) return null;
  return { x: shownElement.x, y: shownElement.y, width: shownElement.width, height: shownElement.height };
}

async function shownScreenRectOfBox(page: Page, root: Locator, boardId: string, boxId: string): Promise<Box | null> {
  const boardRect = await shownBoardRectOfBox(page, root, boardId, boxId);
  return boardRect === null ? null : screenRectOn(await cameraOf({ page, panel: root, boardId }), boardRect);
}

async function shownPointOfBoxWhere(page: Page, root: Locator, boardId: string, isMatch: (element: BoardElement) => boolean): Promise<{ x: number; y: number }> {
  return pollFor('a matching map box with a point not covered by Studio overlays', BOARD_SESSION_TIMEOUT_MS, async () => {
    const matched = (await boardElementsOf(page, root, boardId)).find(isMatch);
    const boxRect = matched === undefined ? undefined : (await boxScreenRectsOf(page, root, boardId)).get(matched.id);
    return boxRect === undefined ? null : clearMapPointIn(page, boxRect);
  });
}

async function verifyBranchMarkFollowsNextBoxWhenItsBoxLeaves(page: Page, root: Locator, projectDirectory: string): Promise<void> {
  const branchMark = root.locator('.bs-mark[data-kind="branch"]').first();
  await branchMark.waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  const branchSessionId = await branchMark.getAttribute('data-agent-id');
  assert.ok(branchSessionId, 'the branch mark names its session');
  const branchBoxId = await branchBoxIdOf(page, branchSessionId);
  const boardId = await studioMapBoardIdOf(page, root);
  assert.ok(boardId, 'the Studio map board is known');
  const stampBox = (await boardElementsOf(page, root, boardId)).find((element) => element.kind === 'box' && element.title.startsWith('Map at'));
  assert.ok(stampBox && stampBox.id !== branchBoxId, 'the map stamp is a box apart from the branch box');
  await assertRepoOutsideGlimmervoidCheckout(projectDirectory);
  const trackedFileCountBefore = await trackedFileCountOf(projectDirectory);
  await git(projectDirectory, ['rm', '-r', '-q', '.']);
  await git(projectDirectory, ['commit', '-q', '-m', 'Remove every file']);
  try {
    await git(projectDirectory, ['push', '-q', 'origin', 'HEAD:main']);
    const releaseMapBoxesReplies = await holdStudioMapBoxesReplies(page);
    try {
      await page.reload();
      await page.locator('#tab-board-session').click();
      await pollFor('the branch box to leave the map once mainline holds no file', BOARD_SESSION_TIMEOUT_MS, async () => (await boardElementsOf(page, root, boardId)).some((element) => element.id === branchBoxId) ? null : true);
      await shownBoardOf({ page, panel: root, boardId });
      await nextFrames(page);
      assert.equal(await root.locator(ORCHESTRATOR_MARK).count(), 1, 'the Orchestrator keeps its mark while its map boxes are held');
    } finally {
      await releaseMapBoxesReplies();
    }
    const branchMark = root.locator(`.bs-mark[data-agent-id="${branchSessionId}"]`);
    const hasMarkShown = await branchMark.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS }).then(() => true, () => false);
    assert.equal(hasMarkShown, true, 'a branch whose box left the map keeps its mark on the map');
    const branchInspector = await openInspectorOf(root, branchSessionId);
    assert.equal(await branchInspector.getAttribute('data-kind'), 'branch', 'a branch whose box left the map still opens its inspector from its mark');
    await closeInspector(root);
  } finally {
    await git(projectDirectory, ['revert', '--no-edit', 'HEAD']);
    await git(projectDirectory, ['push', '-q', 'origin', 'HEAD:main']);
  }
  assert.equal(await trackedFileCountOf(projectDirectory), trackedFileCountBefore, 'mainline has every file back after the step restores it');
}

async function trackedFileCountOf(repoDirectory: string): Promise<number> {
  return (await git(repoDirectory, ['ls-files'])).split('\n').filter((line) => line.length > 0).length;
}

async function assertRepoOutsideGlimmervoidCheckout(projectDirectory: string): Promise<void> {
  const glimmervoidWorktree = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const glimmervoidCommonDir = fs.realpathSync((await git(glimmervoidWorktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
  const glimmervoidCheckouts = [glimmervoidWorktree, path.dirname(glimmervoidCommonDir)];
  const repoToEmpty = fs.realpathSync((await git(projectDirectory, ['rev-parse', '--show-toplevel'])).trim());
  const isInsideCheckout = [repoToEmpty, fs.realpathSync(projectDirectory)].some((candidate) => glimmervoidCheckouts.some((checkout) => candidate === checkout || candidate.startsWith(`${checkout}${path.sep}`)));
  const holdsHarness = fs.existsSync(path.join(repoToEmpty, 'harness', 'browser'));
  assert.ok(!isInsideCheckout && !holdsHarness, `the step empties only the case's own repo, never a Glimmervoid checkout (repo ${repoToEmpty}, checkouts ${glimmervoidCheckouts.join(', ')})`);
}

async function verifyClosedBranchReturnsAddressToMain(page: Page, root: Locator): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await addressBranch(page);
  const branchId = await root.locator('.bs-row-agent.bs-row-branch').last().getAttribute('data-session-id');
  assert.ok(branchId, 'the addressed branch names its session');
  await pillInput.fill('stall-fail');
  await pillInput.press('Enter');
  await openInspectorOf(root, branchId);
  const failedBranchInspector = root.locator(`.bs-inspector[data-failed][data-agent-id="${branchId}"]`);
  await failedBranchInspector.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await delay(ADDRESS_SETTLE_MS);
  assert.equal(await failedBranchInspector.locator('.bs-inspector-failure:not([hidden])').isVisible(), true, 'a failed branch shows its failure in its inspector');
  assert.match(String(await root.locator('.bs-pill-address-text').textContent()), /^To /, 'the message bar stays on the failed branch until it closes');
  const closeBranch = () => controlReplyOf(page, 'remove-session', { id: branchId, discardWork: true });
  await closeBranch().catch(closeBranch);
  await root.locator(`.bs-mark[data-agent-id="${branchId}"]`).waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await failedBranchInspector.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-pill-address').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
}

const SECOND_REPO_NAME = 'ledger';
const SHOP_SEED_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'site-capture', 'fixtures', 'demo', 'shop');
const KEEP_WORKING_OPTION = 'Keep working';
const SENT_AFTER_BOARD_ANSWER_TEXT = 'after-board-answer';

async function verifyBoardAnswerLeavesSentMessageShown(page: Page, root: Locator, studioMainId: string): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const [studioArea] = (await studioMapBoxesOf(page, root)).areas;
  assert.ok(studioArea, 'Studio has a repo area');
  const heldControlFrames = await routeHeldControlFrames(page, () => true);
  try {
    await page.reload();
    await page.locator('#tab-board-session').click();
    await root.locator(ORCHESTRATOR_MARK).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    await pillInput.click();
    await root.locator('.bs-log').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    await pillInput.fill(`ask-to-keep-working ${studioArea.repoName}/src/payments/card.js`);
    await pillInput.press('Enter');
    const askCard = root.locator('.bs-ask', { has: page.getByRole('button', { name: new RegExp(`^${KEEP_WORKING_OPTION}`) }) });
    await askCard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    await root.locator(WORKING_ORCHESTRATOR_MARK).waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
    await root.locator('.bs-dock').evaluate((dock, watchedText) => {
      if (!(dock instanceof HTMLElement)) return;
      let hasShown = false;
      const noteSentRow = () => {
        const showsWatchedText = (selector: string) => [...dock.querySelectorAll<HTMLElement>(selector)].some((row) => (row.textContent ?? '').includes(watchedText));
        const isShownAsSent = showsWatchedText('.bs-row-you:not([hidden]):not(.bs-row-queued)');
        if (isShownAsSent) hasShown = true;
        if (hasShown && (!isShownAsSent || showsWatchedText('.bs-row-queued'))) dock.dataset.sentRowVanished = 'true';
      };
      new MutationObserver(noteSentRow).observe(dock, { childList: true, subtree: true });
    }, SENT_AFTER_BOARD_ANSWER_TEXT);
    heldControlFrames.startHolding();
    await askCard.locator('.chat-card-option').first().click();
    await pillInput.fill(`${SENT_AFTER_BOARD_ANSWER_TEXT} ${'Keep the refund rules as they are. '.repeat(Math.ceil(PROGRESS_QUESTION_MAX_CHARS / 30))}`);
    await pillInput.press('Enter');
    await root.locator('.bs-log-queue .bs-row-you:not(.bs-row-queued)', { hasText: SENT_AFTER_BOARD_ANSWER_TEXT }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    const hasHeldFrames = await pollFor('the server to send Studio a frame while the harness holds them', BOARD_SESSION_TIMEOUT_MS, async () => heldControlFrames.heldFrameCount() > 0 ? true : null).then(() => true, () => false);
    assert.equal(hasHeldFrames, true, 'the harness held the server frames that answer a board answer and a message sent after it');
  } finally {
    heldControlFrames.releaseHeldFrames();
  }
  await root.locator('.bs-log .bs-row-you[hidden][data-part-id]', { hasText: KEEP_WORKING_OPTION }).first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await delay(REPLY_ROW_HOLD_MS);
  assert.equal(await root.locator('.bs-dock').getAttribute('data-sent-row-vanished'), null, 'a board answer the agent takes leaves a message sent after it shown as sent, never back in the queue, until that message reaches the agent');
  await stopAgentTurn(page, studioMainId);
  const deliveredRow = root.locator('.bs-log .bs-row-you[data-part-id]:not([hidden])', { hasText: SENT_AFTER_BOARD_ANSWER_TEXT });
  await deliveredRow.first().waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  await root.locator(WORKING_ORCHESTRATOR_MARK).waitFor({ state: 'detached', timeout: DIRECTOR_TIMEOUT_MS });
  assert.equal(await deliveredRow.count(), 1, 'the message sent after a board answer reaches the agent once');
}

async function mentionOptionCountOf(root: Locator, query: string): Promise<number> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await pillInput.fill('');
  await pillInput.fill(query);
  await root.getByRole('option').first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  return root.getByRole('option').count();
}

async function verifyMentionHeadingPerRepo(page: Page, root: Locator, projectDirectory: string): Promise<void> {
  const [firstArea] = (await studioMapBoxesOf(page, root)).areas;
  assert.ok(firstArea, 'Studio has a repo area');
  const oneRepoCardCount = await mentionOptionCountOf(root, '@card');
  await root.locator(MESSAGE_BAR_SELECTOR).fill('');
  const secondRepoDirectory = await createProject(path.dirname(path.dirname(projectDirectory)), SECOND_REPO_NAME, SHOP_SEED_DIRECTORY);
  const orchestratorInspector = await openOrchestratorInspector(root);
  await orchestratorInspector.locator('[data-action="board-session-agent-menu"]').click();
  await root.locator('.bs-inspector-menu [data-action="board-session-open-repo"]').click();
  const picker = page.locator('.add-session-dialog');
  await picker.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await picker.locator('.add-session-row', { hasText: 'Claude Code' }).click();
  await picker.locator('.add-session-row', { hasText: 'Any folder' }).click();
  await picker.locator('#add-session-path').fill(secondRepoDirectory);
  await picker.getByRole('button', { name: 'Start session', exact: true }).click();
  await picker.waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await pollFor('the box picker to offer the card boxes of the second repo', DIRECTOR_TIMEOUT_MS, async () => await mentionOptionCountOf(root, '@card') > oneRepoCardCount ? true : null);
  assert.deepEqual((await root.locator('.bs-mention-group').allTextContents()).toSorted(), [firstArea.repoName, SECOND_REPO_NAME].toSorted(), 'the box picker starts a new repo heading where the repo changes');
  await root.locator(MESSAGE_BAR_SELECTOR).fill('');
  await root.getByRole('option').first().waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

function watchEarlierTraceReplies(page: Page, sessionId: string): { earlierReplyCount: () => number; stopWatching: () => void } {
  const earlierRequestIds = new Set<string>();
  let earlierReplyCount = 0;
  const frameOf = (payload: string | Buffer) => {
    const parsed: unknown = JSON.parse(typeof payload === 'string' ? payload : payload.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  };
  const watchSocket = (socket: PageWebSocket) => {
    if (!socket.url().includes('/control')) return;
    socket.on('framesent', ({ payload }) => {
      const frame = frameOf(payload);
      const requestId = Reflect.get(frame, 'requestId');
      const isEarlierRead = Reflect.get(frame, 'type') === 'session-trace' && Reflect.get(frame, 'id') === sessionId && typeof Reflect.get(frame, 'endingAt') === 'number';
      if (isEarlierRead && typeof requestId === 'string') earlierRequestIds.add(requestId);
    });
    socket.on('framereceived', ({ payload }) => {
      const requestId = Reflect.get(frameOf(payload), 'requestId');
      if (typeof requestId === 'string' && earlierRequestIds.has(requestId)) earlierReplyCount += 1;
    });
  };
  page.on('websocket', watchSocket);
  return { earlierReplyCount: () => earlierReplyCount, stopWatching: () => page.off('websocket', watchSocket) };
}

async function sendPromptsUntilLogScrolls(root: Locator): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const workingMainCard = root.locator(WORKING_ORCHESTRATOR_MARK);
  let promptNumber = 0;
  await pollFor('the Studio log to grow taller than its view', DIRECTOR_TIMEOUT_MS, async () => {
    await workingMainCard.waitFor({ state: 'detached', timeout: DIRECTOR_TIMEOUT_MS });
    const doesLogScroll = await root.locator('.bs-log').evaluate((log) => log.scrollHeight > log.clientHeight);
    if (doesLogScroll) return true;
    promptNumber += 1;
    await pillInput.fill(`Check refund ${promptNumber}`);
    await pillInput.press('Enter');
    await root.locator('.bs-log .bs-row-you[data-part-id]', { hasText: `Check refund ${promptNumber}` }).first().waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
    return null;
  });
}

async function verifyFloodedHistoryTrimsAndRebuilds(page: Page, root: Locator, studioMainId: string): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  const progressRow = root.locator('.bs-log .bs-row-glimmervoid', { hasText: STUDIO_PROGRESS_ANSWER });
  await pillInput.fill('How is it going?');
  await pillInput.press('Enter');
  await progressRow.first().waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  await root.locator(`.bs-log .bs-row[data-part-id][data-session-id="${studioMainId}"]`).first().evaluate((row) => {
    if (row instanceof HTMLElement) row.dataset.harnessEarliestRow = 'true';
  });
  await pillInput.fill('flood');
  await pillInput.press('Enter');
  const hasEarliestRowLeft = await root.locator('[data-harness-earliest-row]').waitFor({ state: 'detached', timeout: DIRECTOR_TIMEOUT_MS }).then(() => true, () => false);
  assert.equal(hasEarliestRowLeft, true, 'a log row the chat trimmed from a flooded history leaves the log');
  await sendPromptsUntilLogScrolls(root);
  const branchRows = root.locator(`.bs-log .bs-row[data-part-id][data-session-id]:not([data-session-id="${studioMainId}"])`);
  const rowKeysOf = (rows: Locator) => rows.evaluateAll((elements) => elements.map((row) => `${row.getAttribute('data-session-id')}:${row.getAttribute('data-part-id')}`));
  let branchRowKeysBeforeRebuild: string[] = [];
  let branchRowKeysAfterRebuild: string[] = [];
  const earlierTraceReplies = watchEarlierTraceReplies(page, studioMainId);
  try {
    await page.reload();
    await page.locator('#tab-board-session').click();
    await pillInput.click();
    await root.locator('.bs-log').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
    await waitForLogAtNewest(page, 'a flooded Studio chat opens on its newest message');
    await progressRow.first().waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
    await branchRows.first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
    branchRowKeysBeforeRebuild = await rowKeysOf(branchRows);
    await root.locator('.bs-log').evaluate((log) => {
      if (!(log instanceof HTMLElement)) return;
      new MutationObserver(() => {
        if (log.querySelector('.bs-row-glimmervoid') === null) log.dataset.progressRowLeft = 'true';
      }).observe(log, { childList: true, subtree: true });
      log.scrollTop = 0;
    });
    await pollFor('Studio to read the earlier history of a flooded chat', DIRECTOR_TIMEOUT_MS, async () => earlierTraceReplies.earlierReplyCount() > 0 ? true : null);
    await nextFrames(page);
    branchRowKeysAfterRebuild = await rowKeysOf(branchRows);
    await delay(ADDRESS_SETTLE_MS);
  } finally {
    earlierTraceReplies.stopWatching();
  }
  assert.equal(await root.locator('.bs-log').getAttribute('data-progress-row-left'), null, 'a log rebuilt from earlier history keeps its progress answers');
  assert.ok(await progressRow.count() > 0, 'the progress answer still shows after the log is rebuilt');
  const missingBranchRowKeys = branchRowKeysBeforeRebuild.filter((key) => !branchRowKeysAfterRebuild.includes(key));
  assert.deepEqual(missingBranchRowKeys, [], `a log rebuilt from earlier Orchestrator history keeps every branch row (${branchRowKeysBeforeRebuild.length} before, ${branchRowKeysAfterRebuild.length} after)`);
}

export async function verifyBoardSession(
  page: Page,
  projectDirectory: string,
  controlFaults: StudioControlFaults,
): Promise<void> {
  const openedTerminalSessionIds: string[] = [];
  const recordTerminalSocket = (socket: { url(): string }) => {
    const match = /\/terminals\/([^/?#]+)/.exec(socket.url());
    if (match?.[1]) openedTerminalSessionIds.push(decodeURIComponent(match[1]));
  };
  page.on('websocket', recordTerminalSocket);
  const studioSessionIds = new Set<string>();
  const collectStudioSessionIds = async (root: Locator) => {
    for (const sessionId of await studioSessionIdsOf(root)) studioSessionIds.add(sessionId);
  };
  const assertNoStudioTerminalAttach = (stage: string) => {
    const studioTerminalAttaches = openedTerminalSessionIds.filter((sessionId) => studioSessionIds.has(sessionId));
    assert.deepEqual(studioTerminalAttaches, [], `Studio ACP sessions never open a /terminals/ socket (${stage})`);
  };
  try {
    await verifyBoardSessionBody(page, projectDirectory, controlFaults, collectStudioSessionIds, assertNoStudioTerminalAttach);
  } finally {
    page.off('websocket', recordTerminalSocket);
  }
}

async function verifyStudioRestoresAfterDelayedSnapshot(
  page: Page,
  root: Locator,
  controlFaults: { setPushDelayMs(delayMs: number): void },
): Promise<void> {
  const DELAYED_SNAPSHOT_MS = 1200;
  controlFaults.setPushDelayMs(DELAYED_SNAPSHOT_MS);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await root.locator('.bs-notice').waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
    await page.waitForFunction(
      () => document.querySelectorAll('.session-card[data-id]').length > 0,
      undefined,
      { timeout: BOARD_SESSION_TIMEOUT_MS },
    );
    await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));
    const restored = await page.evaluate(() => ({
      activeView: document.body.dataset.activeView ?? null,
      orchestratorMarkCount: document.querySelectorAll('.board-session-view .bs-mark[data-kind="orchestrator"]').length,
      noticeText: document.querySelector<HTMLElement>('.board-session-view .bs-notice')?.textContent ?? '',
    }));
    assert.equal(restored.activeView, 'board-session', `reloading Studio with snapshot delayed ${DELAYED_SNAPSHOT_MS}ms must keep board-session active`);
    assert.equal(
      restored.orchestratorMarkCount > 0,
      true,
      `reloading Studio with snapshot delayed ${DELAYED_SNAPSHOT_MS}ms must show its Orchestrator mark (got orchestratorMarkCount=${restored.orchestratorMarkCount}, noticeText=${JSON.stringify(restored.noticeText)})`,
    );
  } finally {
    controlFaults.setPushDelayMs(0);
  }
  await root.locator(ORCHESTRATOR_MARK).first().waitFor({ state: 'visible', timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.waitForFunction(
    () => document.querySelector<HTMLElement>('.board-session-view .bs-notice')?.hidden === true,
    undefined,
    { timeout: BOARD_SESSION_TIMEOUT_MS },
  );
}

async function verifyBoardSessionBody(
  page: Page,
  projectDirectory: string,
  controlFaults: StudioControlFaults,
  collectStudioSessionIds: (root: Locator) => Promise<void>,
  assertNoStudioTerminalAttach: (stage: string) => void,
): Promise<void> {
  const root = page.locator('.board-session-view');
  await page.locator('#tab-board-session').click();
  const chip = root.locator('button.bs-chip');
  await chip.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-chip-name').textContent(), 'No repo', 'Studio lists no Focus session repo');
  await chip.click();
  await root.locator('[data-action="board-session-open-repo"]').click();
  const picker = page.locator('.add-session-dialog');
  await picker.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await picker.locator('.add-session-row', { hasText: 'Claude Code' }).click();
  await picker.locator('.add-session-row', { hasText: 'Any folder' }).click();
  await picker.locator('#add-session-path').fill(projectDirectory);
  await picker.getByRole('button', { name: 'Start session', exact: true }).click();
  const orchestratorMark = root.locator(ORCHESTRATOR_MARK);
  await page.waitForFunction(() => document.querySelector('.board-session-view .bs-mark[data-kind="orchestrator"] .bs-mark-name')?.textContent === 'Orchestrator', undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
  await collectStudioSessionIds(root);
  assertNoStudioTerminalAttach('after Orchestrator start');
  assert.equal(await chip.isHidden(), true, 'the Orchestrator inspector holds the menu, so the repo pill hides');
  assert.equal(await orchestratorMark.locator('.bs-mark-name').isVisible(), false, 'the Orchestrator mark shows its name on the map only on hover or when picked');
  await root.locator('.bs-guide:not([hidden])').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.waitForFunction(() => {
    const notice = document.querySelector<HTMLElement>('.board-session-view .bs-notice');
    const canvas = document.querySelector<HTMLCanvasElement>('.board-session-view canvas.wb-gl');
    return (notice !== null && !notice.hidden && (notice.textContent ?? '').length > 0) || (canvas !== null && canvas.width > 0 && notice?.hidden === true);
  }, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-log').isVisible(), false, 'the chat log stays folded on open');
  await verifyFirstViewClearOfBar(page);
  await verifyNoticesMoveNothingOnDesktop(page, root, null);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.locator('#tab-board-session').click();
  await root.locator('.bs-pill.chat-composer').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await verifyStudioCameraKeptAcrossFocusBoard(page);
  assert.equal(await root.locator('.bs-top-left > :not(.bs-chip, .bs-menu)').count(), 0, 'the top left holds only the repo chip');
  await page.locator('.session-name', { hasText: /^Orchestrator$/ }).first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });

  await root.locator(MESSAGE_BAR_SELECTOR).click();
  await root.locator('.bs-log').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const orchestratorInspector = await openOrchestratorInspector(root);
  await orchestratorInspector.locator('[data-action="board-session-agent-menu"]').click();
  await root.locator('.bs-log').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  const menu = root.getByRole('menu');
  await menu.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await menu.getByRole('menuitemradio').count(), 0, 'Studio shows every repo, so the menu has none to pick');
  assert.equal(await menu.locator('[data-action="board-session-agent-restart"]').textContent(), 'Restart Orchestrator', 'the one menu holds the Orchestrator actions');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await orchestratorInspector.locator('.bs-inspector-repo').count(), 1, 'the Orchestrator inspector lists each repo to pick its branch agent');
  await orchestratorInspector.locator('[data-action="board-session-set-agent"]').click();
  const repoAgentPicker = page.locator('.add-session-dialog');
  await repoAgentPicker.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(path.basename(await repoAgentPicker.locator('#add-session-path').inputValue()), path.basename(projectDirectory), 'picking a repo branch agent opens the add-session dialog on that repo');
  await page.keyboard.press('Escape');
  await repoAgentPicker.waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await closeInspector(root);

  const pillBefore = await boxOf(page, '.board-session-view .bs-pill');
  assert.equal(await root.locator('.bs-pill.chat-composer textarea.chat-composer-input').count(), 1, 'the message bar is Chat\'s composer');
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await page.waitForFunction(() => document.querySelector<HTMLElement>('.board-session-view .bs-notice')?.hidden === true, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
  await verifyStudioRestoresAfterDelayedSnapshot(page, root, controlFaults);
  assert.equal(await root.locator('.bs-guide-step[data-done]').count(), 0, 'a new carbon unit starts with no guide step done');
  const repoName = path.basename(projectDirectory);
  const foldedBoardId = await studioMapBoardIdOf(page, root);
  assert.ok(foldedBoardId, 'the Studio map has a board');
  const isRepoAreaFolded = async () => {
    const areaFrame = (await boardElementsOf(page, root, foldedBoardId)).find((element) => element.kind === 'frame' && element.title === repoName);
    return areaFrame?.kind === 'frame' ? areaFrame.collapsed : null;
  };
  await pollFor('the repo with no working agent to show folded to one card', BOARD_SESSION_TIMEOUT_MS, async () => await isRepoAreaFolded() === true ? true : null);
  await clickBoardBoxWhere(page, root, foldedBoardId, (element) => element.kind === 'box' && element.title === repoName);
  await pollFor('the folded repo to open when its card is clicked', BOARD_SESSION_TIMEOUT_MS, async () => await isRepoAreaFolded() === false ? true : null);
  assert.equal(await root.getByRole('button', { name: 'Add note', exact: true }).count(), 0, 'clicking a map card never selects it for editing');
  await clickBoardBoxWhere(page, root, foldedBoardId, (element) => element.kind === 'box' && element.title === repoName);
  await pollFor('the open repo to fold when its card is clicked again', BOARD_SESSION_TIMEOUT_MS, async () => await isRepoAreaFolded() === true ? true : null);
  await clickBoardBoxWhere(page, root, foldedBoardId, (element) => element.kind === 'box' && element.title === repoName);
  await pollFor('the folded repo to open again on a third click', BOARD_SESSION_TIMEOUT_MS, async () => await isRepoAreaFolded() === false ? true : null);
  await root.getByRole('button', { name: 'Fit', exact: true }).click();
  await delay(MAP_GLIDE_SETTLE_MS);

  await pillInput.fill('edit-shop');
  await pillInput.press('Enter');
  await root.locator('.bs-guide-step[data-done]').first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-row-agent:not([hidden]) .bs-last-reply', { hasText: 'The charge goes through' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const orchestratorFace = root.locator(ORCHESTRATOR_MARK).first();
  await orchestratorFace.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.locator('#tab-focus').click();
  await page.locator('#tab-board-session').click();
  await orchestratorFace.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assertSameBox(pillBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill after the Orchestrator replies');
  await verifyStudioReopenKeepsState(page, orchestratorFace);
  await verifyStudioModelSwitch(page, root);
  await verifyPickAgentDialog(page, root, controlFaults);

  const mapViewport = root.locator('.wb-viewport');
  const panAwayFrom = await mapViewport.boundingBox();
  assert.ok(panAwayFrom, 'the Studio map is on screen');
  const steadyBoardId = foldedBoardId;
  const panMap = async (deltaY: number) => {
    await page.mouse.move(panAwayFrom.x + 30, panAwayFrom.y + panAwayFrom.height / 2);
    for (let step = 0; step < MAP_PAN_STEPS; step += 1) await page.mouse.wheel(0, deltaY);
  };

  await verifyPostedQuestionKeepsAgentWorking(root);
  await openOrchestratorInspector(root);
  await pillInput.fill('ask-question-held');
  await pillInput.press('Enter');
  const askingMainCard = root.locator('.bs-inspector[data-kind="orchestrator"][data-asking]');
  const heldQuestion = askingMainCard.locator('.chat-card[data-card-type="question"][data-resolved="false"]');
  await heldQuestion.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await verifyRefusedAnswerRollsBack(page, root, heldQuestion, controlFaults);
  await verifyStaleRefusedAnswerIgnored(page, root, heldQuestion, controlFaults);
  const runBothButton = heldQuestion.getByRole('button', { name: /^Run both for a week/ });
  await verifyClosedSocketPressIsNeverSent(page, 'answer-approval', heldQuestion, runBothButton, controlFaults);
  await runBothButton.click();
  await root.locator('.bs-row-agent', { hasText: RESUMED_AFTER_QUESTION_TEXT }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await askingMainCard.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await verifyAllowedPermissionReachesAgent(page, root, controlFaults);
  await verifyRefusedSetComesBackWhole(page, root, controlFaults);

  await pillInput.fill('long-shop');
  await pillInput.press('Enter');
  await root.locator('.bs-row-you', { hasText: 'long-shop' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.locator('#tab-focus').click();
  await page.locator('.focus-view').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await delay(DIRECTOR_AWAY_MS);
  await page.locator('#tab-board-session').click();
  await pillInput.click();
  const directedLine = root.locator('.bs-row-agent .bs-digest', { hasText: DIRECTOR_DIGEST_TEXT }).first();
  await directedLine.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-log', { hasText: 'The tax table is read once' }).count(), 0, 'a chat line kept while Studio was away replaces the last reply');
  assert.equal(await root.locator('.bs-row-agent:not([hidden]) .bs-last-reply', { hasText: 'The charge goes through' }).count(), 1, 'a turn the director gives no chat line shows the agent\'s last reply');
  const directedBubble = root.locator('.bs-row-agent', { has: page.locator('.bs-digest', { hasText: DIRECTOR_DIGEST_TEXT }) }).first().locator('.bs-bubble-agent');
  const logBefore = await boxOf(page, '.board-session-view .bs-pill');
  await directedBubble.click();
  await root.locator('.bs-full-reply', { hasText: 'The tax table is read once' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await directedBubble.getAttribute('aria-expanded'), 'true', 'clicking a chat line opens the whole reply');
  await directedBubble.locator('.bs-digest').click();
  await root.locator('.bs-full-reply').first().waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  assertSameBox(logBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill after a reply opens and closes');

  await pillInput.fill('How is it going?');
  await pillInput.press('Enter');
  const progressRow = root.locator('.bs-row-glimmervoid', { hasText: STUDIO_PROGRESS_ANSWER });
  await progressRow.waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  assert.equal(await progressRow.locator('.bs-bubble-who').textContent(), 'Glimmervoid', 'Glimmervoid answers how it is going');
  assert.equal(await root.locator('.bs-row-you[data-part-id]', { hasText: 'How is it going?' }).count(), 0, 'a progress question never reaches the main agent');
  await pillInput.fill('Where does tax get added?');
  await pillInput.press('Enter');
  await root.locator('.bs-row-you[data-part-id]', { hasText: 'Where does tax get added?' }).first().waitFor({ timeout: DIRECTOR_TIMEOUT_MS });
  const logRowTexts = await root.locator('.bs-log .bs-row:not(.bs-row-queued)').evaluateAll((rows) => rows.map((row) => row.textContent ?? ''));
  const progressAnswerIndex = logRowTexts.findIndex((text) => text.includes(STUDIO_PROGRESS_ANSWER));
  const laterQuestionIndex = logRowTexts.findIndex((text) => text.includes('Where does tax get added?'));
  assert.ok(progressAnswerIndex >= 0 && progressAnswerIndex < laterQuestionIndex, `Glimmervoid's progress answer sits in the log before a message sent after it (answer at ${progressAnswerIndex}, later message at ${laterQuestionIndex})`);

  await verifyBranch(page, pillBefore);

  const branchMarkOffsetFromMap = async () => {
    const [firstBoxRect] = (await boxScreenRectsOf(page, root, steadyBoardId)).values();
    const branchMarkRect = await root.locator('.bs-mark[data-kind="branch"]').first().boundingBox();
    assert.ok(firstBoxRect && branchMarkRect, 'the branch mark and a map box are laid out');
    return { x: Math.round(branchMarkRect.x - firstBoxRect.x), y: Math.round(branchMarkRect.y - firstBoxRect.y) };
  };
  await openOrchestratorInspector(root);
  const inspectorBeforePan = await boxOf(page, '.board-session-view .bs-inspector');
  const offsetBeforePan = await branchMarkOffsetFromMap();
  const inspectorBottom = inspectorBeforePan.y + inspectorBeforePan.height;
  await page.mouse.move(panAwayFrom.x + 30, inspectorBottom + (panAwayFrom.y + panAwayFrom.height - inspectorBottom) / 2);
  for (let step = 0; step < STEADY_PAN_STEPS; step += 1) {
    await page.mouse.wheel(STEADY_PAN_STEP_PX, 0);
    await pollFor(`the branch mark to move with the map while it pans (step ${step + 1})`, STEADY_PAN_SETTLE_MS, async () => {
      const offset = await branchMarkOffsetFromMap();
      return offset.x === offsetBeforePan.x && offset.y === offsetBeforePan.y ? offset : null;
    });
  }
  assertSameBox(inspectorBeforePan, await boxOf(page, '.board-session-view .bs-inspector'), 'the inspector, which belongs to no repo, while the map pans');
  for (let step = 0; step < STEADY_PAN_STEPS; step += 1) await page.mouse.wheel(-STEADY_PAN_STEP_PX, 0);
  await closeInspector(root);
  await panMap(-MAP_PAN_STEP_PX);
  await pillInput.fill('ask-shop');
  await pillInput.press('Enter');
  const reuseOption = page.getByRole('button', { name: /^Yes, reuse it/ });
  const askCard = root.locator('.bs-ask', { has: reuseOption });
  await askCard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await askCard.locator('.chat-card[data-card-type="question"] .chat-card-option').count(), 2, 'the board ask shows as Chat\'s question card with its options');
  assert.equal(await askCard.locator('.chat-card-heading').textContent(), BOARD_ASK_QUESTION, 'the card shows the whole question');
  assert.equal(await askCard.getByRole('button', { name: 'Send answer', exact: true }).isDisabled(), true, 'Send answer waits for typed text');
  const askBoxId = await askCard.getAttribute('data-ask-box-id');
  const askCardRect = await askCard.boundingBox();
  assert.ok(askBoxId && askCardRect, 'the ask card names its box and is on screen');
  const boxRects = await boxScreenRectsOf(page, root, steadyBoardId);
  const askBoxRect = boxRects.get(askBoxId);
  const ringCoverPx = 8;
  assert.ok(askBoxRect && Math.abs(askBoxRect.x - askCardRect.x) < ringCoverPx && Math.abs(askBoxRect.y - askCardRect.y) < ringCoverPx && Math.abs(askBoxRect.width - askCardRect.width) < ringCoverPx * 2 && Math.abs(askBoxRect.height - askCardRect.height) < ringCoverPx * 2, 'the ask card sits on its own box');
  const coveredBoxIds = [...boxRects].filter(([boxId, rect]) => boxId !== askBoxId && rect.x < askCardRect.x + askCardRect.width && askCardRect.x < rect.x + rect.width && rect.y < askCardRect.y + askCardRect.height && askCardRect.y < rect.y + rect.height).map(([boxId]) => boxId);
  assert.deepEqual(coveredBoxIds, [], 'the ask card covers no map box');
  await askCard.locator('.chat-card-option').first().click();
  await askCard.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-row-you[hidden]', { hasText: 'Yes, reuse it' }).first().waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-row-you:not([hidden])', { hasText: 'Yes, reuse it' }).count(), 0, 'a board answer adds no message to the Studio chat');
  assertSameBox(pillBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill after the ask resolves');
  await delay(MAP_GLIDE_SETTLE_MS);
  await panMap(MAP_PAN_STEP_PX);
  await clearAddress(page);

  await pillInput.fill('narrate');
  const sendButton = root.locator('.bs-pill .chat-composer-send');
  assert.equal(await sendButton.isEnabled(), true, 'Send turns on once the pill holds text');
  await pillInput.press('Enter');
  await root.locator('.bs-row-you', { hasText: 'narrate' }).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator('.bs-row-agent:not([hidden]) .bs-face').count() > 0, true, 'an agent chat line carries the agent face');
  await root.locator(WORKING_ORCHESTRATOR_MARK).first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await root.locator('.bs-log .chat-activity[data-phase="working"]').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.locator(ORCHESTRATOR_MARK).count(), 1, 'the main agent has exactly one mark');
  assert.equal(await root.locator('.bs-log', { hasText: 'npm test -- run-1' }).count(), 0, 'the Studio log shows replies, not tool calls');
  assert.equal(await sendButton.getAttribute('aria-label'), 'Send', 'Send keeps its label after a send');
  assertSameBox(pillBefore, await boxOf(page, '.board-session-view .bs-pill'), 'the pill');
  const fontSizeOf = (selector: string) => root.locator(selector).first().evaluate((element) => getComputedStyle(element).fontSize);
  assert.equal(await fontSizeOf('.bs-pill textarea.chat-composer-input'), await fontSizeOf('.bs-row-agent:not([hidden]) .bs-bubble'), 'the message bar types at the log bubbles\' size');
  const openLog = await boxOf(page, '.board-session-view .bs-log');
  assert.ok(Math.abs(openLog.x - pillBefore.x) <= LAYOUT_TOLERANCE_PX && Math.abs(openLog.width - pillBefore.width) <= LAYOUT_TOLERANCE_PX, `the message bar shares the open log's width and edges (bar ${pillBefore.x}+${pillBefore.width}, log ${openLog.x}+${openLog.width})`);
  assert.equal(await root.locator('.wb-island-board').isVisible(), false, 'Studio hides the board title island; the repo chip names the map');
  await root.locator('.wb-island-board .wb-status').evaluate((status: HTMLElement) => { status.hidden = false; status.textContent = 'Could not undo that change.'; });
  assert.equal(await root.locator('.wb-island-board .wb-status').isVisible(), true, 'a board error still shows in Studio');
  assert.equal(await root.locator('.wb-island-board .wb-board-title').isVisible(), false, 'the board title stays hidden while an error shows');
  await root.locator('.wb-island-board .wb-status').evaluate((status: HTMLElement) => { status.hidden = true; status.textContent = ''; });
  assert.equal(await root.locator('.wb-island-agent').isVisible(), false, 'Studio shows no pairing notice for its main agent');
  assert.equal(await root.locator('.bs-activity').count(), 0, 'the working status shows on the face only');


  const mapReply = await studioMapBoardIdOf(page, root);
  assert.ok(mapReply, 'the Studio map has a board');
  const repoRootStackPoint = await shownPointOfBoxWhere(page, root, mapReply, (element) => element.kind === 'box' && element.title === 'repo root' && element.lines.some((line) => line.text.includes('crossed wires')));
  await page.mouse.click(repoRootStackPoint.x, repoRootStackPoint.y);
  const changedRepoRootPoint = await shownPointOfBoxWhere(page, root, mapReply, (element) => element.kind === 'box' && element.title === 'repo root' && element.lines.some((line) => line.text.includes('imported by')));
  await page.mouse.move(changedRepoRootPoint.x, changedRepoRootPoint.y);
  const changedFile = root.locator('.bs-changes:not([hidden]) .bs-changes-row', { has: page.locator('.bs-changes-path', { hasText: 'src/payments/refund-policy.js' }) });
  await changedFile.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.match(String(await changedFile.locator('.bs-changes-counts').innerText()), /^\+\d+\s+-\d+$/, 'hovering a changed box lists each file with lines added and removed');
  await changedFile.locator('.bs-changes-path').click();
  const diffPanel = root.locator('.bs-diff-panel:not([hidden])');
  await diffPanel.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await diffPanel.locator('.bs-diff-title').textContent(), 'src/payments/refund-policy.js', 'clicking a changed file opens its diff in the side panel');
  await page.waitForFunction(() => (document.querySelector('.board-session-view .bs-diff-host')?.childElementCount ?? 0) > 0, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
  await diffPanel.locator('.bs-diff-body').click({ position: { x: 20, y: 20 } });
  await page.keyboard.press('Escape');
  await diffPanel.waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });

  await clickBoardBoxWhere(page, root, mapReply, (element) => element.kind === 'box' && element.title.startsWith('Map at'));
  assert.equal(await root.locator('.bs-pill-address').isHidden(), true, 'a box that is not a folder or file on the map takes no address');
  const barInput = root.locator(MESSAGE_BAR_SELECTOR);
  const barAddress = root.locator('.bs-pill-address-text');
  const repoRootAddress = root.locator('.bs-pill-address-text', { hasText: /^New branch on \S+ repo root$/ });
  const addressRepoRoot = async () => {
    const deadline = Date.now() + BOARD_SESSION_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const repoRootPoint = await shownPointOfBoxWhere(page, root, mapReply, (element) => element.kind === 'box' && element.title === 'repo root');
      await page.mouse.click(repoRootPoint.x, repoRootPoint.y);
      const isAddressed = await repoRootAddress.waitFor({ timeout: ADDRESS_SETTLE_MS }).then(() => true, () => false);
      if (isAddressed) return;
    }
    assert.fail('clicking the repo root box, after its stack opens, puts its address in the message bar');
  };
  await addressRepoRoot();
  assert.equal(await barInput.evaluate((input) => input === document.activeElement), true, 'clicking a box focuses the message bar');
  await barInput.press('Escape');
  await root.locator('.bs-pill-address').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await addressRepoRoot();
  assert.match(String(await barAddress.textContent()), /^New branch on /, 'a box address starts a new agent on it');
  await barInput.fill('work');
  await barInput.press('Enter');
  await root.locator('.bs-failure:not([hidden])', { hasText: 'already works on repo root' }).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.match(String(await barAddress.textContent()), /^New branch on \S+ repo root$/, 'a refused box address stays in the bar to retarget');

  const studioMainId = await orchestratorIdOf(root);
  await verifyStudioRailShowsNoSubagents(page, studioMainId);
  await verifyStudioChatOpensAtNewest(page);
  await verifyQueuedMessagesDeliveredOnceInOrder(page, studioMainId);
  const restartingInspector = await openOrchestratorInspector(root);
  await restartingInspector.locator('[data-action="board-session-agent-menu"]').click();
  await root.getByRole('menuitem', { name: 'Restart Orchestrator', exact: true }).click();
  const restartDialog = page.locator('.resume-dialog');
  await restartDialog.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await restartDialog.getByRole('option', { name: /^Fresh start/ }).click();
  await restartDialog.getByRole('button', { name: 'Restart', exact: true }).click();
  await restartDialog.waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  const inspectorHost = root.locator('.bs-inspector-host');
  await inspectorHost.evaluate((host) => {
    if (!(host instanceof HTMLElement)) return;
    host.dataset.seenPhases = '';
    new MutationObserver(() => { host.dataset.seenPhases += ` ${host.querySelector<HTMLElement>('.bs-inspector')?.dataset.phase ?? ''}`; }).observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase'] });
  });
  await page.getByRole('button', { name: 'Restart fresh', exact: true }).click();
  await page.getByRole('button', { name: 'Restart fresh', exact: true }).waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
  await pollFor('the Orchestrator inspector to show Starting while it restarts', BOARD_SESSION_TIMEOUT_MS, async () => /\bstarting\b/.test(await inspectorHost.getAttribute('data-seen-phases') ?? '') ? true : null);
  await closeInspector(root);
  await root.locator('.bs-pill-address').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
  await verifyShownPageOnMap(page);
  await verifyShowOnBoardFramesLatestMapChange(page);
  await verifyPrCardOnMap(page);
  await verifyBranchNewsTurnShowsNoReply(page, studioMainId);
  await verifyLocatedAndShellWorkLightsBoxes(page, root);
  await verifyBranchMarkFollowsNextBoxWhenItsBoxLeaves(page, root, projectDirectory);
  await verifyBoardAnswerLeavesSentMessageShown(page, root, studioMainId);
  await verifyMentionHeadingPerRepo(page, root, projectDirectory);
  await verifyFloodedHistoryTrimsAndRebuilds(page, root, studioMainId);
  await verifyClosedBranchReturnsAddressToMain(page, root);
  await verifyStalledAgentShowsFailureWithoutTerminal(root);
  await collectStudioSessionIds(root);
  assertNoStudioTerminalAttach('across model switch, branch, reload, restart, and stall');
  await page.locator('#tab-focus').click();
  await page.locator('.focus-view').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await root.isHidden(), true, 'the Studio tab hides when Focus opens');
  await page.locator('.focus-view button.session-row[data-id]').first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  assert.equal(await page.locator(`.focus-view button.session-row[data-id="${studioMainId}"]`).count(), 0, 'the Studio main stays out of Focus session rows');
  await verifyNoticesMoveNothingOnDesktop(page, root, projectDirectory);
}

const NOTICE_VIEWPORTS = [
  { name: 'desktop-800', width: 800, height: 600 },
  { name: 'desktop-1280', width: 1280, height: 720 },
  { name: 'desktop-1920', width: 1920, height: 1080 },
] as const;
const NOTICE_CHANGES_FILE_NAME = 'notice-shift.txt';
const NOTICE_DOCS_PATH = 'notice-shift.md';
export const TIP_NOTICE = '#star-notice';
const STAR_CLAIM_KEY = 'glimmervoid-notify-claim-star-hint-card';

declare global {
  interface Window { harnessTipSeenCount?: number; harnessStarClaimCounterInstalled?: boolean }
}

interface NoticeView {
  name: string;
  steadySelectors: readonly string[];
  open: () => Promise<void>;
  close: () => Promise<void>;
}

async function nextFrames(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
}

export async function steadyBoxesOf(page: Page, selectors: readonly string[]): Promise<Record<string, Box | null>> {
  await nextFrames(page);
  return page.evaluate((wanted) => Object.fromEntries(wanted.map((selector) => {
    const found = document.querySelector(selector);
    if (!found) return [selector, null];
    const { x, y, width, height } = found.getBoundingClientRect();
    return [selector, { x, y, width, height }];
  })), selectors);
}

export async function showOrdinaryNotice(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const actionStatusUrl = '/action-status.ts';
    const { reportHeaderError } = await import(actionStatusUrl);
    reportHeaderError({ source: 'Harness', message: 'an ordinary notice' });
  });
  await page.locator('#header-error-notice').waitFor({ state: 'visible', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function clickPastOpenDialog(page: Page, control: Locator): Promise<void> {
  if (await page.locator('.dialog-overlay').count() > 0) return control.dispatchEvent('click');
  return control.click();
}

export async function dismissOrdinaryNotice(page: Page): Promise<void> {
  await clickPastOpenDialog(page, page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss', exact: true }));
  await page.locator('#header-error-notice').waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
}

export async function showTipNoticeUnseen(page: Page): Promise<void> {
  await page.evaluate(async (starClaimKey) => {
    window.harnessTipSeenCount = 0;
    localStorage.removeItem(starClaimKey);
    if (!window.harnessStarClaimCounterInstalled) {
      window.harnessStarClaimCounterInstalled = true;
      const setItemBeforeHarness = Storage.prototype.setItem;
      Storage.prototype.setItem = function countStarClaim(key: string, value: string) {
        if (key === starClaimKey) window.harnessTipSeenCount = (window.harnessTipSeenCount ?? 0) + 1;
        setItemBeforeHarness.call(this, key, value);
      };
    }
    const bannersUrl = '/boot/banners.ts';
    const { showStarNotice } = await import(bannersUrl);
    showStarNotice();
  }, STAR_CLAIM_KEY);
  await page.locator(TIP_NOTICE).waitFor({ state: 'attached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

export async function showTipNotice(page: Page): Promise<void> {
  await showTipNoticeUnseen(page);
  await page.locator(TIP_NOTICE).waitFor({ state: 'visible', timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.waitForFunction(() => window.harnessTipSeenCount === 1, undefined, { timeout: BOARD_SESSION_TIMEOUT_MS });
}

export async function tipSeenCountOf(page: Page): Promise<number> {
  return page.evaluate(() => window.harnessTipSeenCount ?? 0);
}

export async function dismissTipNotice(page: Page): Promise<void> {
  await clickPastOpenDialog(page, page.locator(TIP_NOTICE).getByRole('button', { name: 'Dismiss', exact: true }));
  await page.locator(TIP_NOTICE).waitFor({ state: 'hidden', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function showTipAndOrdinaryNotice(page: Page): Promise<void> {
  await showTipNotice(page);
  await showOrdinaryNotice(page);
}

async function dismissTipAndOrdinaryNotice(page: Page): Promise<void> {
  await dismissOrdinaryNotice(page);
  await dismissTipNotice(page);
}

export async function assertNothingMovesWhile(page: Page, place: string, shownThing: string, steadySelectors: readonly string[], show: () => Promise<void>, dismiss: () => Promise<void>): Promise<void> {
  const before = await steadyBoxesOf(page, steadySelectors);
  await show();
  const during = await steadyBoxesOf(page, steadySelectors);
  await dismiss();
  const after = await steadyBoxesOf(page, steadySelectors);
  assert.deepEqual(during, before, `showing ${shownThing} moves nothing in ${place}`);
  assert.deepEqual(after, before, `dismissing ${shownThing} moves nothing in ${place}`);
}

async function assertTipStacksBelowOrdinaryNotice(page: Page, place: string): Promise<void> {
  await showTipAndOrdinaryNotice(page);
  const order = await page.evaluate((tipSelector) => [...document.querySelectorAll('.notice:not([hidden])')].map((notice) => notice.id).filter((id) => id === 'header-error-notice' || `#${id}` === tipSelector), TIP_NOTICE);
  assert.deepEqual(order, ['header-error-notice', TIP_NOTICE.slice(1)], `a tip sits below an error in the notice stack in ${place}`);
  await dismissTipAndOrdinaryNotice(page);
}

async function commitToFocusSessionWorktree(page: Page, projectDirectory: string): Promise<void> {
  await openFocusTerminal(page);
  const sessionId = await page.locator('#focus-pane-terminal .session-card').getAttribute('data-id');
  assert.ok(sessionId, 'a session is centered in Focus');
  const listing = await git(projectDirectory, ['worktree', 'list', '--porcelain']);
  const worktreePath = listing.split('\n\n').find((block) => block.includes(sessionId))?.split('\n')[0]?.slice('worktree '.length);
  assert.ok(worktreePath, `the Focus session ${sessionId} has a worktree`);
  await commitFile(worktreePath, NOTICE_CHANGES_FILE_NAME, 'a change the Changes page lists\n', 'test: a change for the notice shift check');
}

async function openFocusTerminal(page: Page): Promise<void> {
  await page.locator('#tab-focus').click();
  await page.locator('.focus-view').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  await page.locator('#focus-pane-terminal .xterm').first().waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function openFocusChanges(page: Page): Promise<void> {
  await openFocusTerminal(page);
  await page.locator('.session-page-bar').getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.review-reader').locator(`.review-reader-file[data-path="${NOTICE_CHANGES_FILE_NAME}"]`).waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function closeFocusChanges(page: Page): Promise<void> {
  await page.locator('.session-page-bar').getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.review-reader').waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function openDocs(page: Page): Promise<void> {
  await openFocusTerminal(page);
  await page.evaluate(async (docPath) => {
    const docEditorUrl = '/doc-editor/doc-editor.ts';
    const { openDocEditorOn } = await import(docEditorUrl);
    openDocEditorOn({
      key: 'notice-shift',
      docs: () => [{ path: docPath, name: docPath }],
      isSaveable: () => true,
      conflictText: '',
      unsaveableText: '',
      read: async () => ({ ok: true, text: '# Notice shift\n\nA document under the notice stack.\n', hash: 'notice-shift', format: 'markdown' }),
      save: async () => ({ ok: true, hash: 'notice-shift' }),
    });
  }, NOTICE_DOCS_PATH);
  await page.locator('.doc-editor').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
}

async function closeDocs(page: Page): Promise<void> {
  await page.locator('.doc-editor').getByRole('button', { name: 'Close', exact: true }).click();
  await page.locator('.doc-editor').waitFor({ state: 'detached', timeout: BOARD_SESSION_TIMEOUT_MS });
}

function noticeViews(page: Page, studioRoot: Locator): NoticeView[] {
  const doNothing = async () => {};
  return [
    { name: 'Focus terminal', steadySelectors: ['#app-body', '#focus-pane-terminal'], open: () => openFocusTerminal(page), close: doNothing },
    { name: 'Changes', steadySelectors: ['#app-body', '#focus-pane-terminal', '.review-reader'], open: () => openFocusChanges(page), close: () => closeFocusChanges(page) },
    { name: 'Docs', steadySelectors: ['#app-body', '.doc-editor'], open: () => openDocs(page), close: () => closeDocs(page) },
    {
      name: 'Studio',
      steadySelectors: ['#app-body', '.board-session-view .bs-dock-slot'],
      open: async () => {
        await page.locator('#tab-board-session').click();
        await studioRoot.locator('.bs-pill.chat-composer').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
      },
      close: doNothing,
    },
  ];
}

async function verifyNoticesMoveNothingOnDesktop(page: Page, studioRoot: Locator, changesProjectDirectory: string | null): Promise<void> {
  const originalViewport = page.viewportSize() ?? { width: 1280, height: 720 };
  if (changesProjectDirectory !== null) await commitToFocusSessionWorktree(page, changesProjectDirectory);
  const viewNamesForThisPass = changesProjectDirectory === null ? new Set(['Focus terminal', 'Docs', 'Studio']) : new Set(['Focus terminal', 'Changes', 'Studio']);
  const views = noticeViews(page, studioRoot).filter((view) => viewNamesForThisPass.has(view.name));
  const paneCount = await page.locator('.pane-header').count();
  try {
    for (const viewport of NOTICE_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      for (const view of views) {
        const place = `${view.name} at ${viewport.name} with ${paneCount} Focus pane(s)`;
        await view.open();
        await assertNothingMovesWhile(page, place, 'a tip notice', view.steadySelectors, () => showTipNotice(page), () => dismissTipNotice(page));
        await assertNothingMovesWhile(page, place, 'an ordinary notice', view.steadySelectors, () => showOrdinaryNotice(page), () => dismissOrdinaryNotice(page));
        await assertNothingMovesWhile(page, place, 'a tip and an error together', view.steadySelectors, () => showTipAndOrdinaryNotice(page), () => dismissTipAndOrdinaryNotice(page));
        await view.close();
      }
    }
    await assertTipStacksBelowOrdinaryNotice(page, 'Focus terminal');
  } finally {
    await page.setViewportSize(originalViewport);
    await page.locator('#tab-board-session').click();
    await studioRoot.locator('.bs-pill.chat-composer').waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  }
}

async function verifyStalledAgentShowsFailureWithoutTerminal(root: Locator): Promise<void> {
  const pillInput = root.locator(MESSAGE_BAR_SELECTOR);
  await pillInput.fill('stall-fail');
  await pillInput.press('Enter');
  await openOrchestratorInspector(root);
  const failedCard = root.locator('.bs-inspector[data-kind="orchestrator"][data-failed]');
  await failedCard.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const failureLine = failedCard.locator('.bs-inspector-failure:not([hidden])');
  await failureLine.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const failureText = (await failureLine.textContent())?.trim() ?? '';
  assert.ok(failureText.length > 0, 'a stalled Studio agent shows its failure in its inspector');
  assert.equal(/terminal/i.test(failureText), false, `Studio agent failure text never mentions a terminal (got ${JSON.stringify(failureText)})`);
  const failedQueueRow = root.locator('.bs-row-queued[data-state="failed"]').first();
  await failedQueueRow.waitFor({ timeout: BOARD_SESSION_TIMEOUT_MS });
  const queueStatusText = (await failedQueueRow.locator('.bs-queued-status').textContent())?.trim() ?? '';
  assert.ok(queueStatusText.length > 0, 'the Studio dock shows the failed message status');
  assert.equal(/terminal/i.test(queueStatusText), false, `Studio dock failure status never mentions a terminal (got ${JSON.stringify(queueStatusText)})`);
  assert.equal(await root.getByRole('button', { name: /terminal/i }).count(), 0, 'Studio offers no Open Terminal button when an agent stalls');
  assert.equal(await root.locator('.chat-card[data-card-type="live-terminal"], .chat-terminal-slot').count(), 0, 'Studio renders no live-terminal card or terminal slot when an agent stalls');
}
