import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { utils as workbookUtils, write as writeWorkbook } from '@stackline/xlsx';
import { z } from 'zod';
import type { Layout } from './cases-core.ts';
import { OPTIMISTIC_DOM_BUDGET_MS } from './continuity-budgets.ts';
import { commitFile, findSessionWorktree, pollFor } from './review-changes.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileAsync } from '../../server/child-process-safe.ts';
import { resolveFfmpegPath } from '../../server/runtime-paths.ts';
import { BOARD_SHEET_CAP_BYTES, Board, BoardMediaUploadReply, BoardReview, WHITEBOARD_ASSET_ROUTE, WHITEBOARD_LIMITS, boardMediaDrawnFilename, pointOfBox } from '../../shared/contracts/whiteboard.ts';
import type { Element, Op } from '../../shared/contracts/whiteboard.ts';
import { benchmarkBoard } from '../board-layout-cost.ts';
import { percentile } from '../load-cost/report-core.ts';
import { layoutBoard, storedRectsOfBoxes } from '../../shared/whiteboard-layout-core.ts';
import type { PlacedBox } from '../../shared/whiteboard-layout-core.ts';
import { inflated, pointsOfPath, unionOf } from '../../shared/whiteboard-route-core.ts';

const UNCOVERED_FILE_NAME = 'board-uncovered.txt';
const WORKTREE_TIMEOUT_MS = 15000;
const REVIEW_TIMEOUT_MS = 20000;
const BOARD_TIMEOUT_MS = 5000;
const BOARD_DOC_BOX_ID = 'abstract';
const BOARD_DOC_BOX_TITLE = 'docs/';
const WIDE_TABLE_DOC_BOX_ID = 'wide-table';
const SCREENPLAY_BOX_ID = 'pilot';
const PEN_MARKED_DOC_BOX_ID = 'pen-marked';
const PEN_MARKED_DOC = 'Make this {~~loud~>**loud**~~} and {--**cut**--} now.\n\n`{++literal++}`\n';
const SCREENPLAY_FILLER_SCENES = Array.from({ length: 6 }, (_, sceneIndex) => `INT. ROOM ${sceneIndex} - NIGHT\n\nThe wait goes on.\n\nSTEEL\nThirty years. Not one night off. Not one. And now you tell me it was for nothing. Say it again.\n\n`).join('');
const SCREENPLAY_DOC = `Title: Pilot\n\nEXT. PATIO - DAY #1#\n\nA gorgeous day.\n\nSTEEL\n(beer raised)\nTo retirement.\n\n[[cut the beer?]]\n\nCUT TO:\n\n${SCREENPLAY_FILLER_SCENES}`;
const WIDE_TABLE_CELL = 'Open docs-PR list up to 20x100, comments read per writer PR, `posthog/egress/github/README.md:44` and `VIDEO_EXPORT_TASK_QUEUE` stay readable';
const WIDE_TABLE_DOC = `# Findings\n\nProse keeps its reading width.\n\n| ${Array.from({ length: 8 }, (_, column) => `Column ${column}`).join(' | ')} |\n|${' --- |'.repeat(8)}\n| ${Array.from({ length: 8 }, () => WIDE_TABLE_CELL).join(' | ')} |\n`;
const BOARD_DOC_FIRST_DRAFT = '# Abstract\n\n<b>First draft.</b> **Bold**\n\nSee [the spec](https://example.com/spec) here.\n';
const BOARD_DOC_LINK_URL = 'https://example.com/spec';
const LINKED_DOC_BOX_ID = 'linked-doc';
const LINKED_DOC_PATH = 'docs/linked-card.md';
const LINKED_SHEET_BOX_ID = 'linked-sheet';
const WORKBOOK_BOX_ID = 'workbook';
const DECK_BOX_ID = 'deck';
const WIRED_DECK_BOX_ID = 'deck-next';
const DECK_FIXTURE_PATH = path.join(import.meta.dirname, '../../tests/fixtures/board-deck.pptx');
const LINKED_SHEET_PATH = 'docs/linked-sheet.csv';
const LINKED_SHEET_REPO_TEXT = 'team,q1\r\n"Platform, core",900\r\ninfra,1200\r\n"said ""hi""",3\r\n';
const SHEET_AT_CAP_HEADER = 'name,digits,letters\n';
const SHEET_AT_CAP_OPEN_BUDGET_MS = 3000;
const LINKED_BOARD_FOLDER = 'boards/harness-plan';

interface OpenBoard {
  page: Page;
  panel: Locator;
  boardId: string;
}

interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

type BoardElement = Element;

const BoardReply = z.object({ board: Board });
const ReviewReply = z.object({ review: BoardReview });
const CreatedReply = z.object({ summary: z.object({ id: z.string() }) });
export const AddedSessionReply = z.object({ sessionId: z.string() });
const CAMERA_TRANSFORM_PATTERN = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\) scale\(([\d.e-]+)\)/;

function titled(title: string): (element: BoardElement) => boolean {
  return (element) => 'title' in element && element.title === title;
}

export async function boardOf(open: OpenBoard): Promise<Board> {
  return BoardReply.parse(await controlReplyOf(open.page, 'whiteboard-get', { boardId: open.boardId })).board;
}

async function reviewOf(open: OpenBoard): Promise<BoardReview> {
  return ReviewReply.parse(await controlReplyOf(open.page, 'whiteboard-review', { boardId: open.boardId })).review;
}

export async function shownBoardOf(open: OpenBoard): Promise<Board> {
  const board = await boardOf(open);
  await pollFor(`board view catches up to version ${board.version}`, BOARD_TIMEOUT_MS, async () => {
    const shownVersion = Number(await open.panel.locator('.wb-board-meta').getAttribute('data-board-version') ?? -1);
    return shownVersion >= board.version ? true : null;
  });
  return board;
}

async function elementWhere(open: OpenBoard, label: string, isMatch: (element: BoardElement) => boolean): Promise<BoardElement> {
  const found = await pollFor(label, BOARD_TIMEOUT_MS, async () => [...(await boardOf(open)).elements.values()].find(isMatch) ?? null);
  await shownBoardOf(open);
  return found;
}

async function boardWithout(open: OpenBoard, label: string, isMatch: (element: BoardElement) => boolean): Promise<void> {
  await pollFor(label, BOARD_TIMEOUT_MS, async () => ([...(await boardOf(open)).elements.values()].some(isMatch) ? null : true));
  await shownBoardOf(open);
}

async function laidOutOf(open: OpenBoard, elementId: string) {
  const laidOut = layoutBoard(await shownBoardOf(open)).elements.find((element) => element.id === elementId);
  assert.ok(laidOut, `the board lays out ${elementId}`);
  return laidOut;
}

async function wirePathOf(open: OpenBoard, wireId: string): Promise<string> {
  const laidOut = await laidOutOf(open, wireId);
  assert.ok(laidOut.kind === 'wire');
  return laidOut.path;
}

async function screenRectOf(open: OpenBoard, elementId: string): Promise<ScreenRect> {
  const laidOut = await laidOutOf(open, elementId);
  assert.ok(laidOut.kind !== 'wire', `${elementId} is drawn as a rect`);
  return screenRectOn(await cameraOf(open), laidOut);
}

interface Camera {
  left: number;
  top: number;
  translateX: number;
  translateY: number;
  scale: number;
}

export function screenRectOn(camera: Camera, rect: ScreenRect): ScreenRect {
  return { x: camera.left + camera.translateX + rect.x * camera.scale, y: camera.top + camera.translateY + rect.y * camera.scale, width: rect.width * camera.scale, height: rect.height * camera.scale };
}

export async function cameraOf(open: OpenBoard): Promise<Camera> {
  const placement = await open.panel.locator('.wb-viewport').evaluate((viewport) => {
    const viewportRect = viewport.getBoundingClientRect();
    const world = viewport.querySelector('.wb-world');
    return { left: viewportRect.left + viewport.clientLeft, top: viewportRect.top + viewport.clientTop, transform: world instanceof HTMLElement ? world.style.transform : '' };
  });
  const camera = CAMERA_TRANSFORM_PATTERN.exec(placement.transform);
  assert.ok(camera, `the board camera is readable from ${placement.transform}`);
  return { left: placement.left, top: placement.top, translateX: Number(camera[1]), translateY: Number(camera[2]), scale: Number(camera[3]) };
}

export function centerOf(rect: ScreenRect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function clickElement(open: OpenBoard, elementId: string): Promise<void> {
  const center = centerOf(await screenRectOf(open, elementId));
  await open.page.mouse.click(center.x, center.y);
}

async function boardBoxCenterWhere(page: Page, panel: Locator, boardId: string, isMatch: (element: BoardElement) => boolean): Promise<{ found: BoardElement; center: { x: number; y: number } }> {
  const open: OpenBoard = { page, panel, boardId };
  const { found, laidOut } = await pollFor('a matching board box laid out as a rect', BOARD_TIMEOUT_MS, async () => {
    const board = await boardOf(open);
    const shownVersionText = await open.panel.locator('.wb-board-meta').first().getAttribute('data-board-version').catch(() => null);
    if (shownVersionText === null || Number(shownVersionText) !== board.version) return null;
    const matched = [...board.elements.values()].find(isMatch);
    if (matched === undefined) return null;
    const matchedLayout = layoutBoard(board).elements.find((element) => element.id === matched.id);
    if (matchedLayout === undefined || matchedLayout.kind === 'wire') return null;
    return { found: matched, laidOut: matchedLayout };
  });
  return { found, center: centerOf(screenRectOn(await cameraOf(open), laidOut)) };
}

export async function boardElementsOf(page: Page, panel: Locator, boardId: string): Promise<BoardElement[]> {
  return [...(await boardOf({ page, panel, boardId })).elements.values()];
}

export async function boxBoardRectsOf(page: Page, panel: Locator, boardId: string): Promise<Map<string, ScreenRect>> {
  const laidOutRects = layoutBoard(await boardOf({ page, panel, boardId })).elements.flatMap((element) => (element.kind === 'box' ? [[element.id, { x: element.x, y: element.y, width: element.width, height: element.height }] as const] : []));
  return new Map(laidOutRects);
}

export async function boxScreenRectsOf(page: Page, panel: Locator, boardId: string): Promise<Map<string, ScreenRect>> {
  const open: OpenBoard = { page, panel, boardId };
  const camera = await cameraOf(open);
  const laidOutRects = layoutBoard(await boardOf(open)).elements.flatMap((element) => (element.kind === 'box' ? [[element.id, screenRectOn(camera, element)] as const] : []));
  return new Map(laidOutRects);
}

export async function clickBoardBoxWhere(page: Page, panel: Locator, boardId: string, isMatch: (element: BoardElement) => boolean): Promise<BoardElement> {
  const { found, center } = await boardBoxCenterWhere(page, panel, boardId, isMatch);
  await page.mouse.click(center.x, center.y);
  return found;
}

export async function hoverBoardBoxWhere(page: Page, panel: Locator, boardId: string, isMatch: (element: BoardElement) => boolean): Promise<BoardElement> {
  const { found, center } = await boardBoxCenterWhere(page, panel, boardId, isMatch);
  await page.mouse.move(center.x, center.y);
  return found;
}

async function cursorAt(open: OpenBoard, point: { x: number; y: number }): Promise<string> {
  await open.page.mouse.move(point.x, point.y);
  return open.panel.locator('.wb-viewport').evaluate((viewport) => (viewport instanceof HTMLElement ? viewport.style.cursor : ''));
}

async function isMoreOpenIn(inspect: Locator): Promise<boolean> {
  return inspect.locator('details[data-disclosure="more"]').evaluate((details) => details instanceof HTMLDetailsElement && details.open);
}

async function openMoreIn(inspect: Locator): Promise<void> {
  if (await isMoreOpenIn(inspect)) return;
  await inspect.locator('details[data-disclosure="more"] > summary').click();
}

async function closeMoreIn(inspect: Locator): Promise<void> {
  if (!(await isMoreOpenIn(inspect))) return;
  await inspect.locator('details[data-disclosure="more"] > summary').click();
}

function activeToolOf(panel: Locator): Promise<string | null> {
  return panel.locator('.wb-viewport').getAttribute('data-tool');
}

async function pickToolByKey(open: OpenBoard, key: string): Promise<void> {
  await open.panel.locator('.wb-viewport').focus();
  await open.page.keyboard.press(key);
}

async function addPlanStep(open: OpenBoard, offset: { x: number; y: number }, title: string): Promise<BoardElement> {
  await pickToolByKey(open, 's');
  const box = await placeBoxWithTool(open, offset, title);
  const inspect = open.panel.locator('.wb-inspect');
  await openMoreIn(inspect);
  await inspect.getByRole('combobox', { name: 'Step', exact: true }).selectOption('planned');
  return elementWhere(open, `${title} as a planned step`, (element) => element.id === box.id && element.kind === 'box' && element.step?.status === 'planned');
}

async function verifyDragPlacement(open: OpenBoard): Promise<void> {
  const { page, panel } = open;
  const viewport = panel.locator('.wb-viewport');
  const canvasBox = await panel.locator('.wb-canvas').boundingBox();
  assert.ok(canvasBox);
  await viewport.focus();
  await page.keyboard.press('s');
  const dragStart = { x: canvasBox.x + 60, y: canvasBox.y + 560 };
  await page.mouse.move(dragStart.x, dragStart.y);
  await page.mouse.down();
  await page.mouse.move(dragStart.x + 360, dragStart.y + 140, { steps: 6 });
  await page.mouse.up();
  await page.getByRole('textbox', { name: 'Box title', exact: true }).fill('Dragged out');
  await page.keyboard.press('Enter');
  const { scale } = await cameraOf(open);
  const draggedOut = await elementWhere(open, 'a note dragged out to size', titled('Dragged out'));
  assert.ok(draggedOut.kind === 'box' && draggedOut.shape === 'note', 'the note tool drags out a note');
  assert.ok(Math.abs((draggedOut.width ?? 0) - 360 / scale) <= 2 && Math.abs((draggedOut.height ?? 0) - 140 / scale) <= 2, `the dragged note takes the dragged size, got ${draggedOut.width} by ${draggedOut.height} at scale ${scale}`);
  const emptySpot = { x: canvasBox.x + 60, y: canvasBox.y + 760 };
  const elementCountBefore = [...(await boardOf(open)).elements.values()].length;
  await page.mouse.dblclick(emptySpot.x, emptySpot.y);
  await page.waitForTimeout(300);
  assert.equal([...(await boardOf(open)).elements.values()].length, elementCountBefore, 'double-clicking empty canvas places nothing');
  await selectBoxes(open, [draggedOut.id]);
  await page.keyboard.press('Delete');
  await boardWithout(open, 'Delete removes the dragged note', (element) => element.id === draggedOut.id);
}

export async function clipboardEventText(page: Page, eventType: 'copy' | 'cut' | 'paste', pastedText = ''): Promise<string> {
  return page.evaluate(({ type, text }) => {
    const clipboardData = new DataTransfer();
    if (text) clipboardData.setData('text/plain', text);
    (document.activeElement ?? document.body).dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }));
    return clipboardData.getData('text/plain');
  }, { type: eventType, text: pastedText });
}

async function verifyClipboard(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const viewport = panel.locator('.wb-viewport');
  const canvasBox = await panel.locator('.wb-canvas').boundingBox();
  assert.ok(canvasBox);
  await viewport.focus();
  await page.keyboard.press('s');
  const clipFrom = await placeBoxWithTool(open, { x: 60, y: 560 }, 'Clip from');
  await page.keyboard.press('s');
  const clipTo = await placeBoxWithTool(open, { x: 360, y: 560 }, 'Clip to');
  await page.keyboard.press('s');
  const clipOutsider = await placeBoxWithTool(open, { x: 60, y: 760 }, 'Clip outsider');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    { op: 'add', element: { kind: 'wire', id: 'clip-inside', from: clipFrom.id, to: clipTo.id, label: 'travels' } },
    { op: 'add', element: { kind: 'wire', id: 'clip-outside', from: clipOutsider.id, to: clipFrom.id } },
  ] });
  await elementWhere(open, 'the clipboard wires land', (element) => element.id === 'clip-outside');
  const titledCount = async (title: string) => [...(await boardOf(open)).elements.values()].filter(titled(title)).length;
  const countIs = (title: string, expected: number) => pollFor(`${expected} boxes titled ${title}`, BOARD_TIMEOUT_MS, async () => ((await titledCount(title)) === expected ? true : null));
  await selectBoxes(open, [clipFrom.id, clipTo.id]);
  const copied = await clipboardEventText(page, 'copy');
  const copiedKinds = (JSON.parse(copied) as { elements: { kind: string }[] }).elements.map((element) => element.kind).sort().join(',');
  assert.equal(copiedKinds, 'box,box,wire', 'Ctrl+C copies the two boxes and only the wire with both ends selected');
  await page.mouse.move(canvasBox.x + 200, canvasBox.y + 900);
  await clipboardEventText(page, 'paste', copied);
  await countIs('Clip from', 2);
  const pastedWire = await elementWhere(open, 'the pasted wire joins the pasted boxes', (element) => element.kind === 'wire' && element.label === 'travels' && element.id !== 'clip-inside');
  assert.ok(pastedWire.kind === 'wire' && pastedWire.from !== clipFrom.id && pastedWire.to !== clipTo.id, 'the pasted wire runs between the fresh copies');
  await page.keyboard.press('ControlOrMeta+d');
  await countIs('Clip from', 3);
  await page.keyboard.press('ControlOrMeta+z');
  await countIs('Clip from', 2);
  await page.keyboard.press('ControlOrMeta+z');
  await countIs('Clip from', 1);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await countIs('Clip from', 2);
  await page.keyboard.press('ControlOrMeta+z');
  await countIs('Clip from', 1);
  const outsiderCenter = centerOf(await screenRectOf(open, clipOutsider.id));
  await page.mouse.move(outsiderCenter.x, outsiderCenter.y);
  await page.keyboard.down('Alt');
  await page.mouse.down();
  await page.mouse.move(outsiderCenter.x + 260, outsiderCenter.y + 40, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await countIs('Clip outsider', 2);
  const outsiderAfter = (await boardOf(open)).elements.get(clipOutsider.id);
  assert.ok(outsiderAfter?.kind === 'box' && clipOutsider.kind === 'box' && JSON.stringify(outsiderAfter.place) === JSON.stringify(clipOutsider.place), 'Alt-drag leaves the original where it was');
  await viewport.focus();
  await page.mouse.move(canvasBox.x + 200, canvasBox.y + 1000);
  await clipboardEventText(page, 'paste', 'Pasted words\nand a second line');
  const pastedText = await elementWhere(open, 'pasted text becomes a text box', titled('Pasted words'));
  assert.ok(pastedText.kind === 'box' && pastedText.borderless === true && pastedText.lines.map((line) => line.text).join('|') === 'and a second line', 'pasted text keeps one line per pasted line in a text box');
  await clipboardEventText(page, 'paste', 'https://example.com/a/pasted/link');
  const pastedLink = await elementWhere(open, 'a pasted URL becomes a box titled with it', titled('https://example.com/a/pasted/link'));
  assert.ok(pastedLink.kind === 'box' && pastedLink.borderless !== true, 'a pasted URL is a plain box');
  const stackPlace = clipOutsider.kind === 'box' ? pointOfBox(clipOutsider) : null;
  assert.ok(stackPlace, 'the outsider box has a point');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    { op: 'add', element: { kind: 'box', id: 'clip-stack-top', title: 'Clip stack top', place: { at: { x: stackPlace.x, y: stackPlace.y + 400 } } } },
    { op: 'add', element: { kind: 'box', id: 'clip-stack-hidden', title: 'Clip hidden', place: { at: { x: stackPlace.x, y: stackPlace.y + 400 } } } },
    { op: 'add', element: { kind: 'frame', id: 'clip-stack', title: 'Clip stack', contains: ['clip-stack-top', 'clip-stack-hidden'], collapsed: true } },
  ] });
  await elementWhere(open, 'the collapsed clipboard stack lands', (element) => element.id === 'clip-stack');
  await viewport.focus();
  await page.keyboard.press('ControlOrMeta+a');
  const copiedAll = await clipboardEventText(page, 'copy');
  assert.equal(copiedAll, '', 'copying a gathered stack whose cards are not loaded copies nothing rather than part of it');
  await panel.getByText('Open the gathered stack first', { exact: false }).waitFor();
  await page.keyboard.press('Escape');
  const boxCountBefore = [...(await boardOf(open)).elements.values()].length;
  const foreignPayload = JSON.stringify({ type: 'glimmervoid/board-elements', version: 1, area: { x: 0, y: 0, width: 10, height: 10 }, elements: [{ kind: 'wire', id: 'w1', from: 'clip-stack-top', to: 'clip-stack-hidden' }] });
  await clipboardEventText(page, 'paste', foreignPayload);
  await panel.getByText('Could not paste', { exact: false }).waitFor();
  assert.equal([...(await boardOf(open)).elements.values()].length, boxCountBefore, 'a clipboard naming boxes it does not carry pastes nothing, not even a text box');
  await selectBoxes(open, [clipFrom.id, clipTo.id]);
  const cut = await clipboardEventText(page, 'cut');
  assert.ok(cut.includes('Clip from'), 'Ctrl+X puts the boxes on the clipboard');
  await boardWithout(open, 'Ctrl+X removes the cut boxes', (element) => element.id === clipFrom.id || element.id === clipTo.id);
  const leftoverIds = [...(await boardOf(open)).elements.values()].filter((element) => ['Clip outsider', 'Clip stack top', 'Clip hidden', 'Pasted words', 'https://example.com/a/pasted/link'].some((title) => titled(title)(element))).map((element) => element.id);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: leftoverIds.map((elementId) => ({ op: 'remove', id: elementId })) });
  await boardWithout(open, 'the clipboard check cleans up', (element) => leftoverIds.includes(element.id));
}

async function verifyFrameDrag(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  const left = await placeBoxWithTool(open, { x: 80, y: 600 }, 'Framed left');
  await page.keyboard.press('s');
  const right = await placeBoxWithTool(open, { x: 420, y: 600 }, 'Framed right');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'frame', id: 'drag-frame', title: 'Drag frame', contains: [left.id, right.id] } }] });
  await elementWhere(open, 'the frame lands', (element) => element.id === 'drag-frame');
  const placesBefore = [left, right].map((box) => (box.kind === 'box' ? pointOfBox(box) : null));
  const frameRect = await screenRectOf(open, 'drag-frame');
  const scale = (await cameraOf(open)).scale;
  const grab = { x: frameRect.x + 8, y: frameRect.y + 8 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.keyboard.down('Control');
  await page.mouse.move(grab.x + 60, grab.y + 40, { steps: 4 });
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'frame-drag-bystander', title: 'Bystander', place: { at: { x: -2000, y: -2000 } } } }] });
  await elementWhere(open, 'an agent edits the board mid frame drag', (element) => element.id === 'frame-drag-bystander');
  await page.mouse.move(grab.x + 120, grab.y + 80, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up('Control');
  const shifted = { x: Math.round(120 / scale), y: Math.round(80 / scale) };
  for (const [index, box] of [left, right].entries()) {
    const before = placesBefore[index];
    assert.ok(before, `${box.id} has a point`);
    await elementWhere(open, `dragging the frame moves ${box.id} with it`, (element) => {
      const after = element.id === box.id && element.kind === 'box' ? pointOfBox(element) : null;
      return after !== null && Math.abs(after.x - before.x - shifted.x) <= 2 && Math.abs(after.y - before.y - shifted.y) <= 2;
    });
  }
  const frame = await elementWhere(open, 'the dragged frame keeps both boxes', (element) => element.id === 'drag-frame');
  assert.ok(frame.kind === 'frame' && frame.contains.length === 2, 'a dragged frame keeps every box it held');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: 'drag-frame' }, { op: 'remove', id: left.id }, { op: 'remove', id: right.id }, { op: 'remove', id: 'frame-drag-bystander' }] });
  await boardWithout(open, 'the frame drag check cleans up', (element) => [left.id, right.id, 'drag-frame', 'frame-drag-bystander'].includes(element.id));
}

async function verifyCardLinks(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const linkUrl = 'https://github.com/PostHog/posthog.com/pull/23127';
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  const card = await placeBoxWithTool(open, { x: 80, y: 600 }, 'Linked card');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: card.id, fields: { lines: [{ text: 'State merged', muted: false, style: 'text', key: null }, { text: linkUrl, muted: false, style: 'code', key: null }] } }] });
  await elementWhere(open, 'the card takes its link line', (element) => element.id === card.id && element.kind === 'box' && element.lines.length === 2);
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  const cardRect = await screenRectOf(open, card.id);
  const probeX = cardRect.x + cardRect.width * 0.2;
  let linkPoint: { x: number; y: number } | null = null;
  for (let probeY = cardRect.y + 4; probeY < cardRect.y + cardRect.height && !linkPoint; probeY += 3) {
    if (await cursorAt(open, { x: probeX, y: probeY }) === 'pointer') linkPoint = { x: probeX, y: probeY };
  }
  assert.ok(linkPoint, 'a URL in a card line shows the pointer cursor');
  await page.mouse.move(linkPoint.x, linkPoint.y + 1);
  const popup = panel.locator('.wb-link-popup');
  await popup.waitFor({ state: 'visible' });
  assert.equal((await popup.locator('.terminal-link-popup-url').textContent())?.trim(), linkUrl, 'hovering a card URL shows where it goes');
  assert.equal(await popup.getByRole('button', { name: 'Copy link', exact: true }).count(), 1, 'the link popup offers Copy link');
  await page.evaluate(() => {
    const openedUrls: string[] = [];
    Reflect.set(window, '__openedCardUrls', openedUrls);
    window.open = (url) => {
      openedUrls.push(String(url));
      return null;
    };
  });
  await page.route('**/open-external', async (route) => {
    const requested: unknown = JSON.parse(route.request().postData() ?? '{}');
    await page.evaluate((url) => (Reflect.get(window, '__openedCardUrls') as string[]).push(url), String(Reflect.get(requested as object, 'url')));
    await route.fulfill({ status: 200, body: '{}' });
  });
  await page.mouse.click(linkPoint.x, linkPoint.y);
  await page.waitForFunction((url) => (Reflect.get(window, '__openedCardUrls') as string[]).includes(url), linkUrl);
  await page.unroute('**/open-external');
  assert.equal(await popup.isVisible(), false, 'pressing a link closes its popup');
  assert.equal(await panel.locator('.wb-inspect').isVisible(), false, 'clicking a card URL opens it without selecting the card');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: card.id }] });
  await boardWithout(open, 'the card link check cleans up', (element) => element.id === card.id);
}

async function verifySnapping(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  const anchor = await placeBoxWithTool(open, { x: 60, y: 560 }, 'Snap anchor');
  await page.keyboard.press('s');
  const mover = await placeBoxWithTool(open, { x: 420, y: 760 }, 'Snap mover');
  const dragMoverLeftTo = async (screenX: number, holdsControl: boolean) => {
    const moverRect = await screenRectOf(open, mover.id);
    const grab = { x: moverRect.x + 30, y: moverRect.y + moverRect.height / 2 };
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    if (holdsControl) await page.keyboard.down('Control');
    await page.mouse.move(screenX + 30, grab.y + 50, { steps: 8 });
    const guideCount = await panel.locator('.wb-snap-guide').count();
    await page.mouse.up();
    if (holdsControl) await page.keyboard.up('Control');
    return guideCount;
  };
  const anchorRect = await screenRectOf(open, anchor.id);
  const guidesWhileDragging = await dragMoverLeftTo(anchorRect.x + 4, false);
  assert.ok(guidesWhileDragging > 0, 'a guide line shows while a box lines up with another');
  await pollFor('the dragged box snaps its left edge onto the other box', BOARD_TIMEOUT_MS, async () => (Math.abs((await screenRectOf(open, mover.id)).x - anchorRect.x) < 0.5 ? true : null));
  assert.equal(await panel.locator('.wb-snap-guide').count(), 0, 'the guide goes away on drop');
  const moverBefore = await screenRectOf(open, mover.id);
  await dragMoverLeftTo(moverBefore.x + 4, true);
  await pollFor('holding Ctrl moves the box freely', BOARD_TIMEOUT_MS, async () => (Math.abs((await screenRectOf(open, mover.id)).x - (moverBefore.x + 4)) < 2 ? true : null));
  const moverResting = await screenRectOf(open, mover.id);
  const anchorPlace = anchor.kind === 'box' ? pointOfBox(anchor) : null;
  assert.ok(anchorPlace, 'the anchor box has a point');
  const grab = { x: moverResting.x + 30, y: moverResting.y + moverResting.height / 2 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(anchorRect.x + 34, grab.y - 40, { steps: 4 });
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: anchor.id, fields: { place: { at: { x: anchorPlace.x - 300, y: anchorPlace.y } } } }] });
  await elementWhere(open, 'an agent moves the anchor mid-drag', (element) => element.id === anchor.id && element.kind === 'box' && pointOfBox(element)?.x === anchorPlace.x - 300);
  await page.mouse.move(anchorRect.x + 34, grab.y - 60, { steps: 4 });
  await page.mouse.up();
  await pollFor('a box no longer snaps to where a moved box used to be', BOARD_TIMEOUT_MS, async () => (Math.abs((await screenRectOf(open, mover.id)).x - (anchorRect.x + 4)) < 2 ? true : null));
  assert.equal(await panel.locator('.wb-snap-guide').count(), 0, 'no guide is left behind');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: anchor.id }, { op: 'remove', id: mover.id }] });
  await boardWithout(open, 'the snapping check cleans up', (element) => element.id === anchor.id || element.id === mover.id);
}

async function placeBoxWithTool(open: OpenBoard, offset: { x: number; y: number }, title: string): Promise<BoardElement> {
  const canvasBox = await open.panel.locator('.wb-canvas').boundingBox();
  assert.ok(canvasBox);
  await open.page.mouse.click(canvasBox.x + offset.x, canvasBox.y + offset.y);
  const titleInput = open.page.getByRole('textbox', { name: 'Box title', exact: true });
  await titleInput.fill(title);
  await open.page.keyboard.press('Enter');
  return elementWhere(open, `a box titled ${title}`, titled(title));
}

async function boxOrderOf(open: OpenBoard, boxIds: readonly string[]): Promise<string[]> {
  return [...(await boardOf(open)).elements.keys()].filter((elementId) => boxIds.includes(elementId));
}

async function chooseFromContextMenu(open: OpenBoard, at: { x: number; y: number }, label: string): Promise<void> {
  const { page, panel } = open;
  await page.mouse.click(at.x, at.y, { button: 'right' });
  const menu = panel.getByRole('menu', { name: 'Board actions' });
  await menu.waitFor();
  await menu.getByRole('menuitem', { name: label }).click();
  await menu.waitFor({ state: 'hidden' });
}

async function verifyKeyboardContextMenu(open: OpenBoard, menu: Locator): Promise<void> {
  await open.panel.locator('.wb-viewport').focus();
  await open.page.keyboard.press('Shift+F10');
  await menu.getByRole('menuitem', { name: 'Select all' }).waitFor();
  assert.ok(await menu.getByRole('menuitem', { name: 'Paste' }).evaluate((item) => item === document.activeElement), 'the keyboard menu focuses its first item');
  await open.page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
}

async function verifyContextMenu(open: OpenBoard, anchorBoxId: string): Promise<void> {
  const { page, panel, boardId } = open;
  const anchorBox = (await boardOf(open)).elements.get(anchorBoxId);
  const anchorPoint = anchorBox?.kind === 'box' ? pointOfBox(anchorBox) : null;
  assert.ok(anchorPoint, 'the anchor box has a point');
  const boxAt = (id: string, x: number, y: number) => ({ op: 'add', element: { kind: 'box', id, title: id, place: { at: { x: anchorPoint.x + x, y: anchorPoint.y + y } } } });
  const boxIds = ['menu-first', 'menu-second', 'menu-third'] as const;
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [boxAt('menu-first', 0, 120), boxAt('menu-second', 60, 180), boxAt('menu-third', 120, 240)] });
  await elementWhere(open, 'the menu boxes are on the board', (element) => element.id === 'menu-third');
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  const firstRect = await screenRectOf(open, 'menu-first');
  await page.mouse.click(firstRect.x + firstRect.width / 2, firstRect.y - 40, { button: 'right' });
  const menu = panel.getByRole('menu', { name: 'Board actions' });
  await menu.getByRole('menuitem', { name: 'Select all' }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: 'Bring to front' }).count(), 0, 'the empty canvas menu offers no stacking');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  if (process.platform !== 'darwin') await verifyKeyboardContextMenu(open, menu);
  await selectBoxes(open, ['menu-first', 'menu-second', 'menu-third']);
  const secondCenter = centerOf(await screenRectOf(open, 'menu-second'));
  await page.mouse.click(secondCenter.x, secondCenter.y, { button: 'right' });
  await menu.getByRole('menuitem', { name: 'Frame' }).waitFor();
  assert.equal(await menu.getByRole('menuitem', { name: 'Align left' }).count(), 0, 'the selection menu offers no align actions');
  assert.equal(await menu.getByRole('menuitem', { name: 'Distribute horizontally' }).count(), 0, 'the selection menu offers no distribute actions');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  const orderBefore = await boxOrderOf(open, boxIds);
  assert.deepEqual(orderBefore, [...boxIds]);
  await clickElement(open, 'menu-first');
  await chooseFromContextMenu(open, centerOf(await screenRectOf(open, 'menu-first')), 'Bring to front');
  await pollFor('Bring to front stacks the box above the others', BOARD_TIMEOUT_MS, async () => ((await boxOrderOf(open, boxIds)).at(-1) === 'menu-first' ? true : null));
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Control+BracketLeft');
  await pollFor('Ctrl+[ sends the box one step back', BOARD_TIMEOUT_MS, async () => (JSON.stringify(await boxOrderOf(open, boxIds)) === JSON.stringify(['menu-second', 'menu-first', 'menu-third']) ? true : null));
  await page.keyboard.press('Control+Shift+BracketLeft');
  await pollFor('Ctrl+Shift+[ sends the box to the back', BOARD_TIMEOUT_MS, async () => (JSON.stringify(await boxOrderOf(open, boxIds)) === JSON.stringify(orderBefore) ? true : null));
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await pollFor('undo restores the stacking order before the send to back', BOARD_TIMEOUT_MS, async () => (JSON.stringify(await boxOrderOf(open, boxIds)) === JSON.stringify(['menu-second', 'menu-first', 'menu-third']) ? true : null));
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await pollFor('redo sends the box to the back again', BOARD_TIMEOUT_MS, async () => (JSON.stringify(await boxOrderOf(open, boxIds)) === JSON.stringify(orderBefore) ? true : null));
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: boxIds.map((id) => ({ op: 'remove', id })) });
  await boardWithout(open, 'the menu boxes are gone', (element) => element.id === 'menu-first');
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
}

async function verifyEraser(open: OpenBoard, anchorBoxId: string): Promise<void> {
  const { page, panel, boardId } = open;
  const viewport = panel.locator('.wb-viewport');
  const anchorBox = (await boardOf(open)).elements.get(anchorBoxId);
  const anchorPoint = anchorBox?.kind === 'box' ? pointOfBox(anchorBox) : null;
  assert.ok(anchorPoint, 'the anchor box has a point');
  const boxAt = (id: string, y: number) => ({ op: 'add', element: { kind: 'box', id, title: id, place: { at: { x: anchorPoint.x, y: anchorPoint.y + y } } } });
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    boxAt('erase-top', 140), boxAt('erase-bottom', 340), boxAt('erase-bystander', 540),
    { op: 'add', element: { kind: 'wire', id: 'erase-wire', from: 'erase-top', to: 'erase-bottom' } },
  ] });
  await elementWhere(open, 'the eraser targets are on the board', (element) => element.id === 'erase-wire');
  const bottomRect = await screenRectOf(open, 'erase-bottom');
  const topRect = await screenRectOf(open, 'erase-top');
  await viewport.focus();
  await page.keyboard.press('e');
  assert.equal(await viewport.getAttribute('data-tool'), 'eraser', 'the E key picks the eraser');
  const sweepX = topRect.x + topRect.width / 2;
  await page.mouse.move(sweepX, topRect.y + topRect.height / 2);
  await page.mouse.down();
  await page.mouse.move(sweepX, bottomRect.y + bottomRect.height / 2, { steps: 12 });
  await page.mouse.up();
  await boardWithout(open, 'one eraser sweep removes every element it crosses', (element) => ['erase-top', 'erase-bottom', 'erase-wire'].includes(element.id));
  assert.ok((await boardOf(open)).elements.get('erase-bystander'), 'the eraser leaves what it never crossed');
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await pollFor('one undo brings back everything one sweep erased', BOARD_TIMEOUT_MS, async () => {
    const restored = (await boardOf(open)).elements;
    return ['erase-top', 'erase-bottom', 'erase-wire'].every((elementId) => restored.get(elementId)) ? true : null;
  });
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await boardWithout(open, 'one redo removes everything the eraser sweep erased again', (element) => ['erase-top', 'erase-bottom', 'erase-wire'].includes(element.id));
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: 'erase-bystander' }] });
  await boardWithout(open, 'the eraser targets are gone', (element) => element.id === 'erase-top' || element.id === 'erase-bystander');
  await viewport.focus();
  await page.keyboard.press('v');
}

async function screenPointOf(open: OpenBoard, point: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const onScreen = screenRectOn(await cameraOf(open), { x: point.x, y: point.y, width: 0, height: 0 });
  return { x: onScreen.x, y: onScreen.y };
}

async function dragOnScreen(open: OpenBoard, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await open.page.mouse.move(from.x, from.y);
  await open.page.mouse.down();
  await open.page.mouse.move(to.x, to.y, { steps: 8 });
  await open.page.mouse.up();
}

async function wireEndsOnScreen(open: OpenBoard, wireId: string): Promise<{ start: { x: number; y: number }; end: { x: number; y: number }; firstLegMiddle: { x: number; y: number } }> {
  const laidOut = await laidOutOf(open, wireId);
  assert.ok(laidOut.kind === 'wire', `${wireId} is a wire`);
  const [first, second] = pointsOfPath(laidOut.path);
  assert.ok(first && second, `${wireId} has a first leg`);
  return { start: await screenPointOf(open, laidOut.start), end: await screenPointOf(open, laidOut.end), firstLegMiddle: await screenPointOf(open, { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }) };
}

async function verifyRemovedAuthoringEdits(open: OpenBoard, anchorBoxId: string): Promise<void> {
  const { page, panel, boardId } = open;
  const viewport = panel.locator('.wb-viewport');
  const anchorBox = (await boardOf(open)).elements.get(anchorBoxId);
  const anchorPoint = anchorBox?.kind === 'box' ? pointOfBox(anchorBox) : null;
  assert.ok(anchorPoint, 'the anchor box has a point');
  const boxId = 'agent-authored-box';
  const targetId = 'agent-authored-target';
  const wireId = 'agent-authored-wire';
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    { op: 'add', element: { kind: 'box', id: boxId, title: 'Agent box', width: 260, angle: 15, lines: [{ text: 'first line' }], place: { at: { x: anchorPoint.x, y: anchorPoint.y + 180 } } } },
    { op: 'add', element: { kind: 'box', id: targetId, title: 'Agent target', place: { at: { x: anchorPoint.x + 360, y: anchorPoint.y + 180 } } } },
    { op: 'add', element: { kind: 'wire', id: wireId, from: boxId, to: targetId, route: 'sharp', via: [{ x: anchorPoint.x + 280, y: anchorPoint.y + 240 }] } },
  ] });
  await elementWhere(open, 'the agent-authored elements are on the board', (element) => element.id === wireId);
  const laidOutBox = await laidOutOf(open, boxId);
  assert.ok(laidOutBox.kind === 'box' && laidOutBox.angle === 15 && laidOutBox.width >= 260, 'an agent-authored rotated and sized box renders with its geometry');
  const laidOutWire = await laidOutOf(open, wireId);
  assert.ok(laidOutWire.kind === 'wire' && pointsOfPath(laidOutWire.path).length === 3, 'an agent-authored bent wire renders through its via point');
  await selectBoxes(open, [boxId]);
  const boxRect = await screenRectOf(open, boxId);
  assert.notEqual(await cursorAt(open, { x: boxRect.x + boxRect.width, y: boxRect.y + boxRect.height }), 'nwse-resize', 'a selected box shows no corner resize handle');
  assert.notEqual(await cursorAt(open, { x: boxRect.x, y: boxRect.y + boxRect.height / 2 }), 'ew-resize', 'a selected box shows no edge resize handle');
  const aboveTop = await screenPointOf(open, { x: laidOutBox.x + laidOutBox.width / 2, y: laidOutBox.y - 28 });
  assert.notEqual(await cursorAt(open, aboveTop), 'grab', 'a selected box shows no rotation grip');
  const boxCenter = centerOf(boxRect);
  await page.mouse.dblclick(boxCenter.x, boxCenter.y);
  assert.equal(await page.getByRole('textbox', { name: 'Box title', exact: true }).count(), 0, 'double-clicking a box opens no title editor');
  assert.equal(await page.getByRole('textbox', { name: 'Box line', exact: true }).count(), 0, 'double-clicking a box opens no line editor');
  const inspect = panel.locator('.wb-inspect');
  assert.equal(await inspect.getByRole('textbox', { name: 'Title', exact: true }).count(), 0, 'the properties panel offers no title input for a box');
  await openMoreIn(inspect);
  assert.equal(await inspect.locator('[data-field="angle"]').count(), 0, 'the properties panel offers no angle input');
  assert.equal(await inspect.getByRole('button', { name: 'Add a line to this box', exact: true }).count(), 0, 'the properties panel offers no line editor');
  await closeMoreIn(inspect);
  const wirePoints = await wireEndsOnScreen(open, wireId);
  await page.mouse.click(wirePoints.firstLegMiddle.x, wirePoints.firstLegMiddle.y);
  assert.notEqual(await cursorAt(open, wirePoints.start), 'move', 'a selected wire shows no wire-end grip');
  assert.notEqual(await cursorAt(open, wirePoints.firstLegMiddle), 'move', 'a selected wire shows no bend handle');
  await dragOnScreen(open, wirePoints.end, { x: wirePoints.end.x, y: wirePoints.end.y + 80 });
  const wireAfter = (await boardOf(open)).elements.get(wireId);
  assert.ok(wireAfter?.kind === 'wire' && wireAfter.to === targetId && wireAfter.via.length === 1, 'dragging a selected wire end does not rewire or unbend it');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [wireId, boxId, targetId].map((id) => ({ op: 'remove', id })) });
  await boardWithout(open, 'the removed-edits check cleans up', (element) => element.id === boxId);
  await viewport.focus();
  await page.keyboard.press('Escape');
}

async function laidOutCornerOf(open: OpenBoard, boxId: string): Promise<{ x: number; y: number }> {
  const laidOut = await laidOutOf(open, boxId);
  return { x: laidOut.kind === 'wire' ? 0 : laidOut.x, y: laidOut.kind === 'wire' ? 0 : laidOut.y };
}

async function verifyKeyboardEditing(open: OpenBoard, boxId: string): Promise<void> {
  const { page, panel } = open;
  const viewport = panel.locator('.wb-viewport');
  const undo = panel.getByRole('button', { name: 'Undo', exact: true });
  const cornerBefore = await laidOutCornerOf(open, boxId);
  await selectBoxes(open, [boxId]);
  for (const _press of [1, 2, 3]) await page.keyboard.press('ArrowRight');
  await pollFor('three quick ArrowRight presses nudge the selected box three units right', BOARD_TIMEOUT_MS, async () => ((await laidOutCornerOf(open, boxId)).x === cornerBefore.x + 3 ? true : null));
  await page.keyboard.press('Shift+ArrowDown');
  await pollFor('Shift+ArrowDown nudges the selected box five units down', BOARD_TIMEOUT_MS, async () => ((await laidOutCornerOf(open, boxId)).y === cornerBefore.y + 5 ? true : null));
  for (const _nudge of [1, 2, 3, 4]) await undo.click();
  await pollFor('one undo per nudge puts the nudged box back', BOARD_TIMEOUT_MS, async () => {
    const corner = await laidOutCornerOf(open, boxId);
    return corner.x === cornerBefore.x && corner.y === cornerBefore.y ? true : null;
  });
  await viewport.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+0');
  await pollFor('Ctrl+0 resets the zoom to 100%', BOARD_TIMEOUT_MS, async () => (Math.abs((await cameraOf(open)).scale - 1) < 0.001 ? true : null));
  await page.keyboard.press('ControlOrMeta+Equal');
  await pollFor('Ctrl+= zooms in', BOARD_TIMEOUT_MS, async () => ((await cameraOf(open)).scale > 1.1 ? true : null));
  await page.keyboard.press('ControlOrMeta+Minus');
  await pollFor('Ctrl+- zooms back out', BOARD_TIMEOUT_MS, async () => (Math.abs((await cameraOf(open)).scale - 1) < 0.001 ? true : null));
  const viewportBox = await viewport.boundingBox();
  assert.ok(viewportBox);
  const zoomAnchor = { x: viewportBox.x + viewportBox.width * 0.65, y: viewportBox.y + viewportBox.height * 0.55 };
  const cameraBeforePinch = await cameraOf(open);
  const boardPointBeforePinch = {
    x: (zoomAnchor.x - viewportBox.x - cameraBeforePinch.translateX) / cameraBeforePinch.scale,
    y: (zoomAnchor.y - viewportBox.y - cameraBeforePinch.translateY) / cameraBeforePinch.scale,
  };
  const pinchOverBoard = (deltaY: number) => viewport.evaluate((node, { clientX, clientY, deltaY }) => {
    for (let tick = 0; tick < 20; tick += 1) {
      node.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY, deltaMode: 0, clientX, clientY, bubbles: true, cancelable: true }));
    }
  }, { clientX: zoomAnchor.x, clientY: zoomAnchor.y, deltaY });
  await pinchOverBoard(-5);
  const cameraAfterPinch = await cameraOf(open);
  const boardPointAfterPinch = {
    x: (zoomAnchor.x - viewportBox.x - cameraAfterPinch.translateX) / cameraAfterPinch.scale,
    y: (zoomAnchor.y - viewportBox.y - cameraAfterPinch.translateY) / cameraAfterPinch.scale,
  };
  assert.ok(
    Math.abs(cameraAfterPinch.scale - Math.E) < 0.05,
    `20 small Ctrl+wheel pinch events totaling -100 px zoom by ~e like a browser pinch (got ${cameraAfterPinch.scale.toFixed(4)}x)`,
  );
  assert.ok(
    Math.abs(boardPointAfterPinch.x - boardPointBeforePinch.x) < 1 && Math.abs(boardPointAfterPinch.y - boardPointBeforePinch.y) < 1,
    'trackpad pinch zoom keeps the board point under the cursor fixed',
  );
  await pinchOverBoard(5);
  const cameraAfterPinchBack = await cameraOf(open);
  assert.ok(
    Math.abs(cameraAfterPinchBack.scale - 1) < 0.02,
    `20 small Ctrl+wheel pinch events totaling +100 px zoom back to ~1.0x (got ${cameraAfterPinchBack.scale.toFixed(4)}x)`,
  );
  await viewport.evaluate((node, { clientX, clientY }) => {
    node.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -100, deltaMode: 0, clientX, clientY, bubbles: true, cancelable: true }));
  }, { clientX: zoomAnchor.x, clientY: zoomAnchor.y });
  const cameraAfterNotch = await cameraOf(open);
  assert.ok(
    Math.abs(cameraAfterNotch.scale - 1.1) < 0.001,
    `a single -100 px Ctrl+wheel notch zooms one 1.1x step (got ${cameraAfterNotch.scale.toFixed(4)}x)`,
  );
  await viewport.evaluate((node, { clientX, clientY }) => {
    node.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 3, deltaMode: 1, clientX, clientY, bubbles: true, cancelable: true }));
  }, { clientX: zoomAnchor.x, clientY: zoomAnchor.y });
  const cameraAfterLineNotch = await cameraOf(open);
  assert.ok(
    Math.abs(cameraAfterLineNotch.scale - 1) < 0.001,
    `a 3-line DOM_DELTA_LINE Ctrl+wheel notch zooms back one 1.1x step (got ${cameraAfterLineNotch.scale.toFixed(4)}x)`,
  );
  await page.keyboard.press('ControlOrMeta+0');
  await pollFor('Ctrl+0 resets zoom after wheel checks', BOARD_TIMEOUT_MS, async () => (Math.abs((await cameraOf(open)).scale - 1) < 0.001 ? true : null));
  const cameraBeforeTouchPinch = await cameraOf(open);
  const boardPointBeforeTouchPinch = {
    x: (zoomAnchor.x - viewportBox.x - cameraBeforeTouchPinch.translateX) / cameraBeforeTouchPinch.scale,
    y: (zoomAnchor.y - viewportBox.y - cameraBeforeTouchPinch.translateY) / cameraBeforeTouchPinch.scale,
  };
  await pinchOn(page, zoomAnchor, 80, 160);
  const cameraAfterTouchPinch = await cameraOf(open);
  const boardPointAfterTouchPinch = {
    x: (zoomAnchor.x - viewportBox.x - cameraAfterTouchPinch.translateX) / cameraAfterTouchPinch.scale,
    y: (zoomAnchor.y - viewportBox.y - cameraAfterTouchPinch.translateY) / cameraAfterTouchPinch.scale,
  };
  assert.ok(
    cameraAfterTouchPinch.scale > cameraBeforeTouchPinch.scale * 1.5,
    `two-finger touch pinch zooms the board canvas in (got ${cameraAfterTouchPinch.scale.toFixed(4)}x)`,
  );
  assert.ok(
    Math.abs(boardPointAfterTouchPinch.x - boardPointBeforeTouchPinch.x) < 2 && Math.abs(boardPointAfterTouchPinch.y - boardPointBeforeTouchPinch.y) < 2,
    'two-finger touch pinch keeps the board point under the pinch midpoint fixed',
  );
  await page.keyboard.press('ControlOrMeta+0');
  await pollFor('Ctrl+0 resets zoom after touch pinch', BOARD_TIMEOUT_MS, async () => (Math.abs((await cameraOf(open)).scale - 1) < 0.001 ? true : null));
  const panStart = { x: viewportBox.x + viewportBox.width - 40, y: viewportBox.y + viewportBox.height - 40 };
  const cameraBeforePan = await cameraOf(open);
  await page.keyboard.down('Space');
  await page.mouse.move(panStart.x, panStart.y);
  await page.mouse.down();
  await page.mouse.move(panStart.x - 60, panStart.y - 30, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Space');
  const cameraAfterPan = await cameraOf(open);
  assert.ok(Math.abs(cameraAfterPan.translateX - cameraBeforePan.translateX + 60) < 2, 'holding Space and dragging pans the board left');
  await page.keyboard.press('Shift+Digit1');
  await pollFor('Shift+1 fits the board again', BOARD_TIMEOUT_MS, async () => ((await cameraOf(open)).translateX !== cameraAfterPan.translateX ? true : null));
  const cameraBeforeMiddlePan = await cameraOf(open);
  const elementCountBeforeMiddlePan = (await boardOf(open)).elements.size;
  await page.evaluate(() => {
    const probe = { fired: false, pasteDefaultPrevented: false };
    Object.assign(window, { __middlePasteProbe: probe });
    window.addEventListener('pointerup', () => {
      probe.fired = true;
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'Middle paste');
      const pasteEvent = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
      document.dispatchEvent(pasteEvent);
      probe.pasteDefaultPrevented = pasteEvent.defaultPrevented;
    }, { once: true });
  });
  await page.mouse.move(panStart.x, panStart.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(panStart.x - 70, panStart.y - 35, { steps: 5 });
  await page.mouse.up({ button: 'middle' });
  const middlePasteProbe = await page.evaluate(() => {
    const probe = Reflect.get(window, '__middlePasteProbe') as { fired: boolean; pasteDefaultPrevented: boolean } | undefined;
    Reflect.deleteProperty(window, '__middlePasteProbe');
    return probe;
  });
  const cameraAfterMiddlePan = await cameraOf(open);
  assert.ok(
    Math.abs(cameraAfterMiddlePan.translateX - cameraBeforeMiddlePan.translateX + 70) < 2 && Math.abs(cameraAfterMiddlePan.translateY - cameraBeforeMiddlePan.translateY + 35) < 2,
    'middle-button dragging pans the board canvas',
  );
  assert.equal(middlePasteProbe?.fired, true, 'middle-button release fires pointerup for the paste suppression check');
  assert.equal(middlePasteProbe?.pasteDefaultPrevented, true, 'middle-button release suppresses a primary-selection paste event');
  assert.equal((await boardOf(open)).elements.size, elementCountBeforeMiddlePan, 'middle-button dragging does not paste primary selection onto the board');
  const cameraBeforeWheelPan = await cameraOf(open);
  await viewport.evaluate((node, { clientX, clientY }) => {
    node.dispatchEvent(new WheelEvent('wheel', { deltaX: -70, deltaY: -35, deltaMode: 0, clientX, clientY, bubbles: true, cancelable: true }));
  }, { clientX: panStart.x, clientY: panStart.y });
  const cameraAfterWheelPan = await cameraOf(open);
  assert.ok(
    Math.abs(cameraAfterWheelPan.translateX - cameraBeforeWheelPan.translateX - 70) < 2 && Math.abs(cameraAfterWheelPan.translateY - cameraBeforeWheelPan.translateY - 35) < 2,
    'two-finger scroll (plain wheel) pans the board canvas in both axes',
  );
  await page.keyboard.press('h');
  assert.equal(await activeToolOf(panel), 'hand', 'H picks the hand tool');
  const cameraBeforeHandPan = await cameraOf(open);
  await page.mouse.move(panStart.x, panStart.y);
  await page.mouse.down();
  await page.mouse.move(panStart.x - 55, panStart.y - 25, { steps: 5 });
  await page.mouse.up();
  const cameraAfterHandPan = await cameraOf(open);
  assert.ok(
    Math.abs(cameraAfterHandPan.translateX - cameraBeforeHandPan.translateX + 55) < 2 && Math.abs(cameraAfterHandPan.translateY - cameraBeforeHandPan.translateY + 25) < 2,
    'dragging with the hand tool pans the board canvas',
  );
  await page.mouse.move(panStart.x - 55, panStart.y - 25);
  await page.mouse.down();
  await page.mouse.move(panStart.x, panStart.y, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press('Escape');
  await page.keyboard.press('q');
  await page.keyboard.press('s');
  const firstBoxRect = await screenRectOf(open, boxId);
  const belowFirstBoxY = firstBoxRect.y + firstBoxRect.height - viewportBox.y + 60;
  const lockedOne = await placeBoxWithTool(open, { x: 60, y: belowFirstBoxY }, 'Locked one');
  assert.equal(await activeToolOf(panel), 'note', 'a locked tool stays picked after a placement');
  const lockedTwo = await placeBoxWithTool(open, { x: 60, y: belowFirstBoxY + 120 }, 'Locked two');
  await viewport.focus();
  await page.keyboard.press('q');
  await page.keyboard.press('Escape');
  const lockedOneRect = await screenRectOf(open, lockedOne.id);
  const lockedTwoRect = await screenRectOf(open, lockedTwo.id);
  const marqueeStart = { x: Math.min(lockedOneRect.x, lockedTwoRect.x) - 16, y: Math.min(lockedOneRect.y, lockedTwoRect.y) - 16 };
  const marqueeEnd = { x: Math.max(lockedOneRect.x + lockedOneRect.width, lockedTwoRect.x + lockedTwoRect.width) + 16, y: Math.max(lockedOneRect.y + lockedOneRect.height, lockedTwoRect.y + lockedTwoRect.height) + 16 };
  await page.mouse.move(marqueeStart.x, marqueeStart.y);
  await page.mouse.down();
  await page.mouse.move(marqueeEnd.x, marqueeEnd.y, { steps: 6 });
  await page.mouse.up();
  await panel.locator('.wb-inspect .wb-inspect-heading', { hasText: '2 selected' }).waitFor({ timeout: BOARD_TIMEOUT_MS });
  await viewport.focus();
  await page.keyboard.press('Escape');
  await panel.locator('.wb-inspect').waitFor({ state: 'hidden' });
  await selectBoxes(open, [lockedOne.id, lockedTwo.id]);
  await page.keyboard.press('Delete');
  await boardWithout(open, 'Delete removes both locked placements', (element) => element.id === lockedOne.id || element.id === lockedTwo.id);
  await viewport.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await pollFor('undo restores both deleted boxes', BOARD_TIMEOUT_MS, async () => {
    const restored = (await boardOf(open)).elements;
    return restored.get(lockedOne.id) && restored.get(lockedTwo.id) ? true : null;
  });
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await boardWithout(open, 'redo removes both deleted boxes again', (element) => element.id === lockedOne.id || element.id === lockedTwo.id);
  await viewport.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await panel.locator('.wb-inspect').waitFor();
  await page.keyboard.press('Escape');
  await panel.locator('.wb-inspect').waitFor({ state: 'hidden' });
}

async function selectBoxes(open: OpenBoard, boxIds: readonly string[]): Promise<void> {
  for (const [index, boxId] of boxIds.entries()) {
    const center = centerOf(await screenRectOf(open, boxId));
    if (index > 0) await open.page.keyboard.down('Shift');
    await open.page.mouse.click(center.x, center.y);
    if (index > 0) await open.page.keyboard.up('Shift');
  }
}

const DROP_OFFSET = { x: -40, y: 300 };

async function verifyBoxStaysWhereDropped(open: OpenBoard, boxId: string, boxName: string): Promise<void> {
  const startRect = await screenRectOf(open, boxId);
  const versionBeforeDrop = (await boardOf(open)).version;
  const start = centerOf(startRect);
  await open.page.mouse.move(start.x, start.y);
  await open.page.mouse.down();
  await open.page.mouse.move(start.x + DROP_OFFSET.x, start.y + DROP_OFFSET.y, { steps: 8 });
  await open.page.mouse.up();
  await pollFor(`dropping ${boxName} saves its place`, BOARD_TIMEOUT_MS, async () => ((await boardOf(open)).version !== versionBeforeDrop ? true : null));
  const restingRect = await screenRectOf(open, boxId);
  assert.ok(Math.abs(restingRect.x - startRect.x - DROP_OFFSET.x) < 2 && Math.abs(restingRect.y - startRect.y - DROP_OFFSET.y) < 2, `${boxName} stays where it was dropped, landed ${restingRect.x - startRect.x}, ${restingRect.y - startRect.y} from where it sat`);
}

async function verifyStacking(open: OpenBoard, anchorBoxId: string): Promise<void> {
  const { page, boardId } = open;
  const anchor = (await boardOf(open)).elements.get(anchorBoxId);
  const origin = anchor?.kind === 'box' ? pointOfBox(anchor) : null;
  assert.ok(origin, 'the anchor box has a point');
  const fromId = 'stack-from';
  const cardId = 'stack-card';
  const droppedId = 'stack-dropped';
  const wireId = 'stack-wire';
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    { op: 'add', element: { kind: 'box', id: fromId, title: 'Stack source', place: { at: { x: origin.x, y: origin.y + 100 } } } },
    { op: 'add', element: { kind: 'box', id: cardId, title: 'Stack card', place: { at: { x: origin.x, y: origin.y + 200 } } } },
    { op: 'add', element: { kind: 'box', id: droppedId, title: 'Stack dropped', place: { at: { x: origin.x + 240, y: origin.y + 200 } } } },
    { op: 'add', element: { kind: 'wire', id: wireId, from: fromId, to: droppedId } },
  ] });
  await laidOutOf(open, droppedId);
  const dropped = centerOf(await screenRectOf(open, droppedId));
  const card = centerOf(await screenRectOf(open, cardId));
  await page.mouse.move(dropped.x, dropped.y);
  await page.mouse.down();
  await page.mouse.move(card.x, card.y, { steps: 8 });
  await page.mouse.up();
  const isStackOfBoth = (element: BoardElement) => element.kind === 'frame' && element.collapsed && element.contains[0] === cardId && element.contains[1] === droppedId;
  const stack = await elementWhere(open, 'dropping a box on another box stacks them', isStackOfBoth);
  const stackLayout = layoutBoard(await boardOf(open));
  assert.equal(stackLayout.elements.some((element) => element.id === droppedId), false, 'the dropped box hides under the stack card');
  const laidOutWire = stackLayout.elements.find((element) => element.id === wireId);
  const laidOutCard = stackLayout.elements.find((element) => element.id === cardId);
  assert.ok(laidOutWire?.kind === 'wire' && laidOutCard && laidOutCard.kind !== 'wire', 'the wire and the stack card stay laid out');
  const isEndOnCard = Math.abs(laidOutWire.end.x - (laidOutCard.x + laidOutCard.width / 2)) <= laidOutCard.width / 2 + 2 && Math.abs(laidOutWire.end.y - (laidOutCard.y + laidOutCard.height / 2)) <= laidOutCard.height / 2 + 2;
  assert.ok(isEndOnCard, 'a wire to the hidden box ends at the stack card');
  const cardCenter = centerOf(await screenRectOf(open, cardId));
  await page.mouse.click(cardCenter.x, cardCenter.y);
  await elementWhere(open, 'clicking the stack card fans it out', (element) => element.id === stack.id && element.kind === 'frame' && !element.collapsed);
  await laidOutOf(open, droppedId);
  await page.keyboard.press('Escape');
  await elementWhere(open, 'clearing the selection gathers the clicked stack again', (element) => element.id === stack.id && element.kind === 'frame' && element.collapsed);
  await page.mouse.click(cardCenter.x, cardCenter.y);
  await elementWhere(open, 'a click fans the stack out before the board scrolls away', (element) => element.id === stack.id && element.kind === 'frame' && !element.collapsed);
  for (let scrollStep = 0; scrollStep < 6; scrollStep += 1) await page.mouse.wheel(3000, 0);
  await page.keyboard.press('Escape');
  for (let scrollStep = 0; scrollStep < 6; scrollStep += 1) await page.mouse.wheel(-3000, 0);
  await elementWhere(open, 'a stack left while scrolled out of view gathers once it is back', (element) => element.id === stack.id && element.kind === 'frame' && element.collapsed);
  await page.mouse.click(cardCenter.x, cardCenter.y);
  await elementWhere(open, 'a second click fans the stack out again', (element) => element.id === stack.id && element.kind === 'frame' && !element.collapsed);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: stack.id, fields: { collapsed: true } }] });
  await elementWhere(open, 'an agent gathers the clicked stack', (element) => element.id === stack.id && element.kind === 'frame' && element.collapsed);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: stack.id, fields: { collapsed: false } }] });
  await elementWhere(open, 'an agent opens the stack', (element) => element.id === stack.id && element.kind === 'frame' && !element.collapsed);
  await page.keyboard.press('Escape');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: stack.id, fields: { title: 'agent opened' } }] });
  await elementWhere(open, 'a stack an agent opened stays open when the selection clears', (element) => element.id === stack.id && element.kind === 'frame' && element.title === 'agent opened' && !element.collapsed);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [stack.id, wireId, fromId, cardId, droppedId].map((id) => ({ op: 'remove', id })) });
  await boardWithout(open, 'the stack check cleans up', (element) => element.id === cardId);
}

async function verifyNoteShapes(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  const noteCanvasBox = await panel.locator('.wb-canvas').boundingBox();
  assert.ok(noteCanvasBox);
  await page.evaluate(() => {
    const originalSend = WebSocket.prototype.send;
    let heldFrame: { socket: WebSocket; payload: Parameters<WebSocket['send']>[0] } | null = null;
    Object.assign(window, {
      __releaseHeldNoteOp: () => {
        WebSocket.prototype.send = originalSend;
        if (heldFrame) originalSend.call(heldFrame.socket, heldFrame.payload);
        heldFrame = null;
      },
    });
    WebSocket.prototype.send = function patchedSend(payload) {
      if (typeof payload === 'string' && payload.includes('"type":"whiteboard-op"') && heldFrame === null) {
        heldFrame = { socket: this, payload };
        return;
      }
      originalSend.call(this, payload);
    };
  });
  let placedNote: BoardElement;
  try {
    await page.mouse.click(noteCanvasBox.x + 40, noteCanvasBox.y + 300);
    const immediateOpen = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('.wb-title-input');
      return { hasInput: input !== null, isFocused: input !== null && document.activeElement === input };
    });
    assert.ok(immediateOpen.hasInput && immediateOpen.isFocused, `note title editor opens and focuses in the same frame before the server replies (got ${JSON.stringify(immediateOpen)})`);
    await page.keyboard.type('Ask the team');
    assert.equal(await panel.locator('.wb-title-input').inputValue(), 'Ask the team', 'keys typed while the note save is in flight go into the title editor');
    assert.notEqual(await activeToolOf(panel), 'eraser', 'typing e while saving does not trigger the eraser shortcut');
  } finally {
    await page.evaluate(() => {
      const release = Reflect.get(window, '__releaseHeldNoteOp') as (() => void) | undefined;
      release?.();
      Reflect.deleteProperty(window, '__releaseHeldNoteOp');
    });
  }
  await elementWhere(open, 'the newly placed note saves on the server', (element) => element.kind === 'box' && element.shape === 'note');
  assert.equal(await panel.locator('.wb-title-input').inputValue(), 'Ask the team', 'typed note text survives the server save');
  await page.keyboard.press('Enter');
  placedNote = await elementWhere(open, 'a box titled Ask the team', titled('Ask the team'));
  assert.ok(placedNote.kind === 'box' && placedNote.shape === 'note' && placedNote.tone === 'yellow', 'the note tool places a yellow note');
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('ControlOrMeta+z');
  await elementWhere(open, 'undo reverts the note title edit', (element) => element.id === placedNote.id && element.kind === 'box' && element.title === 'Note');
  await page.keyboard.press('ControlOrMeta+z');
  await boardWithout(open, 'a second undo removes the placed note', (element) => element.id === placedNote.id);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await elementWhere(open, 'redo restores the placed note', (element) => element.id === placedNote.id && element.kind === 'box' && element.title === 'Note');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await elementWhere(open, 'a second redo restores the note title edit', (element) => element.id === placedNote.id && element.kind === 'box' && element.title === 'Ask the team');
  const noteCountBeforeRefusal = [...(await boardOf(open)).elements.values()].filter((element) => element.kind === 'box' && element.shape === 'note').length;
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  await page.evaluate(() => {
    const originalSend = WebSocket.prototype.send;
    let isRewritten = false;
    Object.assign(window, {
      __restoreRefusedNoteSend: () => {
        WebSocket.prototype.send = originalSend;
      },
    });
    WebSocket.prototype.send = function patchedRefusalSend(payload) {
      if (!isRewritten && typeof payload === 'string' && payload.includes('"type":"whiteboard-op"')) {
        isRewritten = true;
        WebSocket.prototype.send = originalSend;
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        parsed.boardId = '00000000-0000-4000-8000-000000000000';
        originalSend.call(this, JSON.stringify(parsed));
        return;
      }
      originalSend.call(this, payload);
    };
  });
  try {
    await page.mouse.click(noteCanvasBox.x + 40, noteCanvasBox.y + 380);
    await pollFor('a refused note save closes the title editor and reports why', BOARD_TIMEOUT_MS, async () => {
      const statusText = (await panel.locator('.wb-status').textContent())?.trim() ?? '';
      const editorCount = await panel.locator('.wb-title-input').count();
      return statusText.length > 0 && editorCount === 0 ? statusText : null;
    });
  } finally {
    await page.evaluate(() => {
      const restore = Reflect.get(window, '__restoreRefusedNoteSend') as (() => void) | undefined;
      restore?.();
      Reflect.deleteProperty(window, '__restoreRefusedNoteSend');
    });
  }
  const noteCountAfterRefusal = [...(await boardOf(open)).elements.values()].filter((element) => element.kind === 'box' && element.shape === 'note').length;
  assert.equal(noteCountAfterRefusal, noteCountBeforeRefusal, 'a refused note save leaves no note on the board');
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('p');
  const canvasBox = await panel.locator('.wb-canvas').boundingBox();
  assert.ok(canvasBox);
  await page.mouse.move(canvasBox.x + 40, canvasBox.y + 520);
  await page.evaluate(() => {
    const probe = { downAt: 0, draftAt: 0, pointCountAtMove: 0 };
    Object.assign(window, { __penLagProbe: probe });
    const viewportNode = document.querySelector<HTMLElement>('.wb-viewport');
    viewportNode?.addEventListener('pointerdown', () => {
      probe.downAt = performance.now();
    }, { capture: true, once: true });
    const onMove = () => {
      if (probe.downAt === 0 || probe.draftAt > 0) return;
      const draft = document.querySelector<SVGPolylineElement>('.wb-ink-draft');
      const pointsText = draft?.getAttribute('points')?.trim() ?? '';
      probe.pointCountAtMove = pointsText ? pointsText.split(/\s+/).length : 0;
      if (probe.pointCountAtMove < 2) return;
      probe.draftAt = performance.now();
      viewportNode?.removeEventListener('pointermove', onMove);
    };
    viewportNode?.addEventListener('pointermove', onMove);
  });
  await page.mouse.down();
  for (let step = 1; step <= 8; step += 1) await page.mouse.move(canvasBox.x + 40 + step * 20, canvasBox.y + 520 + step * 5);
  const penLag = await page.evaluate(() => {
    const probe = Reflect.get(window, '__penLagProbe') as { downAt: number; draftAt: number; pointCountAtMove: number } | undefined;
    Reflect.deleteProperty(window, '__penLagProbe');
    const draft = document.querySelector<SVGPolylineElement>('.wb-ink-draft');
    const pointsText = draft?.getAttribute('points')?.trim() ?? '';
    return {
      hasDraft: draft !== null,
      livePointCount: pointsText ? pointsText.split(/\s+/).length : 0,
      pointCountAtMove: probe?.pointCountAtMove ?? 0,
      lagMs: probe && probe.downAt > 0 && probe.draftAt > 0 ? Math.round((probe.draftAt - probe.downAt) * 100) / 100 : -1,
    };
  });
  assert.ok(penLag.hasDraft && penLag.livePointCount >= 8, `pen stroke draws a live draft polyline before pointerup (got ${JSON.stringify(penLag)})`);
  assert.ok(penLag.pointCountAtMove >= 2 && penLag.lagMs >= 0 && penLag.lagMs <= OPTIMISTIC_DOM_BUDGET_MS, `pen stroke starts within ${OPTIMISTIC_DOM_BUDGET_MS} ms without waiting for the server (got ${JSON.stringify(penLag)})`);
  await page.mouse.up();
  const ink = await elementWhere(open, 'the pen draws a stroke', (element) => element.kind === 'stroke');
  assert.ok(ink.kind === 'stroke' && ink.points.length >= 8, 'a drawn stroke keeps the points it passed through');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: placedNote.id, fields: { title: 'Agent updated note' } }] });
  await elementWhere(open, 'an intervening edit to another element lands', (element) => element.id === placedNote.id && element.kind === 'box' && element.title === 'Agent updated note');
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+z');
  await boardWithout(open, 'undo removes the drawn pen stroke over a later edit to another element', (element) => element.id === ink.id);
  const noteAfterStrokeUndo = (await boardOf(open)).elements.get(placedNote.id);
  assert.ok(noteAfterStrokeUndo?.kind === 'box' && noteAfterStrokeUndo.title === 'Agent updated note', 'undoing the pen stroke keeps the later edit to another element');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await elementWhere(open, 'redo restores the drawn pen stroke', (element) => element.id === ink.id);
  await clickElement(open, ink.id);
  await page.keyboard.press('Delete');
  await boardWithout(open, 'a selected stroke erases with Delete', (element) => element.id === ink.id);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: placedNote.id }] });
  await boardWithout(open, 'the note check cleans up', (element) => element.id === placedNote.id);
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
}

export const SHELL_FOCUS_KEY = process.platform === 'darwin' ? 'Meta+Backquote' : 'Alt+Backquote';
const SHOW_BOARD_CHANGE_KEY = process.platform === 'darwin' ? 'Meta+Alt+KeyB' : 'Alt+Shift+KeyB';
const LINE_END_KEY = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';

async function verifyBoardDoc(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const uploadReply: unknown = await page.evaluate(async ({ assetRoute, docText }) => {
    const response = await fetch(assetRoute, { method: 'POST', body: docText, headers: { 'content-type': 'text/markdown', 'x-glimmervoid-upload-name': 'abstract.md' } });
    const reply: unknown = await response.json();
    return reply;
  }, { assetRoute: WHITEBOARD_ASSET_ROUTE, docText: BOARD_DOC_FIRST_DRAFT });
  const firstDraftMedia = BoardMediaUploadReply.parse(uploadReply).media;
  assert.equal(firstDraftMedia.kind, 'doc', 'the board keeps a Markdown upload as a document');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: BOARD_DOC_BOX_ID, title: BOARD_DOC_BOX_TITLE, place: { at: { x: 40, y: 160 } }, media: firstDraftMedia } }] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  const docCard = panel.locator('.wb-media[data-media-kind="doc"] .wb-media-doc');
  await docCard.locator('.plan-heading', { hasText: 'Abstract' }).waitFor();
  assert.equal(await docCard.locator('b').count(), 0, 'a document box draws Markdown as text, never as markup');
  await clickElement(open, BOARD_DOC_BOX_ID);
  const editor = page.locator('.doc-editor');
  const paper = editor.locator('.doc-markup-paper');
  await paper.locator('.doc-markup-text', { hasText: 'First draft.' }).waitFor();
  const docFill = await editor.evaluate((node) => {
    const boardHost = node.parentElement?.querySelector(':scope > .wb-canvas')?.getBoundingClientRect();
    const shown = node.getBoundingClientRect();
    return { isInBoardHost: node.parentElement?.classList.contains('boards-view') ?? false, matchesHost: !!boardHost && Math.abs(shown.width - boardHost.width) <= 1 && Math.abs(shown.height - boardHost.height) <= 1, isPageInert: [...document.body.children].some((child) => child instanceof HTMLElement && child.inert) };
  });
  assert.deepEqual(docFill, { isInBoardHost: true, matchesHost: true, isPageInert: false }, 'a clicked doc card fills the board pane and leaves the rest of the page usable');
  assert.deepEqual((await editor.getByRole('button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent))).sort(), ['Close', 'Full screen', 'Redo', 'Undo'], 'a board document opens on the red pen paper with Close, Full screen, Undo and Redo buttons');
  await paper.locator('.doc-markup-line[data-block="h1"] .doc-markup-text[data-inline="syntax"]', { hasText: '#' }).waitFor();
  await paper.locator('.doc-markup-text[data-inline="strong"]', { hasText: /^Bold$/ }).waitFor();
  const linkLabel = paper.locator('.doc-markup-text[data-inline="link"]', { hasText: /^the spec$/ });
  const linkTarget = paper.locator('.doc-markup-text[data-inline="link-syntax"]', { hasText: `](${BOARD_DOC_LINK_URL})` });
  await linkLabel.waitFor();
  assert.equal(await linkTarget.isVisible(), false, 'a valid Markdown link shows only its label');
  await page.evaluate(() => {
    const openedUrls: string[] = [];
    Reflect.set(window, 'openedUrls', openedUrls);
    window.open = (url) => {
      openedUrls.push(String(url));
      return null;
    };
  });
  await linkLabel.click({ modifiers: ['ControlOrMeta'] });
  assert.deepEqual(await page.evaluate(() => Reflect.get(window, 'openedUrls')), [BOARD_DOC_LINK_URL], 'a modifier click on a link label opens its URL');
  await linkLabel.click();
  await linkTarget.waitFor({ state: 'visible' });
  await paper.locator('.doc-markup-text', { hasText: 'First draft.' }).click();
  await linkTarget.waitFor({ state: 'hidden' });
  const copiedText = await paper.evaluate((paperElement) => {
    const linkLine = paperElement.querySelector('[data-inline="link"]')?.closest('.doc-markup-line');
    const lineRange = document.createRange();
    if (linkLine) lineRange.selectNodeContents(linkLine);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(lineRange);
    const copyEvent = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
    paperElement.dispatchEvent(copyEvent);
    return copyEvent.clipboardData?.getData('text/plain') ?? '';
  });
  assert.ok(copiedText.includes(`[the spec](${BOARD_DOC_LINK_URL})`), `copying a line keeps its link source, got ${JSON.stringify(copiedText)}`);
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(' Again.');
  await paper.locator('.doc-markup-insertion').waitFor();
  assert.equal(await paper.locator('.doc-markup-line > .doc-markup-insertion:last-child').count(), 1, 'typing at the end of a styled line marks the end of its source');
  await editor.locator('.doc-editor-status-text', { hasText: /^Saved$/ }).waitFor();
  await docCard.locator('.plan-paragraph ins.wb-doc-mark-insertion', { hasText: 'Again.' }).waitFor();
  assert.equal(await docCard.getByText('{++').count(), 0, 'a document card draws an insertion in red pen, not as CriticMarkup');
  await page.keyboard.type(' Twice.');
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached' });
  await docCard.locator('.plan-paragraph', { hasText: 'Twice.' }).waitFor();
  const savedBox = (await boardOf(open)).elements.get(BOARD_DOC_BOX_ID);
  assert.ok(savedBox?.kind === 'box' && savedBox.media?.kind === 'doc' && savedBox.media.asset !== firstDraftMedia.asset, 'a saved document is stored on the board as a new asset');
  for (const undoneText of ['Twice.', 'Again.']) {
    await panel.getByRole('button', { name: 'Undo', exact: true }).click();
    await docCard.locator('.plan-paragraph', { hasText: undoneText }).waitFor({ state: 'detached' });
  }
  await docCard.locator('.plan-paragraph', { hasText: 'First draft.' }).waitFor();
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: BOARD_DOC_BOX_ID, fields: { angle: 30 } }] });
  await page.waitForFunction(() => document.querySelector<HTMLElement>('.wb-media[data-media-kind="doc"]')?.style.transform === 'rotate(30deg)');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: BOARD_DOC_BOX_ID }] });
  await panel.locator('.wb-media[data-media-kind="doc"]').waitFor({ state: 'detached' });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
}

async function untilAnimationsSettle(target: Locator): Promise<void> {
  await target.evaluate((node) => Promise.all(document.getAnimations().filter((animation) => animation.effect instanceof KeyframeEffect && animation.effect.target instanceof Node && animation.effect.getComputedTiming().endTime !== Infinity && (animation.effect.target.contains(node) || node.contains(animation.effect.target))).map((animation) => animation.finished)));
}

async function verifyPenMarkedDoc(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const markedMedia = await uploadBoardDoc(page, PEN_MARKED_DOC, 'marked.md');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: PEN_MARKED_DOC_BOX_ID, title: 'Marked', place: { at: { x: 40, y: 160 } }, media: markedMedia } }] });
  const card = panel.locator('.wb-media[data-media-kind="doc"] .wb-media-doc');
  await card.locator('ins.wb-doc-mark-insertion', { hasText: '**loud**' }).waitFor();
  assert.equal(await card.locator('del.wb-doc-mark-deletion', { hasText: '**cut**' }).count(), 1, 'a cut over bold text draws as one red strike');
  assert.equal(await card.locator('code', { hasText: '{++literal++}' }).count(), 1, 'CriticMarkup in inline code stays literal');
  assert.equal(await card.locator('.plan-paragraph', { hasText: /\{(~~|--)/ }).count(), 0, 'no CriticMarkup delimiter shows outside code');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: PEN_MARKED_DOC_BOX_ID }] });
  await panel.locator('.wb-media[data-media-kind="doc"]').waitFor({ state: 'detached' });
}

async function verifyWideTableDoc(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const wideTableMedia = await uploadBoardDoc(page, WIDE_TABLE_DOC, 'findings.md');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: WIDE_TABLE_DOC_BOX_ID, title: 'Findings', place: { at: { x: 40, y: 160 } }, media: wideTableMedia } }] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  await clickElement(open, WIDE_TABLE_DOC_BOX_ID);
  const editor = page.locator('.doc-editor');
  const tableWrap = editor.locator('.doc-preview-block .plan-table-wrap');
  await tableWrap.waitFor();
  await untilAnimationsSettle(editor);
  const measureSheet = () => editor.evaluate((sheet) => ({
    sheet: sheet.getBoundingClientRect().width,
    boardHost: sheet.parentElement?.querySelector(':scope > .wb-canvas')?.getBoundingClientRect().width ?? 0,
    prose: sheet.querySelector('.doc-markup-line')?.getBoundingClientRect().width ?? 0,
    readingWidth: parseFloat(getComputedStyle(document.documentElement).fontSize) * 60,
    tableOverflow: [...sheet.querySelectorAll('.plan-table-wrap')].map((wrap) => wrap.scrollWidth - wrap.clientWidth),
  }));
  const paneWidths = await measureSheet();
  assert.ok(Math.abs(paneWidths.sheet - paneWidths.boardHost) <= 1, `a doc with a wide table fills the board pane (sheet ${paneWidths.sheet}, pane ${paneWidths.boardHost})`);
  assert.ok(paneWidths.prose <= paneWidths.readingWidth + 1, `prose keeps its reading width in the pane (line ${paneWidths.prose})`);
  assert.deepEqual(paneWidths.tableOverflow, [0], 'the wide table fits the pane with no horizontal scroll');
  const fullScreenButton = editor.getByRole('button', { name: 'Full screen', exact: true });
  await fullScreenButton.click();
  await page.waitForFunction(() => document.fullscreenElement?.classList.contains('doc-editor') ?? false);
  await untilAnimationsSettle(editor);
  const fullScreenWidths = await measureSheet();
  assert.ok(fullScreenWidths.sheet > fullScreenWidths.readingWidth + 100, `a doc with a wide table grows past its reading width in Full screen (sheet ${fullScreenWidths.sheet})`);
  assert.ok(fullScreenWidths.prose <= fullScreenWidths.readingWidth + 1, `prose keeps its reading width in Full screen (line ${fullScreenWidths.prose})`);
  assert.deepEqual(fullScreenWidths.tableOverflow, [0], 'the wide table fits the Full screen sheet with no horizontal scroll');
  await fullScreenButton.click();
  await page.waitForFunction(() => document.fullscreenElement === null);
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached' });
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: WIDE_TABLE_DOC_BOX_ID }] });
  await panel.locator('.wb-media[data-media-kind="doc"]').waitFor({ state: 'detached' });
}

async function verifyScreenplayDoc(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const screenplayMedia = await uploadBoardDoc(page, SCREENPLAY_DOC, 'pilot.fountain');
  assert.deepEqual([screenplayMedia.kind, screenplayMedia.mime], ['doc', 'text/x-fountain'], 'the board keeps a Fountain upload as a screenplay document');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: SCREENPLAY_BOX_ID, title: 'Pilot', place: { at: { x: 40, y: 160 } }, media: screenplayMedia } }] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  const card = panel.locator('.wb-media-screenplay');
  await card.locator('.wb-screenplay-line[data-element="character"]', { hasText: 'STEEL' }).first().waitFor();
  const cardIndents = await card.evaluate((cardElement) => Object.fromEntries(['action', 'character', 'parenthetical', 'dialogue'].map((element) => [element, cardElement.querySelector(`[data-element="${element}"]`)?.getBoundingClientRect().left ?? 0])));
  assert.ok(cardIndents.action < cardIndents.dialogue && cardIndents.dialogue < cardIndents.parenthetical && cardIndents.parenthetical < cardIndents.character, `the card sets dialogue, parenthetical and character in from action, got ${JSON.stringify(cardIndents)}`);
  assert.equal(await card.getByText('cut the beer?').count(), 0, 'a note stays off the card');
  assert.equal(await card.locator('.wb-screenplay-line[data-element="scene"][data-scene-number="1"]', { hasText: /^EXT\. PATIO - DAY$/ }).count(), 1, 'a #1# scene number moves into the margins');
  await card.locator('.wb-screenplay-page[data-page="2"] .wb-screenplay-page-number', { hasText: /^2\.$/ }).waitFor({ state: 'attached' });
  await clickElement(open, SCREENPLAY_BOX_ID);
  const editor = page.locator('.doc-editor');
  const paper = editor.locator('.doc-markup-paper[data-format="fountain"]');
  const dialogueLine = paper.locator('.doc-markup-line[data-block="dialogue"]', { hasText: 'To retirement.' });
  await dialogueLine.waitFor();
  await paper.locator('.doc-markup-line[data-block="note"]', { hasText: 'cut the beer?' }).waitFor();
  assert.equal(await paper.locator('.doc-markup-line[data-block="scene"][data-scene-number="1"]').count(), 1, 'the editor puts a #1# scene number in the margins');
  await paper.locator('.doc-markup-row[data-page="2."]').waitFor({ state: 'attached' });
  await dialogueLine.locator('.doc-markup-text').last().click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(' Cheers.');
  await paper.locator('.doc-markup-insertion').waitFor();
  await editor.locator('.doc-editor-status-text', { hasText: /^Saved$/ }).waitFor();
  await card.locator('ins.wb-doc-mark-insertion', { hasText: 'Cheers.' }).waitFor();
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached' });
  const savedBox = (await boardOf(open)).elements.get(SCREENPLAY_BOX_ID);
  assert.ok(savedBox?.kind === 'box' && savedBox.media?.mime === 'text/x-fountain' && savedBox.media.asset !== screenplayMedia.asset, 'a saved screenplay stays a Fountain document');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: SCREENPLAY_BOX_ID }] });
  await panel.locator('.wb-media[data-media-kind="doc"]').waitFor({ state: 'detached' });
}

async function uploadBoardDoc(page: Page, docText: string, uploadName: string) {
  const uploadReply: unknown = await page.evaluate(async ({ assetRoute, text, name }) => {
    const response = await fetch(assetRoute, { method: 'POST', body: text, headers: { 'content-type': 'text/markdown', 'x-glimmervoid-upload-name': name } });
    const reply: unknown = await response.json();
    return reply;
  }, { assetRoute: WHITEBOARD_ASSET_ROUTE, text: docText, name: uploadName });
  return BoardMediaUploadReply.parse(uploadReply).media;
}

async function selectBoxByTitle(open: OpenBoard, boxId: string): Promise<void> {
  await deselectAll(open);
  await open.panel.locator('.wb-inspect').waitFor({ state: 'hidden' });
  const boxRect = await screenRectOf(open, boxId);
  await open.page.mouse.click(boxRect.x + boxRect.width / 2, boxRect.y + 8);
}

async function verifyLinkedBoardFolder(open: OpenBoard, worktreePath: string): Promise<void> {
  const { page, panel } = open;
  const boardLink = panel.locator('.wb-board-link');
  await openBoardMenuItem(page, panel, 'Link to folder');
  await page.getByRole('textbox', { name: 'Folder in the code session worktree', exact: true }).fill(LINKED_BOARD_FOLDER);
  await page.getByRole('button', { name: 'Link folder', exact: true }).click();
  await panel.locator(`.wb-board-link[data-link-state="in-sync"]`).waitFor();
  assert.equal(await boardLink.textContent(), `${LINKED_BOARD_FOLDER}: In sync with the folder`);
  const documentPath = path.join(worktreePath, LINKED_BOARD_FOLDER, 'board.jsonl');
  assert.equal(fs.existsSync(documentPath), true, 'linking from the board menu writes board.jsonl into the worktree folder');
  const documentLines = fs.readFileSync(documentPath, 'utf8').trim().split('\n');
  fs.writeFileSync(documentPath, `${documentLines[0]}\nnot json\n`);
  await panel.locator(`.wb-board-link[data-link-state="broken"]`).waitFor();
  await boardLink.click();
  const brokenMessage = page.locator('.dialog-message').filter({ hasText: 'board.jsonl cannot be read' });
  await brokenMessage.waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await brokenMessage.waitFor({ state: 'detached' });
  await openBoardMenuItem(page, panel, 'Unlink folder');
  await boardLink.waitFor({ state: 'hidden' });
  await panel.getByRole('button', { name: 'Board actions', exact: true }).click();
  assert.equal(await page.getByRole('menuitem', { name: 'Unlink folder', exact: true }).isVisible(), false, 'an unlinked board offers no Unlink folder');
  await page.keyboard.press('Escape');
}

async function verifyLinkedBoardDoc(open: OpenBoard, worktreePath: string): Promise<void> {
  const { page, panel, boardId } = open;
  const linkedFilePath = path.join(worktreePath, LINKED_DOC_PATH);
  const linkedFileText = () => fs.promises.readFile(linkedFilePath, 'utf8');
  fs.mkdirSync(path.dirname(linkedFilePath), { recursive: true });
  fs.writeFileSync(linkedFilePath, '# Linked\n\nFrom the repo.\n');
  const boardCopyMedia = await uploadBoardDoc(page, '# Board copy\n', 'linked-card.md');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: LINKED_DOC_BOX_ID, title: 'Linked card', place: { at: { x: 40, y: 700 } }, media: boardCopyMedia } }] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  const linkedCard = panel.locator(`.wb-media[data-box-id="${LINKED_DOC_BOX_ID}"]`);
  await linkedCard.locator('.plan-heading', { hasText: 'Board copy' }).waitFor();
  await selectBoxByTitle(open, LINKED_DOC_BOX_ID);
  const inspect = panel.locator('.wb-inspect');
  await openMoreIn(inspect);
  const linkStatus = inspect.locator('.wb-inspect-link-status');
  await linkStatus.filter({ hasText: 'Not linked' }).waitFor();
  assert.equal(await inspect.getByRole('button', { name: 'Unlink this card from its file', exact: true }).isDisabled(), true, 'Unlink is off for a card with no link');
  await inspect.getByRole('textbox', { name: 'Linked file path, relative to the code session worktree', exact: true }).fill(LINKED_DOC_PATH);
  await inspect.getByRole('button', { name: 'Link this card to the file', exact: true }).click();
  await linkedCard.locator('.plan-heading', { hasText: /^Linked$/ }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  await linkStatus.filter({ hasText: 'In sync with the file' }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  assert.equal(await linkedCard.locator('.wb-media-link-chip').count(), 0, 'a card in sync with its file carries no chip');
  await deselectAll(open);
  await clickElement(open, LINKED_DOC_BOX_ID);
  const editor = page.locator('.doc-editor');
  const paper = editor.locator('.doc-markup-paper');
  await paper.locator('.doc-markup-text', { hasText: 'From the repo.' }).click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(' Saved here.');
  await editor.locator('.doc-editor-status-text', { hasText: /^Saved$/ }).waitFor();
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'detached' });
  await pollFor('the editor save reaches the linked file', BOARD_TIMEOUT_MS, async () => ((await linkedFileText()).includes('Saved here.') ? true : null));
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await linkedCard.locator('.wb-media-link-chip[data-link-state="card-ahead"]', { hasText: 'Not saved to file' }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  assert.ok((await linkedFileText()).includes('Saved here.'), 'undo changes the card, never the file');
  fs.rmSync(linkedFilePath);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: LINKED_DOC_BOX_ID, fields: { title: 'Linked card, file gone' } }] });
  const brokenChip = linkedCard.locator('.wb-media-link-chip[data-link-state="broken"]', { hasText: 'File missing' });
  await brokenChip.waitFor({ timeout: REVIEW_TIMEOUT_MS });
  await linkedCard.locator('.plan-heading', { hasText: /^Linked$/ }).waitFor();
  await clickElement(open, LINKED_DOC_BOX_ID);
  await paper.locator('.doc-markup-text', { hasText: 'From the repo.' }).click();
  await page.keyboard.type(' Lost.');
  await editor.locator('.doc-editor-status-text', { hasText: 'read-only' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await editor.waitFor({ state: 'detached' });
  assert.equal(fs.existsSync(linkedFilePath), false, 'a broken link never writes the file');
  await selectBoxByTitle(open, LINKED_DOC_BOX_ID);
  await inspect.getByRole('button', { name: 'Unlink this card from its file', exact: true }).click();
  await brokenChip.waitFor({ state: 'detached' });
  await linkStatus.filter({ hasText: 'Not linked' }).waitFor();
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: LINKED_DOC_BOX_ID }] });
  await linkedCard.waitFor({ state: 'detached' });
}

async function verifyLinkedBoardSheet(open: OpenBoard, worktreePath: string): Promise<void> {
  const { page, panel, boardId } = open;
  const linkedFilePath = path.join(worktreePath, LINKED_SHEET_PATH);
  fs.mkdirSync(path.dirname(linkedFilePath), { recursive: true });
  fs.writeFileSync(linkedFilePath, LINKED_SHEET_REPO_TEXT);
  const boardCopyMedia = await uploadBoardDoc(page, 'team,q1\nboard copy,1\n', 'linked-sheet.csv');
  assert.equal(boardCopyMedia.kind, 'sheet', 'the board keeps a CSV upload as a sheet');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: LINKED_SHEET_BOX_ID, title: 'Linked sheet', place: { at: { x: 40, y: 700 } }, media: boardCopyMedia } }] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  const sheetCard = panel.locator(`.wb-media[data-box-id="${LINKED_SHEET_BOX_ID}"]`);
  await sheetCard.locator('.wb-media-sheet-table td', { hasText: 'board copy' }).waitFor();
  await selectBoxByTitle(open, LINKED_SHEET_BOX_ID);
  const inspect = panel.locator('.wb-inspect');
  await openMoreIn(inspect);
  await inspect.getByRole('textbox', { name: 'Linked file path, relative to the code session worktree', exact: true }).fill(LINKED_SHEET_PATH);
  await inspect.getByRole('button', { name: 'Link this card to the file', exact: true }).click();
  await sheetCard.locator('.wb-media-sheet-table td', { hasText: 'Platform, core' }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  await inspect.locator('.wb-inspect-link-status').filter({ hasText: 'In sync with the file' }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  await deselectAll(open);
  await clickElement(open, LINKED_SHEET_BOX_ID);
  const sheetEditor = page.locator('.wb-sheet-editor');
  const infraCell = sheetEditor.locator('revogr-data .rgCell', { hasText: /^1200$/ });
  await infraCell.waitFor();
  const sheetFill = await sheetEditor.evaluate((node) => {
    const boardHost = node.parentElement?.querySelector(':scope > .wb-canvas')?.getBoundingClientRect();
    const shown = node.getBoundingClientRect();
    return { isInBoardHost: node.parentElement?.classList.contains('boards-view') ?? false, matchesHost: !!boardHost && Math.abs(shown.width - boardHost.width) <= 1 && Math.abs(shown.height - boardHost.height) <= 1, isPageInert: [...document.body.children].some((child) => child instanceof HTMLElement && child.inert) };
  });
  assert.deepEqual(sheetFill, { isInBoardHost: true, matchesHost: true, isPageInert: false }, 'a clicked sheet card fills the board pane and leaves the rest of the page usable');
  assert.equal(await sheetEditor.getByRole('button', { name: 'Full screen', exact: true }).count(), 1, 'the sheet viewer offers a Full screen button');
  await infraCell.dblclick();
  await sheetEditor.locator('revogr-edit input').fill('9999');
  await page.keyboard.press('Escape');
  await sheetEditor.locator('revogr-edit').waitFor({ state: 'detached' });
  assert.deepEqual([await sheetEditor.count(), await infraCell.count(), await sheetEditor.locator('.wb-sheet-editor-status').textContent()], [1, 1, ''], 'Escape in a cell drops that cell edit and leaves the sheet open with nothing unsaved');
  await infraCell.dblclick();
  await sheetEditor.locator('revogr-edit input').fill('1400');
  await page.keyboard.press('Enter');
  await sheetEditor.getByRole('button', { name: 'Save', exact: true }).click();
  await sheetEditor.locator('.wb-sheet-editor-status', { hasText: /^Saved$/ }).waitFor();
  assert.equal(fs.readFileSync(linkedFilePath, 'utf8'), LINKED_SHEET_REPO_TEXT.replace('infra,1200', 'infra,1400'), 'a cell edit rewrites only its own record and keeps every other byte of the file');
  await sheetEditor.getByRole('button', { name: 'Close', exact: true }).click();
  await sheetEditor.waitFor({ state: 'detached' });
  await sheetCard.locator('.wb-media-sheet-table td', { hasText: /^1400$/ }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  const capRowText = 'row,0123456789,abcdefghijklmnopqrstuvwxyz\n';
  const capRowCount = Math.floor((BOARD_SHEET_CAP_BYTES - SHEET_AT_CAP_HEADER.length) / capRowText.length);
  fs.writeFileSync(linkedFilePath, `${SHEET_AT_CAP_HEADER}${capRowText.repeat(capRowCount)}`);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: LINKED_SHEET_BOX_ID, fields: { title: 'Linked sheet at the cap' } }] });
  await sheetCard.locator('.wb-media-sheet-table th', { hasText: 'digits' }).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  const openedAtMs = Date.now();
  await clickElement(open, LINKED_SHEET_BOX_ID);
  await sheetEditor.locator('revogr-data .rgCell', { hasText: 'abcdefghijklmnopqrstuvwxyz' }).first().waitFor();
  const openMs = Date.now() - openedAtMs;
  assert.ok(openMs < SHEET_AT_CAP_OPEN_BUDGET_MS, `a sheet at the ${BOARD_SHEET_CAP_BYTES / 1024} KiB cap (${capRowCount} rows) opens in ${openMs} ms, inside ${SHEET_AT_CAP_OPEN_BUDGET_MS} ms`);
  console.log(`[boards] sheet at cap: ${capRowCount} rows opened in ${openMs} ms`);
  await page.keyboard.press('Escape');
  await sheetEditor.waitFor({ state: 'detached' });
  fs.rmSync(linkedFilePath);
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: LINKED_SHEET_BOX_ID }] });
  await sheetCard.waitFor({ state: 'detached' });
}

async function uploadBoardFile(page: Page, fileBase64: string, uploadName: string) {
  const uploadReply: unknown = await page.evaluate(async ({ assetRoute, base64, name }) => {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const response = await fetch(assetRoute, { method: 'POST', body: bytes, headers: { 'content-type': 'application/octet-stream', 'x-glimmervoid-upload-name': name } });
    const reply: unknown = await response.json();
    return reply;
  }, { assetRoute: WHITEBOARD_ASSET_ROUTE, base64: fileBase64, name: uploadName });
  return BoardMediaUploadReply.parse(uploadReply).media;
}

async function verifyBoardWorkbook(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const workbook = workbookUtils.book_new();
  workbookUtils.book_append_sheet(workbook, workbookUtils.aoa_to_sheet([['team', 'q1'], ['infra', 1200]]), 'Budget');
  workbookUtils.book_append_sheet(workbook, workbookUtils.aoa_to_sheet([['note'], ['ship it']]), 'Notes');
  const workbookBase64: unknown = writeWorkbook(workbook, { type: 'base64', bookType: 'xlsx' });
  assert.ok(typeof workbookBase64 === 'string');
  const workbookMedia = await uploadBoardFile(page, workbookBase64, 'book.xlsx');
  assert.deepEqual([workbookMedia.kind, workbookMedia.sheets], ['sheet', ['Budget', 'Notes']], 'the board keeps an XLSX upload as a sheet with its sheet names');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'box', id: WORKBOOK_BOX_ID, title: 'Workbook', place: { at: { x: 40, y: 700 } }, media: workbookMedia } }] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  await panel.locator(`.wb-media[data-box-id="${WORKBOOK_BOX_ID}"] .wb-media-sheet-table td`, { hasText: /^infra$/ }).waitFor();
  await deselectAll(open);
  await clickElement(open, WORKBOOK_BOX_ID);
  const sheetEditor = page.locator('.wb-sheet-editor');
  await sheetEditor.locator('revogr-data .rgCell', { hasText: /^1200$/ }).waitFor();
  assert.deepEqual(await sheetEditor.getByRole('tab').allTextContents(), ['Budget', 'Notes'], 'a workbook opens with a tab per sheet');
  await sheetEditor.getByRole('tab', { name: 'Notes', exact: true }).click();
  await sheetEditor.locator('revogr-data .rgCell', { hasText: /^ship it$/ }).waitFor();
  await sheetEditor.locator('revogr-data .rgCell', { hasText: /^ship it$/ }).dblclick();
  assert.deepEqual([await sheetEditor.locator('revogr-edit').count(), await sheetEditor.getByRole('button', { name: 'Save', exact: true }).isVisible()], [0, false], 'a workbook is read-only and offers no save');
  await page.keyboard.press('Escape');
  await sheetEditor.waitFor({ state: 'detached' });
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: WORKBOOK_BOX_ID }] });
  await boardWithout(open, 'the workbook check cleans up', (element) => element.id === WORKBOOK_BOX_ID);
}

async function verifyBoardDeck(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const deckMedia = await uploadBoardFile(page, fs.readFileSync(DECK_FIXTURE_PATH).toString('base64'), 'board-deck.pptx');
  assert.deepEqual([deckMedia.kind, deckMedia.width, deckMedia.height], ['deck', 960, 540], 'the board keeps a PPTX upload as a 16:9 deck');
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    { op: 'add', element: { kind: 'box', id: DECK_BOX_ID, title: 'Deck', place: { at: { x: 40, y: 1300 } }, media: deckMedia } },
    { op: 'add', element: { kind: 'box', id: WIRED_DECK_BOX_ID, title: 'Next deck', place: { at: { x: 1200, y: 1300 } }, media: deckMedia } },
    { op: 'add', element: { kind: 'wire', id: 'deck-wire', from: DECK_BOX_ID, to: WIRED_DECK_BOX_ID } },
  ] });
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  await deselectAll(open);
  const deckRequests: string[] = [];
  page.on('request', (request) => {
    if (request.frame() !== page.mainFrame()) deckRequests.push(request.url());
  });
  await clickElement(open, DECK_BOX_ID);
  const deckFrame = page.frameLocator('iframe.wb-image-viewer-deck');
  const counter = deckFrame.locator('#deck-counter');
  await counter.filter({ hasText: /^1 \/ 3$/ }).waitFor();
  await deckFrame.getByText('Board deck', { exact: true }).waitFor();
  const steps: [string, string][] = [['ArrowRight', '2 / 3'], ['End', '3 / 3'], ['ArrowLeft', '2 / 3'], ['Home', '1 / 3'], ['PageDown', '2 / 3'], ['PageUp', '1 / 3']];
  for (const [key, expectedCounter] of steps) {
    await page.keyboard.press(key);
    await counter.filter({ hasText: new RegExp(`^${expectedCounter}$`) }).waitFor();
  }
  const download = page.waitForEvent('download');
  await page.locator('.wb-image-viewer').getByRole('button', { name: 'Download', exact: true }).click();
  assert.equal((await download).suggestedFilename(), 'board-deck.pptx', 'Download saves the original deck under its file name');
  assert.deepEqual(deckRequests.filter((url) => !url.startsWith('blob:') && !url.startsWith('data:') && url !== 'about:srcdoc'), [], 'the deck frame fetches nothing over the network');
  await deckFrame.locator('#deck-stage').click();
  await page.keyboard.press('ArrowRight');
  await counter.filter({ hasText: /^2 \/ 3$/ }).waitFor();
  await page.keyboard.press('End');
  await counter.filter({ hasText: /^3 \/ 3$/ }).waitFor();
  await page.keyboard.press('ArrowRight');
  await page.locator('.wb-image-viewer .dialog-title', { hasText: 'Next deck' }).waitFor();
  await page.frameLocator('iframe.wb-image-viewer-deck').locator('#deck-counter').filter({ hasText: /^1 \/ 3$/ }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.wb-image-viewer').waitFor({ state: 'detached' });
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: 'deck-wire' }, { op: 'remove', id: DECK_BOX_ID }, { op: 'remove', id: WIRED_DECK_BOX_ID }] });
  await boardWithout(open, 'the deck check cleans up', (element) => element.id === DECK_BOX_ID || element.id === WIRED_DECK_BOX_ID);
}

function drawnMediaUrlOf(element: BoardElement): string {
  assert.ok(element.kind === 'box' && element.media, `${element.id} carries media`);
  const drawnFilename = boardMediaDrawnFilename(element.media);
  assert.ok(drawnFilename, `${element.id} has a drawn picture`);
  return `${WHITEBOARD_ASSET_ROUTE}/${drawnFilename}`;
}

const PRESENTED_BOX_IDS = ['present-first', 'present-second', 'present-third'] as const;
const PRESENT_NOTE_ID = 'present-note';

async function presentedBoxIsCentred(open: OpenBoard, boxId: string): Promise<void> {
  const viewportBox = await open.panel.locator('.wb-viewport').boundingBox();
  assert.ok(viewportBox, 'the presenting viewport has a box');
  const viewportCentre = { x: viewportBox.x + viewportBox.width / 2, y: viewportBox.y + viewportBox.height / 2 };
  await pollFor(`Present fits the camera on ${boxId}`, BOARD_TIMEOUT_MS, async () => {
    const boxCentre = centerOf(await screenRectOf(open, boxId));
    return Math.abs(boxCentre.x - viewportCentre.x) < 4 && Math.abs(boxCentre.y - viewportCentre.y) < 4 ? true : null;
  });
}

async function verifyPresentWiredCards(open: OpenBoard): Promise<void> {
  const { page, panel, boardId } = open;
  const [firstId, secondId, thirdId] = PRESENTED_BOX_IDS;
  const wireIds = ['present-wire-one', 'present-wire-two', 'present-note-wire'];
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [
    { op: 'add', element: { kind: 'box', id: firstId, title: 'First slide', place: { at: { x: 40, y: -6000 } } } },
    { op: 'add', element: { kind: 'box', id: secondId, title: 'Second slide', place: { at: { x: 900, y: -6000 } } } },
    { op: 'add', element: { kind: 'box', id: thirdId, title: 'Third slide', place: { at: { x: 40, y: -5400 } } } },
    { op: 'add', element: { kind: 'wire', id: wireIds[0], from: firstId, to: secondId } },
    { op: 'add', element: { kind: 'wire', id: wireIds[1], from: secondId, to: thirdId } },
    { op: 'add', element: { kind: 'box', id: PRESENT_NOTE_ID, title: 'Note on the second slide', shape: 'note', place: { at: { x: 1300, y: -6000 } } } },
    { op: 'add', element: { kind: 'wire', id: wireIds[2], from: PRESENT_NOTE_ID, to: secondId, dashed: true } },
  ] });
  await elementWhere(open, 'the slideshow boxes reach the board', (element) => element.id === thirdId);
  await deselectAll(open);
  const canvas = panel.locator('.wb-canvas');
  await openBoardMenuItem(page, panel, 'Present');
  await canvas.and(page.locator('[data-presenting="true"]')).waitFor();
  assert.equal(await panel.locator('.wb-top').isVisible(), false, 'Present hides the board toolbars');
  await presentedBoxIsCentred(open, firstId);
  const steps: [string, string][] = [['ArrowRight', secondId], ['Space', thirdId], ['ArrowRight', thirdId], ['ArrowLeft', secondId], ['PageUp', firstId], ['ArrowDown', secondId]];
  for (const [key, expectedBoxId] of steps) {
    await page.keyboard.press(key);
    await presentedBoxIsCentred(open, expectedBoxId);
  }
  await page.keyboard.press('Escape');
  await canvas.and(page.locator('[data-presenting="false"]')).waitFor();
  await panel.locator('.wb-top').waitFor();
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [...wireIds, ...PRESENTED_BOX_IDS, PRESENT_NOTE_ID].map((id) => ({ op: 'remove', id })) });
  await boardWithout(open, 'the Present check cleans up', (element) => PRESENTED_BOX_IDS.some((boxId) => boxId === element.id));
}

async function verifyDroppedPicture(open: OpenBoard): Promise<void> {
  const { page, panel } = open;
  await panel.locator('.wb-canvas').evaluate(async (canvas) => {
    const painted = document.createElement('canvas');
    painted.width = 2400;
    painted.height = 1200;
    const pen = painted.getContext('2d');
    if (pen) pen.fillStyle = '#c084fc';
    pen?.fillRect(0, 0, 2400, 1200);
    const pngBlob = await new Promise<Blob | null>((resolve) => painted.toBlob(resolve, 'image/png'));
    if (!pngBlob) throw new Error('the browser painted no png');
    const transfer = new DataTransfer();
    transfer.items.add(new File([pngBlob], 'dropped-shot.png', { type: 'image/png' }));
    const canvasRect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: canvasRect.left + 60, clientY: canvasRect.top + 300 }));
  });
  const picture = await elementWhere(open, 'the dropped picture box', titled('dropped-shot'));
  await open.panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
  await open.panel.locator('.wb-inspect').waitFor({ state: 'hidden' });
  const drawnUrl = drawnMediaUrlOf(picture);
  assert.match(drawnUrl, /\/[0-9a-f]{64}\.preview\.webp$/, 'a dropped png wider than 1024 draws from its preview');
  const served = await page.evaluate(async (url) => {
    const status = (await fetch(url)).status;
    const preview = new Image();
    preview.src = url;
    await preview.decode();
    return { status, width: preview.naturalWidth };
  }, drawnUrl);
  assert.deepEqual(served, { status: 200, width: 1024 }, 'a dropped picture draws from the served, capped preview');
  const pictureRect = await screenRectOf(open, picture.id);
  const pictureCenter = centerOf(pictureRect);
  assert.equal(await cursorAt(open, pictureCenter), 'zoom-in', 'a picture shows the zoom-in cursor');
  await page.mouse.click(pictureCenter.x, pictureCenter.y);
  const viewer = page.locator('.wb-image-viewer');
  const enlarged = viewer.locator('img.wb-image-viewer-picture');
  await enlarged.waitFor();
  const naturalWidth = await enlarged.evaluate(async (node) => (node instanceof HTMLImageElement ? node.decode().then(() => node.naturalWidth) : 0));
  assert.equal(naturalWidth, 2400, 'a clicked picture opens the original at its own size');
  assert.ok(await enlarged.evaluate((node) => node instanceof HTMLImageElement && node.src.endsWith('.png')), 'a clicked picture opens the original png');
  await untilAnimationsSettle(viewer);
  const fill = await viewer.evaluate((node) => {
    const boardHost = node.parentElement?.querySelector(':scope > .wb-canvas')?.getBoundingClientRect();
    const shown = node.getBoundingClientRect();
    return { isInBoardHost: node.parentElement?.classList.contains('boards-view') ?? false, matchesHost: !!boardHost && Math.abs(shown.width - boardHost.width) <= 1 && Math.abs(shown.height - boardHost.height) <= 1, isPageInert: [...document.body.children].some((child) => child instanceof HTMLElement && child.inert) };
  });
  assert.deepEqual(fill, { isInBoardHost: true, matchesHost: true, isPageInert: false }, 'a clicked card fills the board pane and leaves the rest of the page usable');
  assert.equal(await viewer.getByRole('button', { name: 'Full screen', exact: true }).count(), 1, 'the viewer offers a Full screen button');
  const viewerClose = viewer.locator('.wb-image-viewer-header').getByRole('button', { name: 'Close', exact: true });
  const closeBounds = await viewerClose.boundingBox();
  const enlargedBounds = await enlarged.boundingBox();
  assert.ok(closeBounds && enlargedBounds && closeBounds.y + closeBounds.height <= enlargedBounds.y, 'the viewer puts Close in its header above the picture');
  assert.equal(await viewer.locator('.dialog-actions').count(), 0, 'the viewer has no bottom actions row');
  await verifyViewerWidthHandle(page, enlarged);
  await verifyViewerZoom(page, enlarged, viewerClose);
  await viewerClose.click();
  await viewer.waitFor({ state: 'detached' });
  await verifyGesturesOverMedia(open, picture.id);
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await boardWithout(open, 'undo removes the dropped picture', titled('dropped-shot'));
}

const WIDE_TABLE_WIDTH_PX = 3000;
const PROBE_PAGE_HTML = `<!doctype html><html><body><input aria-label="probe field"><script>
const wideTableHost = document.createElement('div');
wideTableHost.style.height = '40px';
document.body.append(wideTableHost);
addEventListener('load', () => setTimeout(() => wideTableHost.attachShadow({ mode: 'open' }).innerHTML = '<table aria-label="wide table" style="width:${WIDE_TABLE_WIDTH_PX}px"><tr><td>first column</td><td style="text-align:right">last column</td></tr></table>', 1500));
addEventListener('keydown', (event) => event.stopImmediatePropagation(), true);
const readings = {};
try { readings.dom = String(parent.document.body.childElementCount); } catch { readings.dom = 'blocked'; }
try { readings.storage = String(localStorage.length); } catch { readings.storage = 'blocked'; }
try { readings.cookie = document.cookie; } catch { readings.cookie = 'blocked'; }
parent.postMessage({ boardPageProbe: readings }, '*');
</script></body></html>`;

async function webmClipBase64(): Promise<string> {
  const ffmpegPath = resolveFfmpegPath();
  assert.ok(ffmpegPath, 'ffmpeg-static is installed');
  const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'board-clip-'));
  const clipPath = path.join(workDirectory, 'clip.webm');
  await execFileAsync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libvpx', '-c:a', 'libvorbis', '-shortest', '-y', clipPath]);
  const clipBase64 = fs.readFileSync(clipPath).toString('base64');
  fs.rmSync(workDirectory, { recursive: true, force: true });
  return clipBase64;
}

async function dropFileOnCanvas(panel: Locator, file: { name: string; type: string; base64: string }, offset: { x: number; y: number }): Promise<void> {
  await panel.locator('.wb-canvas').evaluate((canvas, { name, type, base64, offsetX, offsetY }) => {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], name, { type }));
    const canvasRect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: canvasRect.left + offsetX, clientY: canvasRect.top + offsetY }));
  }, { ...file, offsetX: offset.x, offsetY: offset.y });
}

async function panTowardTopOfCanvas(panel: Locator, target: Locator): Promise<void> {
  const page = panel.page();
  const canvasBounds = await panel.locator('.wb-canvas').boundingBox();
  const targetBounds = await target.boundingBox();
  assert.ok(canvasBounds && targetBounds);
  await page.mouse.move(canvasBounds.x + canvasBounds.width / 2, canvasBounds.y + canvasBounds.height / 2);
  await page.mouse.wheel(targetBounds.x - (canvasBounds.x + canvasBounds.width / 3), targetBounds.y - (canvasBounds.y + 60));
}

async function verifyBoxAbovePageCoversIt(open: OpenBoard, pageMedia: Locator): Promise<void> {
  const { page, panel } = open;
  const pageMaskOf = () => pageMedia.evaluate((node) => getComputedStyle(node).maskImage || getComputedStyle(node).getPropertyValue('-webkit-mask-image'));
  assert.equal(await pageMaskOf(), 'none', 'a page box with nothing drawn above it is shown whole');
  const canvasBounds = await panel.locator('.wb-canvas').boundingBox();
  const pageBounds = await pageMedia.boundingBox();
  assert.ok(canvasBounds && pageBounds);
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('s');
  const boxAbove = await placeBoxWithTool(open, { x: pageBounds.x - canvasBounds.x + pageBounds.width * 0.7, y: pageBounds.y - canvasBounds.y + pageBounds.height * 0.6 }, 'Above the page');
  await page.waitForFunction(() => /data:image\/svg\+xml/.test(getComputedStyle(document.querySelector('.wb-media[data-media-kind="page"]') ?? document.body).maskImage));
  while ((await boardOf(open)).elements.get(boxAbove.id)) {
    const versionBeforeUndo = (await boardOf(open)).version;
    await panel.getByRole('button', { name: 'Undo', exact: true }).click();
    await pollFor('undo takes back one edit', BOARD_TIMEOUT_MS, async () => ((await boardOf(open)).version !== versionBeforeUndo ? true : null));
  }
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.wb-media[data-media-kind="page"]') ?? document.body).maskImage === 'none');
}

const DIALS_PAGE_HTML = `<!doctype html><script type="application/glimmervoid-params">[{"id":"speed","label":"Speed","kind":"range","min":0,"max":10,"default":4},{"id":"loud","label":"Loud","kind":"toggle"}]</script><input aria-label="dials field"><script>
addEventListener('glimmervoid:params', (event) => parent.postMessage({ boardPageParams: event.detail }, '*'));
</script>`;

async function verifyPageDials(open: OpenBoard): Promise<void> {
  const { page, panel } = open;
  await page.evaluate(() => {
    window.addEventListener('message', (event) => {
      const dialValues: unknown = event.data?.boardPageParams;
      if (dialValues && typeof dialValues === 'object') document.documentElement.dataset.boardPageParams = JSON.stringify(dialValues);
    });
  });
  const postedDialValues = (expected: string) => page.waitForFunction((expectedText) => document.documentElement.dataset.boardPageParams === expectedText, expected, { timeout: BOARD_TIMEOUT_MS });
  await dropFileOnCanvas(panel, { name: 'dials.html', type: 'text/html', base64: Buffer.from(DIALS_PAGE_HTML).toString('base64') }, { x: 200, y: 300 });
  const isDialsPage = (element: BoardElement) => element.kind === 'box' && element.media?.kind === 'page' && element.media.alt === 'dials.html';
  const dialsBox = await elementWhere(open, 'the dropped page with dials', isDialsPage);
  assert.ok(dialsBox.kind === 'box' && dialsBox.shape !== 'icon' && dialsBox.media?.dials.length === 2, 'attach reads the dials the page declares');
  await postedDialValues(JSON.stringify({ speed: 4, loud: false }));
  const dialsMedia = panel.locator(`.wb-media[data-box-id="${dialsBox.id}"]`);
  assert.equal(await dialsMedia.locator('iframe').evaluate((frame) => getComputedStyle(frame).pointerEvents), 'auto', 'the selected page takes the pointer in place');
  const speedDial = panel.locator('[data-field="dial-speed"]');
  await speedDial.evaluate((slider) => {
    if (!(slider instanceof HTMLInputElement)) return;
    slider.value = '7';
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await elementWhere(open, 'a dial change stores the value on the box', (element) => element.id === dialsBox.id && element.kind === 'box' && element.params.speed === 7);
  await postedDialValues(JSON.stringify({ speed: 7, loud: false }));
  await verifyCtrlWheelOverInteractivePageZoomsBoard(open, dialsMedia);
  await page.frameLocator(`.wb-media[data-box-id="${dialsBox.id}"] iframe`).getByLabel('dials field').focus();
  await page.keyboard.press('Escape');
  await page.waitForFunction((boxId) => !document.querySelector(`.wb-media[data-box-id="${boxId}"]`)?.classList.contains('is-interactive'), dialsBox.id, { timeout: BOARD_TIMEOUT_MS });
  assert.equal(await dialsMedia.locator('iframe').evaluate((frame) => getComputedStyle(frame).pointerEvents), 'none', 'Esc inside the page hands the pointer back to the board');
  assert.equal(await dialsMedia.locator('iframe').evaluate((frame) => frame instanceof HTMLElement ? frame.style.width : ''), '1280px', 'a page on a plain box lays out 1280 wide');
  await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [{ op: 'set', id: dialsBox.id, fields: { shape: 'device', device: 'phone' } }] });
  await page.waitForFunction((boxId) => document.querySelector<HTMLElement>(`.wb-media[data-box-id="${boxId}"] iframe`)?.style.width === '393px', dialsBox.id, { timeout: BOARD_TIMEOUT_MS })
    .catch(() => assert.fail('a page on a phone device box lays out at the phone screen width'));
  await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [{ op: 'remove', id: dialsBox.id }] });
  await boardWithout(open, 'the dials page is removed', isDialsPage);
}

const WHEEL_GESTURE_END_WAIT_MS = 400;
const TALL_PAGE_HTML = '<!doctype html><html><body><div style="height:6000px">tall page</div></body></html>';

async function verifyWheelScrollsIdlePage(open: OpenBoard): Promise<void> {
  const { page, panel } = open;
  await dropFileOnCanvas(panel, { name: 'tall.html', type: 'text/html', base64: Buffer.from(TALL_PAGE_HTML).toString('base64') }, { x: 200, y: 300 });
  const isTallPage = (element: BoardElement) => element.kind === 'box' && element.media?.kind === 'page' && element.media.alt === 'tall.html';
  const tallBox = await elementWhere(open, 'the dropped tall page', isTallPage);
  const tallMedia = panel.locator(`.wb-media[data-box-id="${tallBox.id}"]`);
  await tallMedia.locator('iframe').waitFor();
  await deselectAll(open);
  const tallRoot = page.frameLocator(`.wb-media[data-box-id="${tallBox.id}"] iframe`).locator('html');
  await tallRoot.getByText('tall page').waitFor();
  const worldTransform = () => panel.locator('.wb-world').evaluate((world) => world instanceof HTMLElement ? world.style.transform : '');
  const pageScrollTop = () => tallRoot.evaluate(() => document.scrollingElement?.scrollTop ?? 0);
  const tallBounds = await tallMedia.boundingBox();
  assert.ok(tallBounds);
  await page.mouse.move(tallBounds.x + tallBounds.width / 2, tallBounds.y + tallBounds.height / 2);
  const transformBeforeScroll = await worldTransform();
  await page.mouse.wheel(0, 120);
  await pollFor('a wheel over an idle page scrolls the page', BOARD_TIMEOUT_MS, async () => ((await pageScrollTop()) > 0 ? true : null));
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(WHEEL_GESTURE_END_WAIT_MS);
  assert.equal(await worldTransform(), transformBeforeScroll, 'a wheel that scrolls a page leaves the board where it was');
  await tallRoot.evaluate(() => document.scrollingElement?.scrollTo(0, document.scrollingElement.scrollHeight));
  await page.waitForTimeout(WHEEL_GESTURE_END_WAIT_MS);
  await page.mouse.wheel(0, 120);
  await pollFor('a wheel over a page at its end pans the board', BOARD_TIMEOUT_MS, async () => ((await worldTransform()) !== transformBeforeScroll ? true : null));
  await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [{ op: 'remove', id: tallBox.id }] });
  await boardWithout(open, 'the tall page is removed', isTallPage);
}

async function verifyCtrlWheelOverInteractivePageZoomsBoard({ page, panel }: OpenBoard, pageMedia: Locator): Promise<void> {
  const worldScale = () => panel.locator('.wb-world').evaluate((world) => new DOMMatrixReadOnly(getComputedStyle(world).transform).a);
  const waitForFrameFlush = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const scaleBefore = await worldScale();
  const pageBody = page.frameLocator(`.wb-media[data-box-id="${await pageMedia.getAttribute('data-box-id')}"] iframe`).locator('body');
  const pinchOverPage = (deltaY: number) => pageBody.evaluate((body, deltaY) => {
    for (let tick = 0; tick < 20; tick += 1) {
      body.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY, deltaMode: 0, clientX: 20, clientY: 20, bubbles: true, cancelable: true }));
    }
  }, deltaY);
  await pinchOverPage(-2);
  await pollFor('ctrl wheel pinch over an interactive page zooms the board in', BOARD_TIMEOUT_MS, async () => ((await worldScale()) > scaleBefore * 1.45 ? true : null));
  await waitForFrameFlush();
  const scaleAfterPinch = await worldScale();
  assert.ok(
    Math.abs(scaleAfterPinch / scaleBefore - Math.exp(0.4)) < 0.02,
    `20 small Ctrl+wheel pinch events over a page card totaling -40 px zoom by ~exp(0.4) like a browser pinch (got ${(scaleAfterPinch / scaleBefore).toFixed(4)}x)`,
  );
  await pinchOverPage(2);
  await pollFor('a +40 px ctrl wheel pinch back inside the page zooms the board out to where it was', BOARD_TIMEOUT_MS, async () => (Math.abs((await worldScale()) / scaleBefore - 1) < 0.02 ? true : null));
  await pageBody.evaluate((body) => {
    body.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -3, deltaMode: 1, clientX: 20, clientY: 20, bubbles: true, cancelable: true }));
  });
  await pollFor('a 3-line DOM_DELTA_LINE ctrl wheel over an interactive page zooms the board in', BOARD_TIMEOUT_MS, async () => ((await worldScale()) > scaleBefore * 1.05 ? true : null));
  await waitForFrameFlush();
  const scaleAfterLineNotch = await worldScale();
  assert.ok(
    Math.abs(scaleAfterLineNotch / scaleBefore - 1.1) < 0.02,
    `a 3-line DOM_DELTA_LINE Ctrl+wheel notch over a page card zooms by ~1.1x (got ${(scaleAfterLineNotch / scaleBefore).toFixed(4)}x)`,
  );
  await pageBody.evaluate((body) => {
    body.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 3, deltaMode: 1, clientX: 20, clientY: 20, bubbles: true, cancelable: true }));
    parent.postMessage({ type: 'glimmervoid-board-page-gesture', gesture: 'pan', deltaX: 1e308, deltaY: 0 }, '*');
  });
  await pollFor('a +3-line ctrl wheel after the line notch returns the board zoom', BOARD_TIMEOUT_MS, async () => (Math.abs((await worldScale()) / scaleBefore - 1) < 0.001 ? true : null));
  assert.ok(Number.isFinite(await panel.locator('.wb-world').evaluate((world) => new DOMMatrixReadOnly(getComputedStyle(world).transform).e)), 'a page cannot pan the board camera to infinity');
  const worldOffsetX = () => panel.locator('.wb-world').evaluate((world) => new DOMMatrixReadOnly(getComputedStyle(world).transform).e);
  const pageBounds = await pageMedia.boundingBox();
  assert.ok(pageBounds, 'the interactive page has bounds');
  const pressedAt = { x: pageBounds.x + pageBounds.width / 2, y: pageBounds.y + pageBounds.height / 2 };
  for (const [button, expectedShiftX] of [['left', 0], ['right', 60]] as const) {
    const offsetBefore = await worldOffsetX();
    await page.mouse.move(pressedAt.x, pressedAt.y);
    await page.mouse.down({ button });
    await page.mouse.move(pressedAt.x + 60, pressedAt.y, { steps: 6 });
    await page.mouse.up({ button });
    await page.waitForTimeout(100);
    assert.ok(Math.abs((await worldOffsetX()) - offsetBefore - expectedShiftX) < 2, `a ${button} drag inside an interactive page moves the board ${expectedShiftX}px`);
  }
}

async function deselectAll({ page, panel }: OpenBoard): Promise<void> {
  await panel.locator('.wb-viewport').focus();
  await page.keyboard.press('Escape');
}

async function verifyViewerWalksWires(open: OpenBoard, videoBoxId: string, pageBoxId: string | null): Promise<void> {
  const { page, boardId } = open;
  assert.ok(pageBoxId, 'the page box names its id');
  const wireId = 'viewer-walk-wire';
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'add', element: { kind: 'wire', id: wireId, from: videoBoxId, to: pageBoxId } }] });
  await elementWhere(open, 'the walk wire', (element) => element.id === wireId);
  const viewer = page.locator('.wb-image-viewer');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await viewer.locator('iframe.wb-image-viewer-page').count(), 1, 'an arrow with no wired box that way keeps the shown page');
  const shownPage = page.frameLocator('iframe.wb-image-viewer-page');
  await shownPage.getByLabel('probe field').click();
  await page.keyboard.press('ArrowUp');
  await page.waitForTimeout(200);
  assert.equal(await viewer.locator('iframe.wb-image-viewer-page').count(), 1, 'an arrow typed in a field inside the page stays with the field');
  await shownPage.locator('html').click({ position: { x: 3, y: 3 } });
  await page.keyboard.press('ArrowUp');
  await viewer.locator('video.wb-image-viewer-video').waitFor({ timeout: BOARD_TIMEOUT_MS }).catch(() => assert.fail('ArrowUp pressed inside the page walks the wire to the video box drawn above'));
  assert.deepEqual([await viewer.count(), await viewer.locator('iframe.wb-image-viewer-page').count(), await viewer.locator('.dialog-title').textContent()], [1, 0, 'clip.webm'], 'the walk swaps the media and title inside the same viewer');
  await page.keyboard.press('ArrowDown');
  await viewer.locator('iframe.wb-image-viewer-page').waitFor({ timeout: BOARD_TIMEOUT_MS }).catch(() => assert.fail('ArrowDown walks the wire back to the page box'));
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: wireId }] });
  await boardWithout(open, 'the walk check removes its wire', (element) => element.id === wireId);
}

async function verifyLiveMedia(open: OpenBoard): Promise<void> {
  const { page, panel } = open;
  await page.evaluate(() => {
    window.addEventListener('message', (event) => {
      const readings: unknown = event.data?.boardPageProbe;
      if (readings && typeof readings === 'object') document.documentElement.dataset.boardPageProbe = JSON.stringify(readings);
    });
  });
  await dropFileOnCanvas(panel, { name: 'clip.webm', type: 'video/webm', base64: await webmClipBase64() }, { x: 40, y: 260 });
  const isClip = (element: BoardElement) => element.kind === 'box' && element.media?.kind === 'video' && element.media.alt === 'clip.webm';
  const clip = await elementWhere(open, 'the dropped video box', isClip);
  assert.equal(await panel.locator('.wb-media[data-media-kind="video"], video').count(), 0, 'a video box draws only its first frame on the board');
  const posterBounds = await screenRectOf(open, clip.id);
  await page.mouse.click(posterBounds.x + posterBounds.width / 3, posterBounds.y + posterBounds.height / 3);
  const viewer = page.locator('.wb-image-viewer');
  const viewerVideo = viewer.locator('video.wb-image-viewer-video');
  await viewerVideo.waitFor();
  await page.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>('video.wb-image-viewer-video');
    return Boolean(video && !video.paused && video.currentTime > 0);
  });
  assert.deepEqual(await viewerVideo.evaluate((video) => video instanceof HTMLVideoElement && [video.controls, video.muted]), [true, false], 'a click on a video box plays it full size with controls and sound');
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  const worldTransform = () => panel.locator('.wb-world').evaluate((world) => world instanceof HTMLElement ? world.style.transform : '');
  const transformBeforePan = await worldTransform();
  const videoBounds = await screenRectOf(open, clip.id);
  await page.mouse.move(videoBounds.x + 10, videoBounds.y + 10);
  await page.mouse.wheel(0, 40);
  assert.notEqual(await worldTransform(), transformBeforePan, 'a wheel over a video box pans the board');

  await dropFileOnCanvas(panel, { name: 'probe.html', type: 'text/html', base64: Buffer.from(PROBE_PAGE_HTML).toString('base64') }, { x: 40, y: 480 });
  const pageMedia = panel.locator('.wb-media[data-media-kind="page"]');
  await pageMedia.waitFor();
  await deselectAll(open);
  await panTowardTopOfCanvas(panel, pageMedia);
  const pageFrame = pageMedia.locator('iframe.wb-media-page');
  assert.equal(await pageFrame.getAttribute('sandbox'), 'allow-scripts allow-forms', 'a page box renders in a sandbox without same-origin');
  await page.waitForFunction(() => Boolean(document.documentElement.dataset.boardPageProbe));
  await deselectAll(open);
  assert.deepEqual(JSON.parse(await page.evaluate(() => document.documentElement.dataset.boardPageProbe ?? '{}')), { dom: 'blocked', storage: 'blocked', cookie: 'blocked' }, 'a page box cannot read the dashboard DOM, storage or cookies');
  assert.equal(await pageFrame.evaluate((frame) => getComputedStyle(frame).pointerEvents), 'none', 'an idle page ignores the pointer');
  const idlePageBounds = await pageMedia.boundingBox();
  assert.ok(idlePageBounds);
  const cursorOverPage = await cursorAt(open, { x: idlePageBounds.x + idlePageBounds.width / 2, y: idlePageBounds.y + idlePageBounds.height / 2 });
  assert.equal(cursorOverPage, 'zoom-in', 'a page box shows the zoom-in cursor like a picture');
  await page.mouse.click(idlePageBounds.x + idlePageBounds.width / 2, idlePageBounds.y + idlePageBounds.height / 2);
  const viewerPage = viewer.locator('iframe.wb-image-viewer-page');
  await viewerPage.waitFor();
  assert.equal(await viewerPage.getAttribute('sandbox'), 'allow-scripts allow-forms', 'a click on a page box opens it full size in the same sandbox');
  assert.notEqual(await viewerPage.evaluate((frame) => getComputedStyle(frame).pointerEvents), 'none', 'the full size page takes the pointer');
  await verifyWidePageFitsWhole(page, viewerPage);
  await verifyViewerWidthHandle(page, viewerPage);
  await verifyViewerPageZoom(page, viewerPage);
  await page.frameLocator('iframe.wb-image-viewer-page').getByLabel('probe field').click();
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached', timeout: 5000 }).catch(() => assert.fail('Esc closes the full size page while focus is inside the page'));
  await page.mouse.click(idlePageBounds.x + idlePageBounds.width / 2, idlePageBounds.y + idlePageBounds.height / 2);
  await viewerPage.waitFor({ timeout: 5000 }).catch(() => assert.fail('a second click on the page opens it full size again'));
  await verifyViewerWalksWires(open, clip.id, await pageMedia.getAttribute('data-box-id'));
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached', timeout: 5000 });
  assert.equal(await panel.locator('.wb-media button').count(), 0, 'a page box carries no overlay buttons');
  await verifyBoxAbovePageCoversIt(open, pageMedia);
  await pageFrame.evaluate((frame) => {
    frame.dataset.loadedOnce = '';
  });
  await deselectAll(open);
  const pageBounds = await pageMedia.boundingBox();
  assert.ok(pageBounds);
  await page.mouse.move(pageBounds.x + pageBounds.width / 3, pageBounds.y + pageBounds.height / 3);
  await page.mouse.down();
  await page.mouse.move(pageBounds.x + pageBounds.width / 3 + 40, pageBounds.y + pageBounds.height / 3 + 20, { steps: 8 });
  await page.mouse.up();
  const movedBounds = await pageMedia.boundingBox();
  assert.ok(movedBounds);
  assert.ok(movedBounds.x - pageBounds.x > 10, `dragging a page box moves it, moved ${movedBounds.x - pageBounds.x}px`);
  assert.equal(await pageFrame.getAttribute('data-loaded-once'), '', 'moving a page box keeps its loaded page instead of reloading it');
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await pageMedia.waitFor({ state: 'detached' });
  await panel.getByRole('button', { name: 'Undo', exact: true }).click();
  await boardWithout(open, 'undo removes the dropped video', isClip);
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
}

function viewerScaleOf(media: Locator): Promise<number> {
  return media.evaluate(async (node) => {
    await new Promise((settled) => requestAnimationFrame(() => requestAnimationFrame(settled)));
    const transform = getComputedStyle(node.closest('.wb-image-viewer-sheet') ?? node).transform;
    return transform === 'none' ? 1 : new DOMMatrixReadOnly(transform).a;
  });
}

async function untilSheetWidthOf(page: Page, expectedWidth: number, message: string): Promise<void> {
  const lastWidth = await page.locator('.wb-image-viewer-sheet').evaluate((sheet, expected) => new Promise<number>((resolve) => {
    const giveUpAt = performance.now() + 3000;
    const check = () => {
      const width = sheet.getBoundingClientRect().width;
      if (Math.abs(width - expected) < 2 || performance.now() > giveUpAt) {
        resolve(width);
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  }), expectedWidth);
  assert.ok(Math.abs(lastWidth - expectedWidth) < 2, `${message} (width ${lastWidth}, expected ${expectedWidth})`);
}

async function verifyViewerWidthHandle(page: Page, media: Locator): Promise<void> {
  const viewer = page.locator('.wb-image-viewer');
  const widthHandle = viewer.locator('.sheet-width-handle');
  await viewer.evaluate((dialog) => Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  const fullWidth = (await viewer.locator('.wb-image-viewer-sheet').boundingBox())?.width;
  const handleBounds = await widthHandle.boundingBox();
  assert.ok(fullWidth && fullWidth > 600 && handleBounds, 'the viewer shows a width handle on the media edge');
  const grip = { x: handleBounds.x + handleBounds.width / 2, y: handleBounds.y + handleBounds.height / 2 };
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(grip.x - 300, grip.y, { steps: 6 });
  await page.mouse.up();
  await untilSheetWidthOf(page, fullWidth - 300, 'dragging the width handle narrows the media by the drag');
  assert.ok(((await media.boundingBox())?.width ?? 0) <= fullWidth - 299, 'the media fits inside its narrowed width');
  assert.equal(await viewerScaleOf(media), 1, 'dragging the width handle leaves the zoom at fit');
  const narrowedMedia = await media.boundingBox();
  const narrowedHandle = await widthHandle.boundingBox();
  assert.ok(narrowedMedia && narrowedHandle && narrowedMedia.x + narrowedMedia.width <= narrowedHandle.x + 0.5, 'the width handle sits beside the media, not over its scrollbar or controls');
  const mediaCenter = { x: narrowedMedia.x + narrowedMedia.width / 2, y: narrowedMedia.y + narrowedMedia.height / 2 };
  await page.mouse.move(mediaCenter.x, mediaCenter.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -400);
  await page.keyboard.up('Control');
  await untilScaleOf(media, 1.05, 8, 'a ctrl wheel zooms narrowed media');
  for (let push = 0; push < 6; push += 1) await page.mouse.wheel(1000, 0);
  const pannedRight = await settledBoundsOf(media);
  const stageBounds = await viewer.locator('.wb-image-viewer-stage').boundingBox();
  assert.ok(pannedRight && stageBounds && pannedRight.x + pannedRight.width > stageBounds.x + stageBounds.width / 2, `panning zoomed narrowed media keeps it on the stage (media right ${pannedRight ? pannedRight.x + pannedRight.width : 'none'})`);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, 2000);
  await page.keyboard.up('Control');
  await untilScaleOf(media, 1, 1, 'a ctrl wheel back returns narrowed media to fit');
  await widthHandle.dblclick();
  await untilSheetWidthOf(page, fullWidth, 'a double click on the width handle returns the media to its fitted width');
  assert.equal(await viewerScaleOf(media), 1, 'a double click on the width handle does not zoom');
}

async function verifyWidePageFitsWhole(page: Page, viewerPage: Locator): Promise<void> {
  const wideTable = page.frameLocator('iframe.wb-image-viewer-page').getByRole('table', { name: 'wide table' });
  const stage = page.locator('.wb-image-viewer-stage');
  const fitsWhole = await page.waitForFunction(() => {
    const frame = document.querySelector('iframe.wb-image-viewer-page');
    const stageElement = document.querySelector('.wb-image-viewer-stage');
    return Boolean(frame instanceof HTMLIFrameElement && stageElement && frame.offsetWidth > stageElement.clientWidth);
  }, undefined, { timeout: BOARD_TIMEOUT_MS }).then(() => true, () => false);
  assert.ok(fitsWhole, 'a page wider than the viewer lays out at its content width');
  const pageLayout = await page.frameLocator('iframe.wb-image-viewer-page').locator('html').evaluate((root) => ({ scrollWidth: root.scrollWidth, clientWidth: root.clientWidth }));
  assert.ok(pageLayout.scrollWidth <= pageLayout.clientWidth, `a fitted wide page scrolls no content sideways (${JSON.stringify(pageLayout)})`);
  const tableBounds = await wideTable.boundingBox();
  const stageBounds = await stage.boundingBox();
  assert.ok(tableBounds && stageBounds && tableBounds.x >= stageBounds.x && tableBounds.x + tableBounds.width <= stageBounds.x + stageBounds.width, `a wide table shows whole inside the viewer (table ${JSON.stringify(tableBounds)}, stage ${JSON.stringify(stageBounds)})`);
  assert.ok(((await viewerPage.boundingBox())?.width ?? 0) < (await viewerPage.evaluate((frame) => frame instanceof HTMLElement ? frame.offsetWidth : 0)), 'a fitted wide page is scaled down to the viewer');
}

async function verifyViewerPageZoom(page: Page, viewerPage: Locator): Promise<void> {
  await page.waitForFunction(() => document.querySelector('iframe.wb-image-viewer-page')?.getAnimations({ subtree: true }).length === 0);
  const frameBounds = await viewerPage.boundingBox();
  assert.ok(frameBounds);
  const center = { x: frameBounds.x + frameBounds.width / 2, y: frameBounds.y + frameBounds.height / 2 };
  await page.mouse.move(center.x, center.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await untilScaleOf(viewerPage, 1.05, 8, 'a ctrl wheel inside a full size page zooms it');
  assert.ok(Math.abs(await viewerScaleOf(viewerPage) - 1.1) < 0.001, 'a ctrl wheel inside a full size page zooms the page by the board wheel step');
  const zoomedBounds = await settledBoundsOf(viewerPage);
  await page.mouse.wheel(0, 20);
  await page.waitForFunction((zoomedY) => (document.querySelector('iframe.wb-image-viewer-page')?.getBoundingClientRect().y ?? zoomedY) !== zoomedY, zoomedBounds?.y ?? 0);
  assert.equal(Math.round((zoomedBounds?.y ?? 0) - ((await settledBoundsOf(viewerPage))?.y ?? 0)), 20, 'a plain wheel inside a zoomed page pans it');
  const beforeDrag = await settledBoundsOf(viewerPage);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(center.x, center.y + 15, { steps: 5 });
  await page.mouse.up({ button: 'right' });
  await page.waitForFunction((targetY) => Math.round((document.querySelector('iframe.wb-image-viewer-page')?.getBoundingClientRect().y ?? 0) - targetY) === 0, (beforeDrag?.y ?? 0) + 15, { timeout: BOARD_TIMEOUT_MS }).catch(() => undefined);
  assert.equal(Math.round(((await settledBoundsOf(viewerPage))?.y ?? 0) - (beforeDrag?.y ?? 0)), 15, 'a right drag inside a zoomed page pans it');
  await viewerPage.evaluate((frame) => new Promise((resolve) => {
    frame.addEventListener('load', resolve, { once: true });
    frame.setAttribute('src', frame.getAttribute('src') ?? '');
  }));
  const beforeReloadWheel = await settledBoundsOf(viewerPage);
  await page.mouse.wheel(0, 10);
  await page.waitForFunction((reloadY) => document.querySelector('iframe.wb-image-viewer-page')?.getBoundingClientRect().y !== reloadY, beforeReloadWheel?.y ?? 0);
  const zoomedPageScale = await viewerScaleOf(viewerPage);
  await page.mouse.dblclick(center.x, center.y);
  await page.waitForTimeout(100);
  assert.equal(await viewerScaleOf(viewerPage), zoomedPageScale, 'a mouse double click inside a zoomed page leaves its zoom alone');
  await doubleTapOn(page, center);
  await untilScaleOf(viewerPage, 1, 1, 'a double tap inside a zoomed page returns it to fit');
  await pinchOn(page, center, 60, 180);
  await untilScaleOf(viewerPage, 2.01, 8, 'a two finger pinch inside a full size page zooms it');
  await doubleTapOn(page, center);
  await untilScaleOf(viewerPage, 1, 1, 'a double tap inside a zoomed page returns it to fit');
}

async function untilScaleOf(media: Locator, leastScale: number, mostScale: number, message: string): Promise<void> {
  const lastScale = await media.evaluate((element, [least, most]) => new Promise<number>((resolve) => {
    const giveUpAt = performance.now() + 3000;
    const check = () => {
      const scale = new DOMMatrixReadOnly(getComputedStyle(element.closest('.wb-image-viewer-sheet') ?? element).transform).a;
      if ((scale >= least && scale <= most) || performance.now() > giveUpAt) {
        resolve(scale);
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  }), [leastScale, mostScale]);
  assert.ok(lastScale >= leastScale && lastScale <= mostScale, `${message} (scale ${lastScale})`);
}

async function doubleTapOn(page: Page, point: { x: number; y: number }): Promise<void> {
  const touchSession = await page.context().newCDPSession(page);
  try {
    for (let tap = 0; tap < 2; tap += 1) {
      await touchSession.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...point, id: 1 }] });
      await touchSession.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
  } finally {
    await touchSession.detach();
  }
}

export async function pinchOn(page: Page, center: { x: number; y: number }, fromGap: number, toGap: number): Promise<void> {
  const touchSession = await page.context().newCDPSession(page);
  const pointsAt = (gap: number) => [{ x: center.x - gap / 2, y: center.y, id: 1 }, { x: center.x + gap / 2, y: center.y, id: 2 }];
  try {
    await touchSession.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pointsAt(fromGap) });
    for (let step = 1; step <= 6; step += 1) await touchSession.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pointsAt(fromGap + ((toGap - fromGap) * step) / 6) });
    await touchSession.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await touchSession.detach();
  }
}

async function settledBoundsOf(media: Locator): ReturnType<Locator['boundingBox']> {
  await viewerScaleOf(media);
  return media.boundingBox();
}

async function verifyViewerZoom(page: Page, media: Locator, viewerClose: Locator): Promise<void> {
  const fitted = await settledBoundsOf(media);
  await viewerClose.evaluate((node) => Promise.all((node.closest('.dialog')?.getAnimations({ subtree: true }) ?? []).map((animation) => animation.finished)));
  const closeBefore = JSON.stringify(await viewerClose.boundingBox());
  assert.ok(fitted && closeBefore, 'the viewer media and Close have bounds');
  const center = { x: fitted.x + fitted.width / 2, y: fitted.y + fitted.height / 2 };
  await page.mouse.move(center.x, center.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  assert.ok(Math.abs((await viewerScaleOf(media)) - 1.1) < 0.01, 'a ctrl wheel over viewer media zooms it one board step');
  assert.equal(JSON.stringify(await viewerClose.boundingBox()), closeBefore, 'zooming the media leaves the viewer header alone');
  const beforePan = await settledBoundsOf(media);
  await page.mouse.wheel(0, 20);
  const afterPan = await settledBoundsOf(media);
  assert.ok(beforePan && afterPan && Math.abs(beforePan.y - afterPan.y - 20) < 1.5, 'a plain wheel pans zoomed media');
  const zoomedMediaScale = await viewerScaleOf(media);
  await page.mouse.dblclick(center.x, center.y);
  await page.waitForTimeout(100);
  assert.equal(await viewerScaleOf(media), zoomedMediaScale, 'a mouse double click on zoomed media leaves its zoom alone');
  await doubleTapOn(page, center);
  await untilScaleOf(media, 1, 1, 'a double tap on zoomed media returns it to fit');
  await doubleTapOn(page, center);
  await untilScaleOf(media, 2, 2, 'a double tap at fit zooms the media to 2x');
  const beforeDrag = await settledBoundsOf(media);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x - 80, center.y, { steps: 5 });
  await page.mouse.up();
  const afterDrag = await settledBoundsOf(media);
  assert.ok(beforeDrag && afterDrag && Math.abs(beforeDrag.x - afterDrag.x - 80) < 1.5, 'a left drag pans zoomed media');
  for (const [panButton, dragX] of [['right', -80], ['middle', 80]] as const) {
    const beforePanDrag = await settledBoundsOf(media);
    await page.mouse.move(center.x, center.y);
    await page.mouse.down({ button: panButton });
    await page.mouse.move(center.x + dragX, center.y, { steps: 5 });
    await page.mouse.up({ button: panButton });
    const afterPanDrag = await settledBoundsOf(media);
    assert.ok(beforePanDrag && afterPanDrag && Math.abs(afterPanDrag.x - beforePanDrag.x - dragX) < 1.5, `a ${panButton} drag pans zoomed media, as it pans the board`);
  }
  const isZoomedContextMenuCancelled = await media.evaluate((node) => !node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })));
  assert.ok(isZoomedContextMenuCancelled, 'zoomed media keeps the browser context menu off its pan drag');
  await doubleTapOn(page, center);
  await untilScaleOf(media, 1, 1, 'a double tap on dragged media returns it to fit');
  await page.mouse.wheel(0, 40);
  assert.equal(await viewerScaleOf(media), 1, 'zoom never goes below fit');
  await pinchOn(page, center, 60, 180);
  assert.ok((await viewerScaleOf(media)) > 2, 'a two finger pinch over viewer media zooms it');
  assert.equal(JSON.stringify(await viewerClose.boundingBox()), closeBefore, 'a pinch leaves the viewer header alone');
  await verifyViewerZoomEdges(page, media, viewerClose, center);
}

async function verifyViewerZoomEdges(page: Page, media: Locator, viewerClose: Locator, center: { x: number; y: number }): Promise<void> {
  const viewport = page.viewportSize();
  assert.ok(viewport, 'the page has a viewport');
  await page.setViewportSize({ width: Math.round(viewport.width * 0.6), height: Math.round(viewport.height * 0.6) });
  const stageCovered = await media.evaluate(async (node) => {
    await new Promise((settled) => requestAnimationFrame(() => requestAnimationFrame(settled)));
    const mediaRect = node.getBoundingClientRect();
    const stageRect = node.parentElement?.getBoundingClientRect();
    return Boolean(stageRect && mediaRect.left <= stageRect.left + 1 && mediaRect.top <= stageRect.top + 1 && mediaRect.right >= stageRect.right - 1 && mediaRect.bottom >= stageRect.bottom - 1);
  });
  await page.setViewportSize(viewport);
  assert.ok(stageCovered, 'zoomed media still covers the stage after the viewer shrinks');
  const closeBounds = await viewerClose.boundingBox();
  assert.ok(closeBounds, 'Close has bounds');
  const isHeaderZoomCancelled = await viewerClose.evaluate((node) => {
    const zoomWheel = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
    node.dispatchEvent(zoomWheel);
    return zoomWheel.defaultPrevented;
  });
  assert.ok(isHeaderZoomCancelled, 'a ctrl wheel over the viewer header never zooms the dashboard');
  await doubleTapOn(page, center);
  await untilScaleOf(media, 1, 1, 'a double tap on pinched media returns it to fit');
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(closeBounds.x - 40, closeBounds.y + closeBounds.height / 2, { steps: 4 });
  await page.mouse.up();
  await page.mouse.move(center.x, center.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  const beforeHover = await settledBoundsOf(media);
  await page.mouse.move(center.x - 100, center.y, { steps: 4 });
  const afterHover = await settledBoundsOf(media);
  assert.deepEqual(afterHover, beforeHover, 'moving the mouse with no button held never pans the media');
}

async function verifyGesturesOverMedia(open: OpenBoard, pictureId: string): Promise<void> {
  const { page, panel } = open;
  const resting = await screenRectOf(open, pictureId);
  const anchor = { x: resting.x + resting.width / 4, y: resting.y + resting.height / 2 };
  await page.mouse.move(anchor.x, anchor.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  const zoomed = await screenRectOf(open, pictureId);
  assert.ok(Math.abs(zoomed.width / resting.width - 1.1) < 0.01, 'a ctrl wheel over a picture zooms the board one step');
  assert.ok(Math.abs(zoomed.x + (anchor.x - resting.x) * 1.1 - anchor.x) < 1.5, 'zooming keeps the point under the pointer still');
  await page.mouse.wheel(0, 60);
  const panned = await screenRectOf(open, pictureId);
  assert.ok(Math.abs(zoomed.y - panned.y - 60) < 1.5, 'a wheel over a picture pans the board');
  const versionBeforeDrag = (await boardOf(open)).version;
  await page.mouse.move(panned.x + panned.width / 2, panned.y + panned.height / 2);
  await page.mouse.down();
  await page.mouse.move(panned.x + panned.width / 2 + 120, panned.y + panned.height / 2, { steps: 6 });
  await page.mouse.up();
  await pollFor('dragging a picture box saves its move', BOARD_TIMEOUT_MS, async () => ((await boardOf(open)).version !== versionBeforeDrag ? true : null));
  const dragged = await screenRectOf(open, pictureId);
  assert.ok(Math.abs(dragged.x - panned.x - 120) < 2, 'dragging a picture box moves it with the pointer');
  assert.equal(await page.locator('.wb-image-viewer').count(), 0, 'dragging a picture does not open the viewer');
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
}

async function renameOpenBoard(page: Page, panel: Locator, currentTitle: string, typedTitle: string, finishKey: 'Enter' | 'Escape'): Promise<void> {
  await panel.locator('.wb-board-title', { hasText: currentTitle }).click();
  await panel.getByRole('textbox', { name: 'Board title', exact: true }).fill(typedTitle);
  await page.keyboard.press(finishKey);
  const expectedTitle = finishKey === 'Enter' ? typedTitle : currentTitle;
  await panel.getByRole('button', { name: expectedTitle, exact: true }).waitFor();
  assert.equal(await panel.getByRole('textbox', { name: 'Board title', exact: true }).count(), 0);
}

async function openBoardMenuItem(page: Page, panel: Locator, itemName: string): Promise<void> {
  await panel.getByRole('button', { name: 'Board actions', exact: true }).click();
  await page.getByRole('menuitem', { name: itemName, exact: true }).click();
}

async function createBoardFromView(page: Page, panel: Locator, boardTitle: string): Promise<void> {
  const emptyNewBoard = panel.locator('.wb-empty').getByRole('button', { name: 'new board', exact: true });
  if (await emptyNewBoard.isVisible()) await emptyNewBoard.click();
  if (!(await page.getByRole('textbox', { name: 'Board title', exact: true }).isVisible())) await openBoardMenuItem(page, panel, 'New board');
  await submitTextDialog(page, 'Board title', boardTitle, 'Create board');
  await openBoardTitle(panel, boardTitle).waitFor();
}

export function openBoardTitle(panel: Locator, boardTitle: string): Locator {
  return panel.locator('.wb-board-title', { hasText: boardTitle });
}

export async function controlReplyOf(page: Page, type: string, payload: Record<string, unknown>): Promise<unknown> {
  return page.evaluate(async ({ type, payload }) => {
    const tokenReply: unknown = await fetch('/control-token', { credentials: 'same-origin', cache: 'no-store' }).then((response) => response.json());
    const token = typeof tokenReply === 'object' && tokenReply !== null && 'token' in tokenReply && typeof tokenReply.token === 'string' ? tokenReply.token : '';
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${location.host}/control?token=${encodeURIComponent(token)}`);
    const requestId = `harness-${type}-${Date.now()}-${Math.random()}`;
    return new Promise<unknown>((resolve, reject) => {
      socket.addEventListener('open', () => socket.send(JSON.stringify({ type, requestId, ...payload })));
      socket.addEventListener('error', () => reject(new Error(`${type} could not reach the control socket`)));
      socket.addEventListener('message', (event) => {
        const reply: unknown = JSON.parse(String(event.data));
        if (typeof reply !== 'object' || reply === null || !('requestId' in reply) || reply.requestId !== requestId) return;
        socket.close();
        if ('ok' in reply && reply.ok === true) {
          resolve(reply);
          return;
        }
        reject(new Error(`${type} was refused: ${JSON.stringify(reply)}`));
      });
    });
  }, { type, payload });
}

async function boardIdTitled(page: Page, boardTitle: string): Promise<string> {
  const boardId = await page.evaluate(async (title) => {
    const tokenReply: unknown = await fetch('/control-token', { credentials: 'same-origin', cache: 'no-store' }).then((response) => response.json());
    const token = typeof tokenReply === 'object' && tokenReply !== null && 'token' in tokenReply && typeof tokenReply.token === 'string' ? tokenReply.token : '';
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${location.host}/control?token=${encodeURIComponent(token)}`);
    return new Promise<string | null>((resolve) => {
      socket.addEventListener('error', () => resolve(null));
      socket.addEventListener('close', () => resolve(null));
      socket.addEventListener('message', (event) => {
        const message: unknown = JSON.parse(String(event.data));
        if (typeof message !== 'object' || message === null || !('type' in message) || message.type !== 'whiteboards-snapshot' || !('boards' in message) || !Array.isArray(message.boards)) return;
        socket.close();
        const titled = message.boards.filter((board: unknown) => typeof board === 'object' && board !== null && 'title' in board && board.title === title && 'id' in board);
        const last: unknown = titled[titled.length - 1];
        resolve(typeof last === 'object' && last !== null && 'id' in last && typeof last.id === 'string' ? last.id : null);
      });
    });
  }, boardTitle);
  assert.ok(boardId, `the board list names ${boardTitle}`);
  return boardId;
}

async function verifyPhoneHoldDrag(page: Page, panel: Locator, boardTitle: string): Promise<void> {
  const open: OpenBoard = { page, panel, boardId: await boardIdTitled(page, boardTitle) };
  await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'lift-box', title: 'Lift me', place: { at: { x: 40, y: 40 } } } }] });
  await elementWhere(open, 'the box to lift is on the board', (element) => element.id === 'lift-box');
  const pointOfLiftBox = async () => {
    const stored = (await boardOf(open)).elements.get('lift-box');
    assert.ok(stored?.kind === 'box');
    return pointOfBox(stored);
  };
  const before = await pointOfLiftBox();
  const pannedRect = await screenRectOf(open, 'lift-box');
  await dragOnScreen(open, { x: pannedRect.x + 80, y: pannedRect.y + pannedRect.height / 2 }, { x: pannedRect.x + 20, y: pannedRect.y + pannedRect.height / 2 + 60 });
  assert.deepEqual(await pointOfLiftBox(), before, 'a plain drag on a box pans and leaves the box where it was');
  const rect = await screenRectOf(open, 'lift-box');
  const pressedAt = { x: rect.x + 80, y: rect.y + rect.height / 2 };
  await page.mouse.move(pressedAt.x, pressedAt.y);
  await page.mouse.down();
  await page.waitForTimeout(450);
  await page.mouse.move(pressedAt.x - 60, pressedAt.y + 80, { steps: 8 });
  await page.mouse.up();
  await pollFor('touch and hold lifts the box and the drag moves it', BOARD_TIMEOUT_MS, async () => {
    const after = await pointOfLiftBox();
    return after && before && after.x < before.x - 10 && after.y > before.y + 10 ? true : null;
  });
  const liftedRect = await screenRectOf(open, 'lift-box');
  const widthBefore = liftedRect.width;
  await dragOnScreen(open, { x: liftedRect.x + liftedRect.width, y: liftedRect.y + liftedRect.height }, { x: liftedRect.x + liftedRect.width + 60, y: liftedRect.y + liftedRect.height + 30 });
  assert.equal((await screenRectOf(open, 'lift-box')).width, widthBefore, 'a lifted box on phone does not resize from its corner');
  await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [{ op: 'remove', id: 'lift-box' }] });
  await boardWithout(open, 'the lifted box is gone', (element) => element.id === 'lift-box');
}

export async function createBoardOverControl(page: Page, boardTitle: string, project?: string): Promise<string> {
  return CreatedReply.parse(await controlReplyOf(page, 'whiteboard-create', { title: boardTitle, ...(project ? { project } : {}) })).summary.id;
}

export function projectBoardToggle(page: Page, project: string): Locator {
  return page.locator(`.focus-rail .session-group-header[data-path="${project}"]`).getByRole('button', { name: 'Project board', exact: true });
}

export async function createLoneBoard(page: Page, boardTitle: string): Promise<{ boardId: string; toggle: Locator }> {
  const project = `/lone-board/${boardTitle.replaceAll(/[^a-zA-Z0-9]+/g, '-')}`;
  const boardId = await createBoardOverControl(page, boardTitle, project);
  return { boardId, toggle: projectBoardToggle(page, project) };
}

async function openBoardBesideSession(page: Page, sessionId: string, boardTitle: string): Promise<void> {
  await page.evaluate(async ({ id, title }) => {
    const storeUrl = '/whiteboard/board-store.ts';
    const chipsUrl = '/whiteboard/board-chips.ts';
    const store = await import(storeUrl) as { boardSummariesOf: () => readonly { id: string; title: string }[] };
    const chips = await import(chipsUrl) as { openBoardForSession: (boardId: string, sessionId: string) => void };
    const board = store.boardSummariesOf().find((summary) => summary.title === title);
    if (!board) throw new Error(`no board titled ${title}`);
    chips.openBoardForSession(board.id, id);
  }, { id: sessionId, title: boardTitle });
}

async function waitForBoardBesideSession(center: Locator, boardTitle: string): Promise<void> {
  await openBoardTitle(center, boardTitle).waitFor({ state: 'attached' });
  assert.equal(await openBoardTitle(center, boardTitle).isVisible(), false, 'the pane beside a session drops the board title');
}

export async function showBoardInFocus(page: Page, sessionId: string, boardTitle: string): Promise<Locator> {
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await openBoardBesideSession(page, sessionId, boardTitle);
  await page.locator('#focus-pane-board').waitFor({ state: 'visible' });
  const center = page.locator('#focus-center');
  await waitForBoardBesideSession(center, boardTitle);
  return center;
}

async function submitTextDialog(page: Page, label: string, value: string, confirmLabel: string): Promise<void> {
  await page.getByRole('textbox', { name: label, exact: true }).fill(value);
  await page.getByRole('button', { name: confirmLabel, exact: true }).click();
}

const PHONE_BOARDS_MENU_ITEM = '.phone-nav-more-menu [data-screen="boards"]';

export async function openPhoneBoards(page: Page): Promise<void> {
  await page.locator('button.phone-nav-item[aria-expanded]').click();
  await page.locator(PHONE_BOARDS_MENU_ITEM).click();
}

export async function verifyBoards(page: Page, layout: Layout, sessionId: string): Promise<void> {
  await page.locator('#loading-screen').waitFor({ state: 'hidden' });
  if (layout === 'phone') {
    const navButtonLabels = await page.locator('.phone-nav > .phone-nav-item:not([hidden]) .phone-nav-label').allTextContents();
    assert.deepEqual(navButtonLabels, ['Focus', 'Session', 'Display', 'More']);
    await openPhoneBoards(page);
    assert.equal(await page.locator(PHONE_BOARDS_MENU_ITEM).getAttribute('aria-current'), 'page');
  }
  const boardTitle = `Ingest plan ${layout}`;
  const desktopBoard = layout === 'desktop' ? await openDesktopBoard(page, sessionId, boardTitle) : null;
  const panel = desktopBoard?.panel ?? page.locator('.boards-view');
  await panel.waitFor({ state: 'visible' });
  if (layout === 'phone') await verifyEmptyStateImportRefusal(page, panel);
  if (layout === 'phone') await createBoardFromView(page, panel, boardTitle);
  await panel.locator('.wb-viewport').waitFor({ state: 'visible' });
  if (layout === 'phone') {
    await panel.getByRole('button', { name: 'Board actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'New board', exact: true }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: 'Board settings', exact: true }).isVisible(), false, 'phone hides the properties panel, so the menu offers no board settings');
    await page.keyboard.press('Escape');
    await verifyPhoneHoldDrag(page, panel, boardTitle);
  }
  if (desktopBoard) {
    const open = desktopBoard;
    assert.equal(await panel.locator('.wb-inspect').isVisible(), false, 'no properties panel covers the canvas with nothing selected');
    const canvasBounds = await panel.locator('.wb-canvas').boundingBox();
    const titleIslandBounds = await panel.getByRole('toolbar', { name: 'Board', exact: true }).boundingBox();
    const viewIslandBounds = await panel.getByRole('toolbar', { name: 'View', exact: true }).boundingBox();
    assert.ok(canvasBounds && titleIslandBounds && viewIslandBounds);
    assert.ok(titleIslandBounds.y + titleIslandBounds.height <= canvasBounds.y, 'the board menu, name and version sit in the Board pane header, above the canvas');
    assert.ok(viewIslandBounds.y + viewIslandBounds.height <= canvasBounds.y, 'Fit, Undo and Redo sit in the Board pane header, above the canvas');
    await pickToolByKey(open, 's');
    assert.equal(await activeToolOf(panel), 'note', 'S picks the note tool');
    const toolHint = panel.locator('.wb-tool-hint');
    await toolHint.filter({ hasText: 'Click or drag on the board to place a note' }).waitFor();
    const parseFeed = await placeBoxWithTool(open, { x: 60, y: 60 }, 'Parse feed');
    assert.equal(await activeToolOf(panel), 'select', 'the tool returns to select after one placement');
    assert.equal(await toolHint.isVisible(), false, 'the hint line hides once the select tool is back');
    await panel.locator('.wb-viewport').focus();
    await page.keyboard.press('Escape');
    await panel.locator('.wb-inspect').waitFor({ state: 'hidden' });
    await verifyKeyboardEditing(open, parseFeed.id);
    if (desktopBoard) await verifyDragPlacement(open);
    if (desktopBoard) await verifyClipboard(open);
    if (desktopBoard) await verifySnapping(open);
    if (desktopBoard) await verifyFrameDrag(open);
    if (desktopBoard) await verifyCardLinks(open);
    if (desktopBoard) await verifyContextMenu(open, parseFeed.id);
    if (desktopBoard) await verifyEraser(open, parseFeed.id);
    if (desktopBoard) await verifyRemovedAuthoringEdits(open, parseFeed.id);
    await verifyStacking(open, parseFeed.id);
    await verifyNoteShapes(open);
    await verifyPageDials(open);
    await verifyWheelScrollsIdlePage(open);
    await verifyDroppedPicture(open);
    await verifyLiveMedia(open);
    if (desktopBoard) await verifyBoardDoc(open);
    if (desktopBoard) await verifyWideTableDoc(open);
    if (desktopBoard) await verifyPenMarkedDoc(open);
    if (desktopBoard) await verifyScreenplayDoc(open);
    const isComicMonoLoaded = await page.evaluate(async () => {
      await document.fonts.ready;
      return document.fonts.check('700 16px ComicMono');
    });
    assert.equal(isComicMonoLoaded, true);
    const canvasBox = await panel.locator('.wb-canvas').boundingBox();
    const boxOutline = await screenRectOf(open, parseFeed.id);
    assert.ok(canvasBox);
    assert.ok(boxOutline.x >= canvasBox.x && boxOutline.y >= canvasBox.y, 'the box starts inside the canvas');
    assert.ok(boxOutline.x + boxOutline.width <= canvasBox.x + canvasBox.width && boxOutline.y + boxOutline.height <= canvasBox.y + canvasBox.height, 'the box ends inside the canvas');
    await clickElement(open, parseFeed.id);
    const noteTitleInput = panel.locator('.wb-inspect').getByRole('textbox', { name: 'Title', exact: true });
    await noteTitleInput.fill('Parse and store');
    await page.keyboard.press('Enter');
    const sourceBox = await elementWhere(open, 'the renamed note', titled('Parse and store'));
    const sourcePoint = sourceBox.kind === 'box' ? pointOfBox(sourceBox) : null;
    assert.ok(sourcePoint, 'the renamed note has a point');
    await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [
      { op: 'add', element: { kind: 'box', id: 'index-rows', title: 'Index rows', place: { at: { x: sourcePoint.x, y: sourcePoint.y + 200 } } } },
      { op: 'add', element: { kind: 'wire', id: 'index-wire', from: sourceBox.id, to: 'index-rows' } },
    ] });
    const targetBox = await elementWhere(open, 'an agent puts a box on the board', titled('Index rows'));
    await panel.locator('.wb-viewport').focus();
    for (const removedToolKey of ['r', 'd', 'o', 'a', 'l', 't', 'i', 'm']) {
      await page.keyboard.press(removedToolKey);
      assert.equal(await panel.locator('.wb-viewport').getAttribute('data-tool'), 'select', `the ${removedToolKey} key picks no tool`);
    }
    await page.keyboard.press('s');
    const priorArt = await placeBoxWithTool(open, { x: 40, y: 440 }, 'Prior art');
    assert.ok(priorArt.kind === 'box' && priorArt.shape === 'note', 'the S key places a note');
    await verifyBoxStaysWhereDropped(open, priorArt.id, 'a note placed with the S key');
    await page.keyboard.press('Escape');
    const sourceRect = await screenRectOf(open, sourceBox.id);
    await page.mouse.move(sourceRect.x + sourceRect.width / 2, sourceRect.y + sourceRect.height / 2);
    const bottomEdge = { x: sourceRect.x + sourceRect.width / 2, y: sourceRect.y + sourceRect.height - 1 };
    assert.equal(await cursorAt(open, bottomEdge), 'move', 'the bottom edge middle of a hovered box moves it, with no wire port');
    const wire = await elementWhere(open, 'the wire an agent drew', (element) => element.kind === 'wire' && element.from === sourceBox.id && element.to === targetBox.id);
    const restingPath = await wirePathOf(open, wire.id);
    const restingTarget = await screenRectOf(open, targetBox.id);
    const versionBeforeDrop = (await boardOf(open)).version;
    await page.mouse.move(restingTarget.x + restingTarget.width / 2, restingTarget.y + restingTarget.height / 2);
    await page.mouse.down();
    await page.mouse.move(restingTarget.x + restingTarget.width / 2 + 260, restingTarget.y + restingTarget.height / 2 + 40, { steps: 8 });
    await page.mouse.up();
    await pollFor('dropping the dragged box saves its move', BOARD_TIMEOUT_MS, async () => ((await boardOf(open)).version !== versionBeforeDrop ? true : null));
    const draggedPath = await wirePathOf(open, wire.id);
    assert.notEqual(draggedPath, restingPath, 'moving a box reroutes its wire');
    const stepHistory = async (label: string, press: () => Promise<void>, expectedPath: string) => {
      const versionBefore = (await boardOf(open)).version;
      await press();
      await pollFor(label, BOARD_TIMEOUT_MS, async () => ((await boardOf(open)).version !== versionBefore ? true : null));
      assert.equal(await wirePathOf(open, wire.id), expectedPath, label);
    };
    await panel.locator('.wb-viewport').focus();
    await stepHistory('undo puts the dragged box back', () => page.keyboard.press('ControlOrMeta+z'), restingPath);
    await stepHistory('redo moves it again', () => page.keyboard.press('ControlOrMeta+Shift+z'), draggedPath);
    await stepHistory('the undo button steps back like Ctrl+Z', () => panel.getByRole('button', { name: 'Undo', exact: true }).click(), restingPath);
    await panel.locator('.wb-viewport').focus();
    const inspect = panel.locator('.wb-inspect');
    await page.keyboard.press('Escape');
    await inspect.waitFor({ state: 'hidden' });
    await openBoardMenuItem(page, panel, 'Board settings');
    await inspect.getByRole('heading', { name: 'Board', exact: true }).waitFor();
    await inspect.getByRole('combobox', { name: 'Code session', exact: true }).waitFor();
    assert.equal(await inspect.locator('[data-field="board-title"]').count(), 0, 'board settings carry no title field; rename stays on the board menu and the title click');
    assert.equal(await inspect.getByRole('textbox', { name: 'Legend label for plain wires', exact: true }).getAttribute('placeholder'), 'not shown', 'the legend offers one label per wire style the board uses, its default as the placeholder');
    assert.equal(await inspect.locator('[data-field^="legend-"]').count(), 1, 'a board with only plain wires offers one legend label');
    await page.keyboard.press('Escape');
    await inspect.waitFor({ state: 'hidden' });
    await panel.getByRole('button', { name: 'Board actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Delete board', exact: true }).waitFor();
    assert.equal(await page.getByRole('menuitemradio').count(), 0, 'the board menu holds only board actions, never a board list');
    await page.keyboard.press('Escape');
    await clickElement(open, targetBox.id);
    await inspect.getByRole('heading', { name: 'Index rows', exact: true }).waitFor();
    assert.equal(await inspect.getByRole('textbox', { name: 'Title', exact: true }).count(), 0, 'the properties panel offers no title input for a non-note box');
    assert.equal(await inspect.getByRole('group', { name: 'Shape', exact: true }).count(), 0, 'the properties panel offers no shape picker');
    assert.equal(await inspect.getByRole('group', { name: 'Style', exact: true }).count(), 0, 'the properties panel offers no style rows');
    assert.equal(await inspect.getByRole('button', { name: 'Box icon', exact: true }).count(), 0, 'the properties panel offers no icon picker');
    const isTargetWith = (isMatch: (box: Extract<BoardElement, { kind: 'box' }>) => boolean) => (element: BoardElement) => element.id === targetBox.id && element.kind === 'box' && isMatch(element);
    await openMoreIn(inspect);
    const borderlessBox = inspect.getByRole('checkbox', { name: 'Borderless', exact: true });
    await borderlessBox.check();
    await elementWhere(open, 'the box dropped its card', isTargetWith((box) => box.shape === 'box' && box.borderless === true));
    await inspect.getByRole('combobox', { name: 'Step', exact: true }).focus();
    await page.keyboard.press('ControlOrMeta+z');
    await elementWhere(open, 'undo right after a panel change takes the card back', isTargetWith((box) => box.borderless !== true));
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await elementWhere(open, 'redo drops the card again', isTargetWith((box) => box.borderless === true));
    await inspect.getByRole('combobox', { name: 'Change', exact: true }).selectOption({ label: 'Renamed' });
    await elementWhere(open, 'a relabeled box keeps its old title', isTargetWith((box) => box.change === 'relabeled' && box.was === 'Index rows'));
    assert.ok(layoutBoard(await boardOf(open)).legend.some((row) => row.label === 'renamed, old title struck through'), 'the legend explains a relabeled box');
    await inspect.getByRole('button', { name: 'Add a ref to this box', exact: true }).click();
    const refField = inspect.getByRole('textbox', { name: 'Ref 1', exact: true });
    await refField.fill('src/feed.ts#L2');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.boards-view .wb-inspect [data-field="ref-0"]')?.value === 'src/feed.ts#L2');
    await inspect.getByRole('combobox', { name: 'Change', exact: true }).focus();
    await page.keyboard.press('ControlOrMeta+z');
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('.boards-view .wb-inspect [data-field="ref-0"]')?.value === 'README.md');
    assert.equal(await inspect.getByRole('button', { name: 'Add a line to this box', exact: true }).count(), 0, 'the properties panel offers no line editor');
    const step = await addPlanStep(open, { x: 60, y: 260 }, 'Index the diffs');
    await panel.locator('.wb-viewport').focus();
    await page.keyboard.press('Escape');
    await inspect.waitFor({ state: 'hidden' });
    await clickElement(open, step.id);
    assert.equal(await isMoreOpenIn(inspect), true, 'More stays open across selections once the operator opens it');
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('.boards-view .wb-inspect [data-field="step"]')?.value === 'planned');
    await inspect.getByRole('combobox', { name: 'Step', exact: true }).selectOption({ label: 'Landed' });
    await elementWhere(open, 'the landed step', (element) => element.id === step.id && element.kind === 'box' && element.step?.status === 'landed');
    await panel.locator('.wb-viewport').focus();
    await page.keyboard.press('Escape');
    await inspect.waitFor({ state: 'hidden' });
    await verifyBoxStaysWhereDropped(open, step.id, 'a plan step');
    await openBoardMenuItem(page, panel, 'Board settings');
    await inspect.getByRole('heading', { name: 'Board', exact: true }).waitFor({ timeout: 3000 });
    await verifyPairedSessionDisconnect(page, panel);
  }
  assert.equal(await panel.getByRole('button', { name: 'Fit', exact: true }).isVisible(), true);
  assert.equal(await openBoardTitle(panel, boardTitle).count(), 1);
  await verifyBoardFileRoundTrip(page, panel, boardTitle);
  if (layout === 'desktop') await verifyMoveOnLargeBoard(page);
  if (layout === 'phone') await verifyPhoneBoardsOpensShownSessionBoard(page, panel, sessionId, boardTitle);
}

async function verifyPhoneBoardsOpensShownSessionBoard(page: Page, panel: Locator, sessionId: string, unconnectedBoardTitle: string): Promise<void> {
  const connectedBoardTitle = `Connected plan ${sessionId.slice(0, 8)}`;
  const connectedBoardId = await createBoardOverControl(page, connectedBoardTitle);
  await controlReplyOf(page, 'whiteboard-connect', { boardId: connectedBoardId, sessionId });
  await openBoardTitle(panel, unconnectedBoardTitle).waitFor();
  await page.getByRole('button', { name: 'Focus', exact: true }).click();
  await page.locator(`section.phone-screen[data-screen="board"] .session-row[data-id="${sessionId}"]`).click();
  await page.locator('section.phone-screen[data-screen="terminal"]').waitFor({ state: 'visible' });
  await openPhoneBoards(page);
  await openBoardTitle(panel, connectedBoardTitle).waitFor();
  assert.equal(await panel.locator('.wb-presence').isVisible(), false, 'the phone board header shows no connected count');
}

async function verifyEmptyStateImportRefusal(page: Page, panel: Locator): Promise<void> {
  const damagedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'board-file-')), 'damaged.glimmerboard');
  fs.writeFileSync(damagedPath, 'not a board file');
  const chooserOpened = page.waitForEvent('filechooser');
  await panel.locator('.wb-empty').getByRole('button', { name: 'import board', exact: true }).click();
  await (await chooserOpened).setFiles(damagedPath);
  await panel.locator('.wb-empty .wb-empty-status').getByText('this is not a Glimmervoid board file').waitFor();
}

async function verifyBoardFileRoundTrip(page: Page, panel: Locator, boardTitle: string): Promise<void> {
  const downloadStarted = page.waitForEvent('download');
  await openBoardMenuItem(page, panel, 'Export board');
  await page.getByRole('radio', { name: 'Board file, to import elsewhere', exact: true }).check();
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const download = await downloadStarted;
  assert.equal(download.suggestedFilename(), `${boardTitle}.glimmerboard`);
  const savedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'board-file-')), download.suggestedFilename());
  await download.saveAs(savedPath);
  const chooserOpened = page.waitForEvent('filechooser');
  await openBoardMenuItem(page, panel, 'Import board');
  await (await chooserOpened).setFiles(savedPath);
  await panel.getByText(`Imported ${download.suggestedFilename()}`).waitFor();
  assert.equal(await openBoardTitle(panel, boardTitle).count(), 1);
  assert.equal(await panel.getByRole('button', { name: `${boardTitle} (2)`, exact: true }).count(), 0);
}

async function verifyPairedSessionDisconnect(page: Page, panel: Locator): Promise<void> {
  const sessionIsland = panel.getByRole('toolbar', { name: 'Session', exact: true });
  const disconnect = sessionIsland.getByRole('button', { name: /^Disconnect / });
  await disconnect.click();
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await disconnect.waitFor({ state: 'hidden' });
  await sessionIsland.getByText('is not connected to this board').waitFor();
}

async function verifyTitleRenameOnLoneBoard(page: Page, boardTitle: string, toggle: Locator): Promise<void> {
  const panel = page.locator('#focus-center');
  await toggle.click();
  await openBoardTitle(panel, boardTitle).waitFor();
  const renamedTitle = `${boardTitle} renamed`;
  await renameOpenBoard(page, panel, boardTitle, renamedTitle, 'Enter');
  await renameOpenBoard(page, panel, renamedTitle, 'discarded title', 'Escape');
  await renameOpenBoard(page, panel, renamedTitle, boardTitle, 'Enter');
}

async function dragBoardToHalfWidth(page: Page): Promise<void> {
  const center = await page.locator('#focus-center').boundingBox();
  const divider = await page.locator('.pane-divider[aria-orientation="vertical"]').boundingBox();
  assert.ok(center && divider);
  await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2);
  await page.mouse.down();
  await page.mouse.move(center.x + center.width / 2, divider.y + divider.height / 2, { steps: 5 });
  await page.mouse.up();
  await pollFor('the board takes half the center', BOARD_TIMEOUT_MS, async () => {
    const pane = await page.locator('#focus-pane-board').boundingBox();
    return pane && Math.abs(pane.width - center.width / 2) < 20 ? true : null;
  });
}

async function openDesktopBoard(page: Page, sessionId: string, boardTitle: string): Promise<OpenBoard> {
  assert.equal(await page.locator('#tab-boards').isVisible(), false, 'Boards has no desktop header tab; boards live in Focus');
  const { boardId, toggle } = await createLoneBoard(page, boardTitle);
  await verifyTitleRenameOnLoneBoard(page, boardTitle, toggle);
  await controlReplyOf(page, 'whiteboard-connect', { boardId, sessionId });
  const panel = await showBoardInFocus(page, sessionId, boardTitle);
  await dragBoardToHalfWidth(page);
  return { page, panel, boardId };
}

async function verifyTagsFollow(header: Locator, leadingLabel: Locator, message: string): Promise<void> {
  const deadlineMs = Date.now() + 3000;
  let gapAfterLabelPx = Number.NaN;
  while (Date.now() < deadlineMs) {
    const labelBox = await leadingLabel.boundingBox();
    const tagsBox = await header.locator('.session-card-tags').boundingBox();
    if (labelBox && tagsBox) gapAfterLabelPx = tagsBox.x - (labelBox.x + labelBox.width);
    if (gapAfterLabelPx >= 0 && gapAfterLabelPx < 24) return;
    await header.page().waitForTimeout(100);
  }
  assert.fail(`${message} (gap ${gapAfterLabelPx}px)`);
}

async function verifyTerminalHeaderNamesTheTask(terminalWindow: Locator): Promise<void> {
  const header = terminalWindow.locator(':scope > .pane-header .session-card-header');
  const sessionNameLabel = header.locator('.session-name');
  const taskTitle = header.locator('.session-task-title');
  assert.equal(await sessionNameLabel.isVisible(), true, 'with no task title the terminal header names the session');
  await verifyTagsFollow(header, sessionNameLabel, 'with no task title the header tags follow the session name');
  await taskTitle.click();
  await taskTitle.locator('input').fill('Check the pane header');
  await taskTitle.locator('input').press('Enter');
  await taskTitle.filter({ hasText: 'Check the pane header' }).waitFor();
  await sessionNameLabel.waitFor({ state: 'hidden' });
  await verifyTagsFollow(header, taskTitle, 'with a task title the header tags follow the title');
  await taskTitle.click();
  await taskTitle.locator('input').fill('');
  await taskTitle.locator('input').press('Enter');
  await sessionNameLabel.waitFor({ state: 'visible' });
}

export async function verifyBoardPane(page: Page, sessionId: string, projectDirectory: string): Promise<void> {
  const boardTitle = `Pane plan ${sessionId.slice(0, 8)}`;
  const boardId = await createBoardOverControl(page, boardTitle);
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  const card = page.locator(`.session-card[data-id="${sessionId}"]`).first();
  await card.waitFor({ state: 'visible' });
  assert.equal(await page.locator('.pane-layout .pane-group[data-pane="board"]').count(), 0, 'a session with no board shows Terminal only');
  assert.equal(await page.locator('.pane-tab').count(), 0, 'Focus shows no pane tabs');
  const terminalWindow = page.locator('.pane-group[data-pane="terminal"]');
  await controlReplyOf(page, 'whiteboard-connect', { boardId, sessionId });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.pane-layout .pane-group[data-pane="board"]').count(), 0, 'a board connecting to the centered session does not open beside it');
  const projectToggle = projectBoardToggle(page, projectDirectory);
  assert.equal(await projectToggle.getAttribute('aria-pressed'), 'false', 'the project board toggle is not pressed while its board is closed');
  await projectToggle.click();
  await page.locator('#focus-pane-board').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#focus-pane-terminal').isVisible(), true, 'the project board opens beside the focused session of that project');
  assert.equal(await projectToggle.getAttribute('aria-pressed'), 'true', 'the project board toggle is pressed while its board is open');
  assert.equal(await splitBoardTitleOf(page, sessionId), boardTitle, 'the toggle opens the board the project already has');
  await verifyTerminalHeaderNamesTheTask(terminalWindow);
  assert.equal(await page.locator('.focus-rail :is(.session-board-chip, [data-member="board"], [data-board-id])').count(), 0, 'no rail row shows a board');
  const worktreePath = await pollFor('the session worktree', WORKTREE_TIMEOUT_MS, () => findSessionWorktree(projectDirectory));
  await commitFile(worktreePath, UNCOVERED_FILE_NAME, 'changed outside any board ref\n', 'test: a change no board ref covers');
  const panel = page.locator('#focus-center');
  const open: OpenBoard = { page, panel, boardId };
  await verifyBoardToolsInBoardPane(panel, boardTitle);
  const canvasBox = await panel.locator('.wb-canvas').boundingBox();
  const cardBox = await card.boundingBox();
  assert.ok(canvasBox && cardBox);
  assert.ok(canvasBox.x >= cardBox.x + cardBox.width, 'the default layout puts the board right of the terminal');
  await page.waitForFunction((id) => document.querySelector(`#focus-pane-terminal .session-card[data-id="${id}"]`)?.getAttribute('data-grid') === 'exact', sessionId);
  const agentIsland = panel.getByRole('toolbar', { name: 'Session', exact: true });
  assert.equal(await agentIsland.isVisible(), false, 'the session island stays hidden while the session has read every change');
  const centeredSessionName = await card.getAttribute('data-session');
  assert.ok(centeredSessionName);
  assert.equal(await panel.locator('.wb-presence-pill', { hasText: centeredSessionName }).count(), 0, 'the strip does not repeat the centered session as a presence pill');
  const step = await addPlanStep(open, { x: 60, y: 260 }, 'Uncovered change');
  await agentIsland.locator('.wb-session-queued', { hasText: 'queued for' }).waitFor();
  const agentBox = await agentIsland.boundingBox();
  assert.ok(agentBox);
  assert.ok(Math.abs(agentBox.y + agentBox.height - (canvasBox.y + canvasBox.height - 10)) < 2 && Math.abs(agentBox.x - (canvasBox.x + 10)) < 2, 'the session island sits bottom left on the board');
  const islandButtonNames = await agentIsland.getByRole('button').evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent ?? ''));
  assert.ok(islandButtonNames.every((name) => name.startsWith('Disconnect ')), `the session island holds only Disconnect and no send control, since board changes reach the agent with its next prompt; it holds ${islandButtonNames.join(', ')}`);
  const inspect = panel.locator('.wb-inspect');
  await openMoreIn(inspect);
  await inspect.getByRole('button', { name: 'Add a ref to this box', exact: true }).click();
  await inspect.getByRole('textbox', { name: 'Ref 1', exact: true }).fill(UNCOVERED_FILE_NAME);
  await page.keyboard.press('Enter');
  await pollFor('the review flags the uncovered step', REVIEW_TIMEOUT_MS, async () => ((await reviewOf(open)).flaggedStepIds.includes(step.id) ? true : null));
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  const fittedStepBox = await screenRectOf(open, step.id);
  const islandBox = await agentIsland.boundingBox();
  assert.ok(islandBox);
  const spaceAboveStepPx = fittedStepBox.y - canvasBox.y;
  const spaceBelowStepPx = islandBox.y - (fittedStepBox.y + fittedStepBox.height);
  assert.ok(spaceAboveStepPx > 0 && spaceBelowStepPx > 0, 'fit keeps the board clear of the session island');
  await inspect.getByRole('button', { name: `Open ${UNCOVERED_FILE_NAME} in review`, exact: true }).click();
  await page.locator('#tab-focus[aria-selected="true"]').waitFor();
  await page.locator(`.review-reader .review-reader-file[data-path="${UNCOVERED_FILE_NAME}"][aria-current="true"]`).waitFor({ timeout: REVIEW_TIMEOUT_MS });
  await page.keyboard.press('Escape');
  await page.locator('.review-reader').waitFor({ state: 'detached' });
  const toolbarBottoms = await panel.locator('.wb-top-left > .wb-island:not([hidden])').evaluateAll((islands) => islands.map((island) => Math.round(island.getBoundingClientRect().bottom)));
  const detailsStackBox = await panel.locator('.wb-top-right').boundingBox();
  assert.ok(detailsStackBox);
  assert.ok(detailsStackBox.y >= Math.max(...toolbarBottoms), `the details stack starts below every toolbar row, at ${Math.round(detailsStackBox.y)} under toolbar bottoms ${toolbarBottoms.join(', ')}`);
  const narrowViewportBox = await panel.locator('.wb-viewport').boundingBox();
  const narrowInspectBox = await inspect.boundingBox();
  assert.ok(narrowViewportBox && narrowInspectBox);
  const toolbarOverlapPx = Math.max(0, Math.round(Math.max(...toolbarBottoms) - narrowViewportBox.y));
  const inspectOverlapW = Math.max(0, Math.min(narrowInspectBox.x + narrowInspectBox.width, narrowViewportBox.x + narrowViewportBox.width) - Math.max(narrowInspectBox.x, narrowViewportBox.x));
  const inspectOverlapH = Math.max(0, Math.min(narrowInspectBox.y + narrowInspectBox.height, narrowViewportBox.y + narrowViewportBox.height) - Math.max(narrowInspectBox.y, narrowViewportBox.y));
  assert.equal(toolbarOverlapPx, 0, `narrow board pane toolbar must not overlap the viewport (overlaps by ${toolbarOverlapPx} px on ${Math.round(canvasBox.width)} px pane)`);
  assert.equal(Math.round(inspectOverlapW * inspectOverlapH), 0, `narrow board pane selection panel must not cover viewport boxes (overlaps by ${Math.round(inspectOverlapW)}x${Math.round(inspectOverlapH)} px on ${Math.round(canvasBox.width)} px pane)`);
  assert.ok(Math.abs(narrowInspectBox.width - narrowViewportBox.width) <= 2, `narrow board pane selection panel fills the docked strip width (inspect ${Math.round(narrowInspectBox.width)} px vs viewport ${Math.round(narrowViewportBox.width)} px)`);
  await inspect.getByRole('button', { name: 'Delete', exact: true }).click();
  await boardWithout(open, 'the deleted step', (element) => element.id === step.id);
  await inspect.waitFor({ state: 'hidden' });
  const unselectedViewportBox = await panel.locator('.wb-viewport').boundingBox();
  assert.ok(unselectedViewportBox);
  assert.ok(Math.abs((unselectedViewportBox.y + unselectedViewportBox.height) - (canvasBox.y + canvasBox.height)) <= 2, `when selection clears in a narrow pane the viewport reclaims the full height below the toolbar (gap ${Math.round((canvasBox.y + canvasBox.height) - (unselectedViewportBox.y + unselectedViewportBox.height))} px)`);
  await controlReplyOf(page, 'whiteboard-op', { boardId: open.boardId, ops: [{ op: 'add', element: { kind: 'box', id: 'band-step', title: 'Band step', place: 'plan', step: { status: 'building' } } }] });
  const bandStep = await elementWhere(open, 'the step in the build-order band', (element) => element.id === 'band-step');
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  await clickElement(open, bandStep.id);
  await inspect.getByRole('combobox', { name: 'Step', exact: true }).selectOption({ label: 'Not a step' });
  await elementWhere(open, 'the unticked band step keeps its place as a plain box', (element) => element.id === 'band-step' && element.kind === 'box' && element.step === null && pointOfBox(element) !== null);
  await verifyLinkedBoardFolder(open, worktreePath);
  await verifyLinkedBoardDoc(open, worktreePath);
  await verifyLinkedBoardSheet(open, worktreePath);
  await verifyBoardWorkbook(open);
  await verifyBoardDeck(open);
  await verifyPresentWiredCards(open);
  await verifyViewerSurvivesBoardPaneDetach(open, sessionId, projectDirectory);
  await verifyBoardSplitFollowsPicks(page, panel, sessionId, boardTitle);
  await verifyProjectBoardToggle(page, panel, sessionId, projectDirectory);
}

async function verifyViewerSurvivesBoardPaneDetach(open: OpenBoard, sessionId: string, projectDirectory: string): Promise<void> {
  const { page, panel, boardId } = open;
  const otherSessionName = `viewer-detach-${sessionId.slice(0, 8)}`;
  const addedReply = await controlReplyOf(page, 'add-session', { name: otherSessionName, path: projectDirectory, agent: 'shell' });
  const otherSessionId = AddedSessionReply.parse(addedReply).sessionId;
  const otherRow = page.locator(`.focus-rail .session-row[data-id="${otherSessionId}"] .session-row-glyph`).first();
  const boardSessionRow = page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first();
  await otherRow.waitFor();
  const detachCardId = 'viewer-detach-deck';
  const detachDocId = 'viewer-detach-doc';
  const deckMedia = await uploadBoardFile(page, fs.readFileSync(DECK_FIXTURE_PATH).toString('base64'), 'board-deck.pptx');
  const docMedia = await uploadBoardDoc(page, '# Detach doc\n\nStill closable.\n', 'detach-doc.md');
  await controlReplyOf(page, 'whiteboard-op', {
    boardId,
    ops: [
      { op: 'add', element: { kind: 'box', id: detachCardId, title: 'Detach viewer deck', place: { at: { x: 40, y: 1700 } }, media: deckMedia } },
      { op: 'add', element: { kind: 'box', id: detachDocId, title: 'Detach viewer doc', place: { at: { x: 420, y: 1700 } }, media: docMedia } },
    ],
  });
  await page.evaluate(() => {
    const tracker = { delta: 0, add: document.addEventListener.bind(document), remove: document.removeEventListener.bind(document) };
    document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'fullscreenchange') tracker.delta += 1;
      return tracker.add(type, listener, options);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === 'fullscreenchange') tracker.delta -= 1;
      return tracker.remove(type, listener, options);
    }) as typeof document.removeEventListener;
    Reflect.set(window, '__viewerFullscreenTracker', tracker);
  });
  const detachAndReturn = async () => {
    await otherRow.click();
    await page.locator('#focus-pane-board').waitFor({ state: 'detached' });
    await page.evaluate(() => Promise.resolve().then(() => Promise.resolve()));
    await boardSessionRow.click();
    await page.locator('#focus-pane-board').waitFor({ state: 'visible' });
  };
  try {
    await panel.getByRole('button', { name: 'Fit', exact: true }).click();
    await deselectAll(open);
    await clickElement(open, detachCardId);
    const viewer = page.locator('.wb-image-viewer');
    await viewer.locator('iframe.wb-image-viewer-deck').waitFor();
    await detachAndReturn();
    assert.equal(await viewer.locator('.wb-image-viewer-header').isVisible(), true, 'media viewer header survives board pane detach');
    assert.equal(await viewer.locator('iframe.wb-image-viewer-deck').isVisible(), true, 'media viewer content survives board pane detach');
    await viewer.getByRole('button', { name: 'Close', exact: true }).click();
    await viewer.waitFor({ state: 'detached' });
    assert.equal(await panel.locator('.wb-top-left').isVisible(), true, 'closing the recovered media viewer reveals the board toolbar');

    await panel.getByRole('button', { name: 'Fit', exact: true }).click();
    await deselectAll(open);
    await clickElement(open, detachDocId);
    const docEditor = page.locator('.doc-editor');
    await docEditor.locator('.doc-markup-paper').waitFor();
    await detachAndReturn();
    assert.equal(await docEditor.getByRole('button', { name: 'Full screen', exact: true }).isVisible(), true, 'doc editor Full screen button survives board pane detach');
    await docEditor.getByRole('button', { name: 'Close', exact: true }).click();
    await docEditor.waitFor({ state: 'detached' });
    assert.equal(await panel.locator('.wb-top-left').isVisible(), true, 'closing the recovered doc editor reveals the board toolbar');

    const leakedFullscreenListeners = await page.evaluate(() => {
      const tracker = Reflect.get(window, '__viewerFullscreenTracker') as { delta: number } | undefined;
      return tracker?.delta ?? -1;
    });
    assert.equal(leakedFullscreenListeners, 0, 'closing pane viewers disposes all fullscreenchange listeners');
  } finally {
    await page.evaluate(() => {
      const tracker = Reflect.get(window, '__viewerFullscreenTracker') as { add: typeof document.addEventListener; remove: typeof document.removeEventListener } | undefined;
      if (!tracker) return;
      document.addEventListener = tracker.add;
      document.removeEventListener = tracker.remove;
      Reflect.deleteProperty(window, '__viewerFullscreenTracker');
    });
    await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'remove', id: detachCardId }, { op: 'remove', id: detachDocId }] });
    await controlReplyOf(page, 'remove-session', { id: otherSessionId, discardWork: true });
  }
}

export async function verifyRailDrag(page: Page, sessionId: string, projectDirectory: string): Promise<string> {
  const secondSessionName = `rail-drag-second-${sessionId.slice(0, 8)}`;
  const addedReply = await controlReplyOf(page, 'add-session', { name: secondSessionName, path: projectDirectory, agent: 'claude-code', dangerouslySkipPermissions: true });
  const secondSessionId = AddedSessionReply.parse(addedReply).sessionId;
  const firstRow = page.locator(`.focus-rail .session-row[data-id="${sessionId}"]`).first();
  const secondRow = page.locator(`.focus-rail .session-row[data-id="${secondSessionId}"]`).first();
  await secondRow.waitFor();
  const boardTitle = `Rail drag plan ${sessionId.slice(0, 8)}`;
  const boardId = await createBoardOverControl(page, boardTitle);
  await showBoardInFocus(page, sessionId, boardTitle);
  await waitForSplitBoardTitle(page, sessionId, boardTitle);
  await verifyBoardOpenBesideBothSessions(page, { firstSessionId: sessionId, secondSessionId, boardId, boardTitle });
  const railOrder = () => page.locator('.focus-rail .session-row[data-id]').evaluateAll((rows, ids) => rows.map((row) => row.getAttribute('data-id')).filter((id) => id !== null && ids.includes(id)), [sessionId, secondSessionId]);
  assert.deepEqual(await railOrder(), [sessionId, secondSessionId], 'the added session starts below the case session');
  await secondRow.dragTo(firstRow, { targetPosition: { x: 20, y: 2 } });
  await pollFor('the dragged session moves above the case session', BOARD_TIMEOUT_MS, async () => {
    const order = await railOrder();
    return order[0] === secondSessionId ? order : null;
  });
  await verifyShellJoinsSplit(page, sessionId, projectDirectory);
  return 'a board stays open beside both sessions it was opened beside, the session row still reorders, and a shell row dropped on a session joins its split';
}

async function focusSessionOnBoard(page: Page, sessionId: string, boardTitle: string): Promise<void> {
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  await waitForBoardBesideSession(page.locator('#focus-center'), boardTitle);
}

async function verifyBoardOpenBesideBothSessions(page: Page, shared: { firstSessionId: string; secondSessionId: string; boardId: string; boardTitle: string }): Promise<void> {
  const { firstSessionId, secondSessionId, boardId, boardTitle } = shared;
  await controlReplyOf(page, 'whiteboard-connect', { boardId, sessionId: secondSessionId });
  await showBoardInFocus(page, secondSessionId, boardTitle);
  await waitForSplitBoardTitle(page, secondSessionId, boardTitle);
  assert.equal(await splitBoardTitleOf(page, firstSessionId), boardTitle, 'opening the board beside a second session leaves it open beside the first');
  await focusSessionOnBoard(page, secondSessionId, boardTitle);
  await focusSessionOnBoard(page, firstSessionId, boardTitle);
  await focusSessionOnBoard(page, secondSessionId, boardTitle);
  await page.locator('.pane-group[data-pane="board"] > .pane-header').dragTo(page.locator(`.focus-rail .session-row[data-id="${secondSessionId}"]`).first());
  await waitForSplitBoardTitle(page, secondSessionId, null);
  assert.equal(await splitBoardTitleOf(page, firstSessionId), boardTitle, 'closing the board beside one session leaves it open beside the other');
}

async function verifyShellJoinsSplit(page: Page, sessionId: string, projectDirectory: string): Promise<void> {
  const shellName = `rail-drag-shell-${sessionId.slice(0, 8)}`;
  const addedReply = await controlReplyOf(page, 'add-session', { name: shellName, path: projectDirectory, agent: 'shell' });
  const shellId = AddedSessionReply.parse(addedReply).sessionId;
  const shellRow = page.locator(`.focus-rail .session-row[data-id="${shellId}"]`).first();
  const hostRow = page.locator(`.focus-rail .session-row[data-id="${sessionId}"]`).first();
  await shellRow.waitFor();
  await hostRow.click();
  await shellRow.dragTo(hostRow);
  await hostRow.locator('[data-member="shell"]').waitFor();
  await shellRow.waitFor({ state: 'detached' });
  const shellWindow = page.locator('.pane-group[data-pane="shell"]');
  await shellWindow.locator(`:scope > .pane-body > .session-card[data-id="${shellId}"]`).waitFor();
  await shellWindow.locator(':scope > .pane-header .session-card-header').waitFor();
  await page.locator(`.pane-group[data-pane="terminal"] > .pane-body > .session-card[data-id="${sessionId}"]`).waitFor();
  await page.keyboard.press(SHELL_FOCUS_KEY);
  await page.locator(`.pane-group[data-pane="shell"] .session-card[data-id="${shellId}"] textarea:focus`).waitFor();
  await page.keyboard.press(SHELL_FOCUS_KEY);
  await page.locator(`.pane-group[data-pane="terminal"] .session-card[data-id="${sessionId}"] textarea:focus`).waitFor();
  await shellWindow.locator(':scope > .pane-header [data-action="session-menu"]').click();
  await page.locator('.session-menu').waitFor();
  assert.equal(await shellWindow.locator(':scope > .pane-header [data-action="session-remove"]').textContent(), 'Remove terminal', 'a shell names its remove action for a terminal, not a session');
  const agentMenuButton = page.locator('.pane-group[data-pane="terminal"] > .pane-header [data-action="session-menu"]');
  const agentMenuBox = await agentMenuButton.boundingBox();
  assert.ok(agentMenuBox, 'the terminal window has its own session menu');
  await page.mouse.click(agentMenuBox.x + agentMenuBox.width / 2, agentMenuBox.y + agentMenuBox.height / 2);
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.session-menu').count(), 0, 'one press on the other menu button closes the open menu and opens nothing');
  await agentMenuButton.click();
  await page.locator('.session-menu [data-action="session-remove"]', { hasText: 'Remove session' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.session-menu').waitFor({ state: 'detached' });
  await controlReplyOf(page, 'remove-session', { id: shellId, discardWork: true });
  await hostRow.locator('[data-member="shell"]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.pane-header .session-card-header').count(), 1, 'a removed shell leaves no header behind in a pane title');
}

async function splitBoardTitleOf(page: Page, sessionId: string): Promise<string | null> {
  return page.evaluate(async (id) => {
    const settingsUrl = '/state/collections/settings.ts';
    const storeUrl = '/whiteboard/board-store.ts';
    const settings = await import(settingsUrl) as { settingsPayloadSnapshot: () => { splitBoards?: { sessionId: string; boardId: string }[] } };
    const store = await import(storeUrl) as { boardSummariesOf: () => readonly { id: string; title: string }[] };
    const boardId = settings.settingsPayloadSnapshot().splitBoards?.find((pair) => pair.sessionId === id)?.boardId;
    return store.boardSummariesOf().find((board) => board.id === boardId)?.title ?? null;
  }, sessionId);
}

async function waitForSplitBoardTitle(page: Page, sessionId: string, boardTitle: string | null): Promise<void> {
  await pollFor(`the split beside the session shows ${boardTitle ?? 'no board'}`, BOARD_TIMEOUT_MS, async () => (await splitBoardTitleOf(page, sessionId) === boardTitle ? true : null));
}

async function verifyProjectBoardToggle(page: Page, panel: Locator, sessionId: string, projectDirectory: string): Promise<void> {
  const projectBoardTitle = `Second plan ${sessionId.slice(0, 8)}`;
  const toggle = projectBoardToggle(page, projectDirectory);
  const header = page.locator(`.focus-rail .session-group-header[data-path="${projectDirectory}"]`);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false', 'a board that is not the project board leaves the toggle unpressed');
  const headerBoxBefore = await header.boundingBox();
  await toggle.click();
  await waitForSplitBoardTitle(page, sessionId, projectBoardTitle);
  await waitForBoardBesideSession(panel, projectBoardTitle);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await header.boundingBox(), headerBoxBefore, 'pressing the project board toggle does not move its header');
  await page.locator('.pane-group[data-pane="board"] [data-action="hide-session-board"]').click();
  await page.locator('#focus-pane-board').waitFor({ state: 'detached' });
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false', 'Hide board unpresses the project board toggle');

  const loneTitle = `Lone plan ${sessionId.slice(0, 8)}`;
  const lone = await createLoneBoard(page, loneTitle);
  await lone.toggle.click();
  await openBoardTitle(panel, loneTitle).waitFor();
  await page.locator('#focus-pane-terminal').waitFor({ state: 'hidden' });
  assert.equal(await lone.toggle.getAttribute('aria-pressed'), 'true', 'a project with a board and no session opens its board alone');
  await lone.toggle.click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor({ state: 'visible' });
  assert.equal(await lone.toggle.getAttribute('aria-pressed'), 'false', 'closing a lone board goes back to the session that was focused');

  const boardsOfProject = () => page.evaluate(async (project) => {
    const storeUrl = '/whiteboard/board-store.ts';
    const store = await import(storeUrl) as { boardSummariesOf: () => readonly { id: string; project: string | null; isArchived: boolean }[] };
    return store.boardSummariesOf().filter((board) => board.project === project && !board.isArchived).map((board) => board.id);
  }, projectDirectory);
  for (const boardId of await boardsOfProject()) await controlReplyOf(page, 'whiteboard-delete', { boardId });
  await pollFor('the project has no board', BOARD_TIMEOUT_MS, async () => ((await boardsOfProject()).length === 0 ? true : null));
  await toggle.click();
  await waitForSplitBoardTitle(page, sessionId, path.basename(projectDirectory));
  assert.equal((await boardsOfProject()).length, 1, 'the toggle of a project with no board creates one');
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
}

async function verifyBoardSplitFollowsPicks(page: Page, panel: Locator, sessionId: string, shownBoardTitle: string): Promise<void> {
  const secondTitle = `Second plan ${sessionId.slice(0, 8)}`;
  const secondBoardId = await createBoardOverControl(page, secondTitle);
  await controlReplyOf(page, 'whiteboard-connect', { boardId: secondBoardId, sessionId });
  const unrelatedTitle = `Unrelated plan ${sessionId.slice(0, 8)}`;
  const unrelatedBoardId = await createBoardOverControl(page, unrelatedTitle);
  assert.equal(await splitBoardTitleOf(page, sessionId), shownBoardTitle, 'a second board connecting leaves the open split alone');
  await openBoardMenuItem(page, panel, 'Delete board');
  await page.getByRole('button', { name: 'Delete board', exact: true }).click();
  await page.locator('#focus-pane-board').waitFor({ state: 'hidden' });
  await waitForSplitBoardTitle(page, sessionId, null);
  await applyHarnessAgentChange(page, sessionId, secondBoardId);
  await page.keyboard.press(SHOW_BOARD_CHANGE_KEY);
  await waitForBoardBesideSession(panel, secondTitle);
  await waitForSplitBoardTitle(page, sessionId, secondTitle);
  await page.waitForFunction(() => document.activeElement?.closest('#focus-pane-board') !== null);
  await openBoardBesideSession(page, sessionId, unrelatedTitle);
  await waitForBoardBesideSession(panel, unrelatedTitle);
  await waitForSplitBoardTitle(page, sessionId, unrelatedTitle);
  const laterTitle = `Later plan ${sessionId.slice(0, 8)}`;
  await createBoardOverControl(page, laterTitle);
  assert.equal(await openBoardTitle(panel, unrelatedTitle).count(), 1, 'a board the operator picked stays open when the board list changes');
  await verifyShowBoardChangeKey(page, sessionId, unrelatedBoardId, unrelatedTitle);
  await verifyGoToCardKeepsZoom(page, sessionId, unrelatedBoardId);
}

async function verifyGoToCardKeepsZoom(page: Page, sessionId: string, boardId: string): Promise<void> {
  await goToFarCardAtZoom(page, sessionId, boardId, { wheelDeltaY: 200, wheelSteps: 8, cardHeightShare: 0.9, isZoomReady: (scale) => scale < 1.5 });
  await goToFarCardAtZoom(page, sessionId, boardId, { wheelDeltaY: -200, wheelSteps: 30, cardHeightShare: 1 / 8, isZoomReady: (scale) => scale > 2 });
}

async function boardPaneCameraOf(page: Page): Promise<{ x: number; y: number; scale: number; width: number; height: number } | null> {
  return page.evaluate(() => {
    const world = document.querySelector<HTMLElement>('#focus-pane-board .wb-world');
    const viewport = document.querySelector<HTMLElement>('#focus-pane-board .wb-viewport');
    if (!world || !viewport) return null;
    const transform = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    return { x: -transform.e / transform.a, y: -transform.f / transform.a, scale: transform.a, width: viewport.clientWidth / transform.a, height: viewport.clientHeight / transform.a };
  });
}

async function goToFarCardAtZoom(page: Page, sessionId: string, boardId: string, zoom: { wheelDeltaY: number; wheelSteps: number; cardHeightShare: number; isZoomReady: (scale: number) => boolean }): Promise<void> {
  const viewportBounds = await page.locator('#focus-pane-board .wb-viewport').boundingBox();
  assert.ok(viewportBounds, 'the Board pane shows a board');
  await page.mouse.move(viewportBounds.x + viewportBounds.width / 2, viewportBounds.y + viewportBounds.height / 2);
  await page.keyboard.down('Control');
  for (let step = 0; step < zoom.wheelSteps; step += 1) await page.mouse.wheel(0, zoom.wheelDeltaY);
  await page.keyboard.up('Control');
  const cameraBefore = await boardPaneCameraOf(page);
  assert.ok(cameraBefore && zoom.isZoomReady(cameraBefore.scale), `the board is at the zoom the case needs: ${JSON.stringify(cameraBefore)}`);
  const farCard = { x: cameraBefore.x + cameraBefore.width * 3, y: cameraBefore.y + cameraBefore.height * 3, width: cameraBefore.width / 4, height: cameraBefore.height * zoom.cardHeightShare };
  await page.evaluate(async ({ authorId, changedBoardId, rect }) => {
    const tileStoreUrl = '/whiteboard/board-tile-store.ts';
    const { applyAgentChange } = await import(tileStoreUrl);
    applyAgentChange({ type: 'whiteboard-agent-change', boardId: changedBoardId, version: 1, at: Date.now(), change: { author: { id: authorId, name: 'Claude' }, boxes: [{ id: 'far-card', title: 'Far card', rect }] } });
  }, { authorId: sessionId, changedBoardId: boardId, rect: farCard });
  await page.locator('#focus-pane-board').getByRole('button', { name: 'Show me', exact: true }).click({ timeout: BOARD_TIMEOUT_MS });
  await pollFor(`Show me brings a card that fits into view at zoom ${cameraBefore.scale}`, BOARD_TIMEOUT_MS, async () => {
    const camera = await boardPaneCameraOf(page);
    if (!camera) return null;
    const isCardInView = farCard.x >= camera.x && farCard.y >= camera.y && farCard.x + farCard.width <= camera.x + camera.width && farCard.y + farCard.height <= camera.y + camera.height;
    return isCardInView && Math.abs(camera.scale - cameraBefore.scale) < 0.001 ? true : null;
  });
}

async function verifyShowBoardChangeKey(page: Page, sessionId: string, boardId: string, boardTitle: string): Promise<void> {
  const unshownBoardIdOf = () => page.evaluate(async (authorId) => {
    const tileStoreUrl = '/whiteboard/board-tile-store.ts';
    const { unshownAgentChangeOf } = await import(tileStoreUrl);
    return unshownAgentChangeOf(authorId)?.boardId ?? null;
  }, sessionId);
  const showMeNotice = page.locator('#focus-pane-board .wb-island-agent-change');
  await applyHarnessAgentChange(page, sessionId, boardId);
  await showMeNotice.waitFor({ state: 'visible', timeout: BOARD_TIMEOUT_MS });
  await showMeNotice.getByRole('button', { name: 'Show me', exact: true }).click();
  assert.equal(await showMeNotice.isVisible(), true, 'the Show me notice for a change on screen stays after Show me so it can be found again');
  await applyHarnessAgentChange(page, sessionId, boardId);
  assert.equal(await unshownBoardIdOf(), boardId, 'an agent change on the open board waits for the board shortcut');
  await page.keyboard.press(SHOW_BOARD_CHANGE_KEY);
  await pollFor('the board shortcut frames the change on the open board', BOARD_TIMEOUT_MS, async () => (await unshownBoardIdOf() === null ? true : null));
  assert.equal(await showMeNotice.isVisible(), true, 'the board shortcut leaves the Show me notice up');
  assert.equal(await splitBoardTitleOf(page, sessionId), boardTitle, 'the board shortcut keeps the board open while it frames a change');
  await page.keyboard.press(SHOW_BOARD_CHANGE_KEY);
  assert.equal(await splitBoardTitleOf(page, sessionId), boardTitle, 'the board shortcut with no change to show never closes the board');
}

async function applyHarnessAgentChange(page: Page, sessionId: string, boardId: string): Promise<void> {
  await page.evaluate(async ({ authorId, changedBoardId }) => {
    const tileStoreUrl = '/whiteboard/board-tile-store.ts';
    const { applyAgentChange } = await import(tileStoreUrl);
    applyAgentChange({ type: 'whiteboard-agent-change', boardId: changedBoardId, version: 1, at: Date.now(), change: { author: { id: authorId, name: 'Claude' }, boxes: [{ id: 'changed-card', title: 'Changed card', rect: { x: 0, y: 0, width: 200, height: 100 } }] } });
  }, { authorId: sessionId, changedBoardId: boardId });
}

async function verifyBoardToolsInBoardPane(panel: Locator, boardTitle: string): Promise<void> {
  await waitForBoardBesideSession(panel, boardTitle);
  const boardPane = panel.locator('#focus-pane-board');
  assert.equal(await panel.locator('.pane-strip .wb-top-left').count(), 0, 'the board title bar carries no board tools');
  assert.equal(await boardPane.locator('.wb-presence .wb-presence-pill').count(), 0, 'the board names no pill for the only connected session, the one centered beside it');
  const headerViewButtons = panel.locator('section:has(> #focus-pane-board) > .pane-header .wb-island-view button');
  assert.deepEqual(await headerViewButtons.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label'))), ['Fit', 'Undo'], 'the Board pane header carries Fit and Undo');
  const hoverNames = await headerViewButtons.evaluateAll((buttons) => buttons.map((button) => button.getAttribute('title')));
  assert.ok(hoverNames.every((name) => typeof name === 'string' && name.length > 0), `every header view button carries a native hover name, got ${hoverNames.join(' | ')}`);
}

const SCALE_BOARD_ELEMENTS = 20000;
const LARGE_MOVE_BOARD_ELEMENTS = 1000;
export const LARGE_MOVE_BOARD_TITLE = 'Code map 1000';
const SCALE_BOARD_TITLE = 'Large board';
const SCALE_HELD_FRAME_SAMPLES = 30;
const SCALE_HELD_UPDATE_TITLE = 'Changed while dragging';
const SCALE_FIRST_DRAW_BUDGET_MS = 1500;
const SCALE_FRAME_BUDGET_MS = 100;
const SCALE_DRAGGED_BOX_COUNT = 8;
const SCALE_DRAG_OFFSET = { x: 120, y: 0 };
const SCALE_DRAG_ZOOM = 0.55;
const SCALE_MAX_ZOOM_IN_NOTCHES = 80;
const SCALE_PUT_BYTES_SHARE = 0.9;
const SCALE_SAVE_TIMEOUT_MS = 30000;
const SCALE_BOARD_MARGIN = 40;
const SCALE_INSPECT_WIDTH_PX = 264;
const SCALE_INSPECT_HEIGHT_PX = 220;
const STACKED_BOX_EVERY = 10;

export function scaleBoardPuts(elementCount = SCALE_BOARD_ELEMENTS): Op[][] {
  const board = benchmarkBoard(Math.min(elementCount, WHITEBOARD_LIMITS.elements));
  const puts: Op[][] = [[]];
  let putBytes = 0;
  for (const element of board.elements.values()) {
    const op: Op = { op: 'add', element };
    const opBytes = JSON.stringify(op).length + 1;
    const current = puts[puts.length - 1] ?? [];
    const isFull = current.length >= WHITEBOARD_LIMITS.opsPerPut || putBytes + opBytes > WHITEBOARD_LIMITS.putBytes * SCALE_PUT_BYTES_SHARE;
    if (isFull) {
      puts.push([op]);
      putBytes = opBytes;
      continue;
    }
    current.push(op);
    putBytes += opBytes;
  }
  return puts;
}

function placesOf(board: Board, boxIds: readonly string[]): Record<string, string> {
  return Object.fromEntries(boxIds.map((boxId) => {
    const element = board.elements.get(boxId);
    const point = element?.kind === 'box' ? pointOfBox(element) : null;
    return [boxId, point ? `${point.x},${point.y}` : ''];
  }));
}

async function countDashboardBoardFetches(page: Page): Promise<void> {
  await page.evaluate(() => {
    const counter = { boardFetches: 0 };
    Object.assign(window, { harnessBoardFetches: counter });
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendCounted(this: WebSocket, frame: Parameters<WebSocket['send']>[0]): void {
      const message: unknown = typeof frame === 'string' ? JSON.parse(frame) : null;
      const isDashboardFetch = typeof message === 'object' && message !== null && 'type' in message && message.type === 'whiteboard-get'
        && !('requestId' in message && typeof message.requestId === 'string' && message.requestId.startsWith('harness-'));
      if (isDashboardFetch) counter.boardFetches += 1;
      send.call(this, frame);
    };
  });
}

async function dashboardBoardFetchesOf(page: Page): Promise<number> {
  return page.evaluate(() => {
    const counter: unknown = Reflect.get(window, 'harnessBoardFetches');
    return typeof counter === 'object' && counter !== null && 'boardFetches' in counter && typeof counter.boardFetches === 'number' ? counter.boardFetches : -1;
  });
}

export async function sceneBuildsOf(panel: Locator): Promise<number> {
  const sceneBuilds = await panel.locator('.wb-gl').evaluate((canvas) => (canvas instanceof HTMLElement ? canvas.dataset.sceneBuilds : undefined));
  assert.ok(sceneBuilds, 'the board renderer counts its scene builds on its canvas');
  return Number(sceneBuilds);
}

export async function startFrameRecorder(page: Page): Promise<void> {
  await page.evaluate(() => {
    const recorder = { gapsMs: [] as number[], isRecording: true };
    Object.assign(window, { harnessFrames: recorder });
    let previousAt = performance.now();
    const onFrame = (at: number): void => {
      if (!recorder.isRecording) return;
      recorder.gapsMs.push(at - previousAt);
      previousAt = at;
      requestAnimationFrame(onFrame);
    };
    requestAnimationFrame(onFrame);
  });
}

export async function stopFrameRecorder(page: Page): Promise<{ maxMs: number; p50Ms: number; p95Ms: number; frames: number }> {
  const gapsMs = await page.evaluate(() => {
    const holder: unknown = Reflect.get(window, 'harnessFrames');
    if (typeof holder !== 'object' || holder === null || !('gapsMs' in holder) || !Array.isArray(holder.gapsMs)) return [];
    Reflect.set(holder, 'isRecording', false);
    return holder.gapsMs.filter((gap): gap is number => typeof gap === 'number');
  });
  const sorted = [...gapsMs].sort((first, second) => first - second);
  return { maxMs: Math.round(sorted.at(-1) ?? 0), p50Ms: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), p95Ms: Math.round(percentile(gapsMs, 0.95) * 10) / 10, frames: sorted.length };
}

function isPointInRect(point: { x: number; y: number }, rect: ScreenRect): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

async function boardOverlayRectsOf(panel: Locator): Promise<ScreenRect[]> {
  return panel.evaluate((root, { inspectWidthPx, inspectHeightPx }) => {
    const rects: { x: number; y: number; width: number; height: number }[] = [];
    const viewportRect = root.querySelector<HTMLElement>('.wb-viewport')?.getBoundingClientRect();
    for (const island of root.querySelectorAll<HTMLElement>('.wb-top-left > .wb-island:not([hidden]), .wb-bottom-left > .wb-island:not([hidden])')) {
      const bounds = island.getBoundingClientRect();
      if (bounds.width > 0 && bounds.height > 0) rects.push({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
    }
    const topRight = root.querySelector<HTMLElement>('.wb-top-right')?.getBoundingClientRect();
    const isTopRightDockedBelow = topRight !== undefined && viewportRect !== undefined && topRight.top >= viewportRect.bottom - 1;
    if (topRight && !isTopRightDockedBelow && topRight.width > 0 && topRight.height > 0) {
      rects.push({ x: topRight.right - inspectWidthPx, y: topRight.top, width: inspectWidthPx, height: inspectHeightPx });
    }
    return rects;
  }, { inspectWidthPx: SCALE_INSPECT_WIDTH_PX, inspectHeightPx: SCALE_INSPECT_HEIGHT_PX });
}

async function visibleAtBoxRects(open: OpenBoard, placedBoxes: readonly PlacedBox[], count: number): Promise<Map<string, ScreenRect>> {
  const viewportBox = await open.panel.locator('.wb-viewport').boundingBox();
  assert.ok(viewportBox);
  const camera = await cameraOf(open);
  const overlays = await boardOverlayRectsOf(open.panel);
  const dockedInspectClearance = viewportBox.width <= 640 ? 64 : 0;
  const inner = { left: viewportBox.x + 12, top: viewportBox.y + 12, right: viewportBox.x + viewportBox.width - 12, bottom: viewportBox.y + viewportBox.height - dockedInspectClearance - 12 };
  const picked = new Map<string, ScreenRect>();
  for (const laidOut of placedBoxes) {
    if (Number(laidOut.id.slice(1)) % STACKED_BOX_EVERY === 0) continue;
    const rect = screenRectOn(camera, laidOut);
    const center = centerOf(rect);
    const isInside = center.x > inner.left && center.y > inner.top && center.x < inner.right && center.y < inner.bottom;
    const isCovered = overlays.some((overlay) => isPointInRect(center, overlay));
    if (isInside && !isCovered) picked.set(laidOut.id, rect);
    if (picked.size === count) break;
  }
  return picked;
}

async function panToAtGrid(open: OpenBoard, placedBoxes: readonly PlacedBox[], count = SCALE_DRAGGED_BOX_COUNT): Promise<Map<string, ScreenRect>> {
  const { page, panel } = open;
  const canvasBox = await panel.locator('.wb-viewport').boundingBox();
  assert.ok(canvasBox);
  const start = { x: canvasBox.x + canvasBox.width * 0.8, y: canvasBox.y + canvasBox.height * 0.5 };
  const camera = await cameraOf(open);
  const boxesOnScreen = placedBoxes.map((laidOut) => centerOf(screenRectOn(camera, laidOut))).filter((center) => center.x > canvasBox.x && center.y > canvasBox.y && center.x < canvasBox.x + canvasBox.width && center.y < canvasBox.y + canvasBox.height);
  const zoomAnchor = boxesOnScreen[Math.floor(boxesOnScreen.length / 2)] ?? start;
  await page.mouse.move(zoomAnchor.x, zoomAnchor.y);
  await page.keyboard.down('Control');
  for (let notch = 0; notch < SCALE_MAX_ZOOM_IN_NOTCHES && (await cameraOf(open)).scale < SCALE_DRAG_ZOOM; notch += 1) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await page.waitForFunction(() => Number(document.querySelector<HTMLCanvasElement>('#focus-center canvas[data-drawn-elements]')?.dataset.drawnElements ?? 0) > 0, null, { timeout: 60000 });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const visible = await visibleAtBoxRects(open, placedBoxes, count);
    if (visible.size === count) return visible;
    await page.mouse.move(start.x, start.y);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(start.x - canvasBox.width * 0.4, start.y - canvasBox.height * 0.25, { steps: 10 });
    await page.mouse.up({ button: 'right' });
  }
  return visibleAtBoxRects(open, placedBoxes, count);
}

async function verifyMoveOnLargeBoard(page: Page): Promise<void> {
  const { boardId, toggle } = await createLoneBoard(page, LARGE_MOVE_BOARD_TITLE);
  for (const ops of scaleBoardPuts(LARGE_MOVE_BOARD_ELEMENTS)) await controlReplyOf(page, 'whiteboard-op', { boardId, ops });
  await toggle.click();
  const panel = page.locator('#focus-center');
  await openBoardTitle(panel, LARGE_MOVE_BOARD_TITLE).waitFor();
  const open: OpenBoard = { page, panel, boardId };
  await page.waitForFunction(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('#focus-center canvas[data-drawn-elements]');
    return Number(canvas?.dataset.drawnElements ?? 0) + Number(canvas?.dataset.drawnBlocks ?? 0) > 0;
  }, null, { timeout: 30000 });
  const before = await shownBoardOf(open);
  assert.equal(before.elements.size, LARGE_MOVE_BOARD_ELEMENTS, `the 1,000-element move board holds ${LARGE_MOVE_BOARD_ELEMENTS} elements`);
  const placedBoxes = [...storedRectsOfBoxes(before).values()];
  const draggedRects = await panToAtGrid(open, placedBoxes, 2);
  const draggedBoxIds = [...draggedRects.keys()];
  assert.equal(draggedBoxIds.length, 2, 'found two visible boxes on the 1,000-element board to drag');
  for (const [index, rect] of [...draggedRects.values()].entries()) {
    const center = centerOf(rect);
    if (index > 0) await page.keyboard.down('Shift');
    await page.mouse.click(center.x, center.y);
    if (index > 0) await page.keyboard.up('Shift');
  }
  await panel.locator('.wb-inspect .wb-inspect-heading', { hasText: '2 selected' }).waitFor({ timeout: BOARD_TIMEOUT_MS });
  let lastSceneBuilds = await sceneBuildsOf(panel);
  let stableSinceAt = Date.now();
  await pollFor('tile-view updates settle before dragging on the 1,000-element board', BOARD_TIMEOUT_MS, async () => {
    const currentSceneBuilds = await sceneBuildsOf(panel);
    if (currentSceneBuilds !== lastSceneBuilds) {
      lastSceneBuilds = currentSceneBuilds;
      stableSinceAt = Date.now();
      return null;
    }
    return Date.now() - stableSinceAt >= 250 ? true : null;
  });
  const largeDragOffset = { x: 90, y: 35 };
  const grabAt = centerOf(draggedRects.get(draggedBoxIds[0] ?? '') ?? { x: 0, y: 0, width: 0, height: 0 });
  await startFrameRecorder(page);
  await page.mouse.move(grabAt.x, grabAt.y);
  await page.mouse.down();
  const sceneBuildsAtGrab = await sceneBuildsOf(panel);
  await page.keyboard.down('Control');
  await page.mouse.move(grabAt.x + largeDragOffset.x, grabAt.y + largeDragOffset.y, { steps: 20 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const drag = await stopFrameRecorder(page);
  assert.equal(await sceneBuildsOf(panel), sceneBuildsAtGrab, 'dragging on a 1,000-element board never rebuilds the board scene');
  const versionBeforeDrop = before.version;
  await page.mouse.up();
  await page.keyboard.up('Control');
  const camera = await cameraOf(open);
  const droppedDeltaX = Math.round(largeDragOffset.x / camera.scale);
  const droppedDeltaY = Math.round(largeDragOffset.y / camera.scale);
  const saved = await pollFor('the drop on the 1,000-element board saves the moved boxes', BOARD_TIMEOUT_MS, async () => {
    const after = await boardOf(open);
    return after.version > versionBeforeDrop ? after : null;
  });
  for (const boxId of draggedBoxIds) {
    const beforeBox = before.elements.get(boxId);
    const savedBox = saved.elements.get(boxId);
    const beforePoint = beforeBox?.kind === 'box' ? pointOfBox(beforeBox) : null;
    const savedPoint = savedBox?.kind === 'box' ? pointOfBox(savedBox) : null;
    assert.ok(beforePoint && savedPoint, `${boxId} has stored points before and after drag`);
    assert.ok(
      Math.abs(savedPoint.x - beforePoint.x - droppedDeltaX) <= 2 && Math.abs(savedPoint.y - beforePoint.y - droppedDeltaY) <= 2,
      `dragging on a 1,000-element board lands ${boxId} under the pointer (moved ${savedPoint.x - beforePoint.x},${savedPoint.y - beforePoint.y} of ${droppedDeltaX},${droppedDeltaY})`,
    );
  }
  assert.ok(
    drag.maxMs <= SCALE_FRAME_BUDGET_MS,
    `dragging on a 1,000-element board keeps every frame within ${SCALE_FRAME_BUDGET_MS} ms (max ${drag.maxMs} ms, p50 ${drag.p50Ms} ms over ${drag.frames} frames)`,
  );
  await controlReplyOf(page, 'whiteboard-delete', { boardId });
}

export async function verifyBoardScale(page: Page, sessionId: string): Promise<string> {
  await page.locator('#loading-screen').waitFor({ state: 'hidden' });
  const boardId = await createBoardOverControl(page, SCALE_BOARD_TITLE);
  const fillStartedAt = Date.now();
  for (const ops of scaleBoardPuts()) await controlReplyOf(page, 'whiteboard-op', { boardId, ops });
  const fillMs = Date.now() - fillStartedAt;
  await controlReplyOf(page, 'whiteboard-connect', { boardId, sessionId });
  await countDashboardBoardFetches(page);
  const openStartedAt = Date.now();
  const panel = await showBoardInFocus(page, sessionId, SCALE_BOARD_TITLE);
  const open: OpenBoard = { page, panel, boardId };
  await page.waitForFunction(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('#focus-center canvas[data-drawn-elements]');
    return Number(canvas?.dataset.drawnElements ?? 0) + Number(canvas?.dataset.drawnBlocks ?? 0) > 0;
  }, null, { timeout: 60000 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const firstDrawMs = Date.now() - openStartedAt;

  const canvasBox = await panel.locator('.wb-canvas').boundingBox();
  assert.ok(canvasBox);
  const before = await shownBoardOf(open);
  const placedBoxes = [...storedRectsOfBoxes(before).values()];
  const boxesBounds = unionOf(placedBoxes);
  assert.ok(boxesBounds, 'the large board places its boxes');
  await panel.getByRole('button', { name: 'Fit', exact: true }).click();
  const fittedBoard = screenRectOn(await cameraOf(open), inflated(boxesBounds, SCALE_BOARD_MARGIN));
  const isWholeBoardInView = fittedBoard.x >= canvasBox.x - 1 && fittedBoard.y >= canvasBox.y - 1 && fittedBoard.x + fittedBoard.width <= canvasBox.x + canvasBox.width + 1 && fittedBoard.y + fittedBoard.height <= canvasBox.y + canvasBox.height + 1;
  assert.ok(isWholeBoardInView, `Fit brings the whole large board into view, board ${JSON.stringify(fittedBoard)} canvas ${JSON.stringify(canvasBox)}`);
  await startFrameRecorder(page);
  await page.mouse.move(canvasBox.x + canvasBox.width * 0.5, canvasBox.y + canvasBox.height * 0.5);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(canvasBox.x + canvasBox.width * 0.3, canvasBox.y + canvasBox.height * 0.4, { steps: 30 });
  await page.mouse.up({ button: 'right' });
  const pan = await stopFrameRecorder(page);

  const draggedRects = await panToAtGrid(open, placedBoxes);
  const draggedBoxIds = [...draggedRects.keys()];
  assert.equal(draggedBoxIds.length, SCALE_DRAGGED_BOX_COUNT, `found ${SCALE_DRAGGED_BOX_COUNT} boxes to drag on screen`);
  for (const [index, rect] of [...draggedRects.values()].entries()) {
    const center = centerOf(rect);
    if (index > 0) await page.keyboard.down('Shift');
    await page.mouse.click(center.x, center.y);
    if (index > 0) await page.keyboard.up('Shift');
  }
  await panel.locator('.wb-inspect .wb-inspect-heading', { hasText: `${SCALE_DRAGGED_BOX_COUNT} selected` }).waitFor({ timeout: BOARD_TIMEOUT_MS });
  const placesBefore = placesOf(before, draggedBoxIds);
  const untouchedBoxId = [...before.elements.keys()].find((elementId) => before.elements.get(elementId)?.kind === 'box' && !draggedBoxIds.includes(elementId)) ?? '';
  const grabAt = centerOf(draggedRects.get(draggedBoxIds[0] ?? '') ?? { x: 0, y: 0, width: 0, height: 0 });
  await startFrameRecorder(page);
  await page.mouse.move(grabAt.x, grabAt.y);
  await page.mouse.down();
  const sceneBuildsAtGrab = await sceneBuildsOf(panel);
  await page.mouse.move(grabAt.x + SCALE_DRAG_OFFSET.x, grabAt.y + SCALE_DRAG_OFFSET.y, { steps: 30 });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const drag = await stopFrameRecorder(page);
  assert.equal(await sceneBuildsOf(panel), sceneBuildsAtGrab, 'a drag frame moves only the dragged boxes and their wires, never rebuilding the board scene');
  const versionBeforeUpdate = (await boardOf(open)).version;
  await controlReplyOf(page, 'whiteboard-op', { boardId, ops: [{ op: 'set', id: untouchedBoxId, fields: { title: SCALE_HELD_UPDATE_TITLE } }] });
  await panel.locator(`.wb-board-meta[data-board-version="${versionBeforeUpdate + 1}"]`).waitFor({ timeout: SCALE_SAVE_TIMEOUT_MS });
  for (let step = 0; step < SCALE_HELD_FRAME_SAMPLES; step += 1) {
    await page.mouse.move(grabAt.x + SCALE_DRAG_OFFSET.x + (step % 2), grabAt.y + SCALE_DRAG_OFFSET.y);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  }
  await page.mouse.move(grabAt.x + SCALE_DRAG_OFFSET.x, grabAt.y + SCALE_DRAG_OFFSET.y);
  const dropStartedAt = Date.now();
  await page.mouse.up();
  const camera = await cameraOf(open);
  const droppedDeltaX = Math.round(SCALE_DRAG_OFFSET.x / camera.scale);
  const saved = await pollFor('the drop saves every dragged box', SCALE_SAVE_TIMEOUT_MS, async () => {
    const after = await boardOf(open);
    const placesAfter = placesOf(after, draggedBoxIds);
    return after.version > versionBeforeUpdate + 1 && draggedBoxIds.every((boxId) => placesAfter[boxId] !== placesBefore[boxId]) ? after : null;
  });
  const saveMs = Date.now() - dropStartedAt;
  for (const boxId of draggedBoxIds) {
    const beforeBox = before.elements.get(boxId);
    const savedBox = saved.elements.get(boxId);
    const beforePoint = beforeBox?.kind === 'box' ? pointOfBox(beforeBox) : null;
    const savedPoint = savedBox?.kind === 'box' ? pointOfBox(savedBox) : null;
    assert.ok(beforePoint && savedPoint);
    assert.ok(Math.abs(savedPoint.x - beforePoint.x - droppedDeltaX) <= 2, `a board update during a drag keeps ${boxId} under the pointer, it moved ${savedPoint.x - beforePoint.x} of ${droppedDeltaX}`);
  }

  const undoStartedAt = Date.now();
  await page.keyboard.press('Control+z');
  await pollFor('one undo restores every dragged box', SCALE_SAVE_TIMEOUT_MS, async () => {
    const placesRestored = placesOf(await boardOf(open), draggedBoxIds);
    return draggedBoxIds.every((boxId) => placesRestored[boxId] === placesBefore[boxId]) ? true : null;
  });
  const undoMs = Date.now() - undoStartedAt;
  assert.equal(await dashboardBoardFetchesOf(page), 0, 'the dashboard opens, drags and undoes from tiles without fetching the whole board');

  const elementCount = before.elements.size;
  const measured = `${elementCount} elements: fill ${fillMs} ms, first draw ${firstDrawMs} ms, pan max ${pan.maxMs} ms p50 ${pan.p50Ms} ms over ${pan.frames} frames, drag max ${drag.maxMs} ms p50 ${drag.p50Ms} ms over ${drag.frames} frames, save ${saveMs} ms, undo ${undoMs} ms`;
  console.log(`board-scale ${measured}`);
  assert.ok(firstDrawMs <= SCALE_FIRST_DRAW_BUDGET_MS, `the board first draws within ${SCALE_FIRST_DRAW_BUDGET_MS} ms; ${measured}`);
  assert.ok(pan.maxMs <= SCALE_FRAME_BUDGET_MS, `panning keeps every frame within ${SCALE_FRAME_BUDGET_MS} ms; ${measured}`);
  assert.ok(drag.maxMs <= SCALE_FRAME_BUDGET_MS, `dragging keeps every frame within ${SCALE_FRAME_BUDGET_MS} ms; ${measured}`);
  return measured;
}
