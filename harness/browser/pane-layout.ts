import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { AddedSessionReply, SHELL_FOCUS_KEY, controlReplyOf, createSeparateBoardOverControl, openBoardBesideSession } from './boards.ts';
import { CARD_REGISTRY_URL } from './probe.ts';
import { pollFor } from './review-changes.ts';

const PANE_TIMEOUT_MS = 5000;
const SETTLE_MS = 600;
const NATIVE_SCROLL_TOP = 120;
const TERMINAL_ROW = 40;
const SHARE_TOLERANCE = 0.01;
const ROW_DIVIDER = '.pane-divider[aria-orientation="vertical"]';

type PaneName = 'terminal' | 'board' | 'shell';

interface PaneLayoutOptions {
  page: Page;
  sessionId: string;
  projectDirectory: string;
  shotPrefix: string;
}

interface KeptPlace {
  isSameNode: boolean;
  removals: number;
  isFocusKept: boolean;
  viewportRow: number | null;
  nativeScrollTop: number;
}

interface PaneProbe {
  body: Element;
  removals: number;
  focused: Element | null;
  sessionId: string | null;
  observer: MutationObserver;
  nativeScroller: HTMLElement;
}

type ProbedWindow = Window & { panePlaceProbe?: PaneProbe };

async function startPlaceProbe(page: Page, pane: PaneName, sessionId: string | null): Promise<void> {
  await page.evaluate(({ paneName, watchedSessionId, scrollTop }) => {
    const body = document.querySelector(`#focus-pane-${paneName}`);
    if (!body) throw new Error(`no ${paneName} pane`);
    const nativeScroller = document.createElement('div');
    nativeScroller.style.cssText = 'position: absolute; width: 60px; height: 60px; overflow: auto; opacity: 0; pointer-events: none';
    nativeScroller.innerHTML = '<div style="height: 600px"></div>';
    body.append(nativeScroller);
    nativeScroller.scrollTop = scrollTop;
    const probe: PaneProbe = { body, nativeScroller, removals: 0, focused: document.activeElement, sessionId: watchedSessionId, observer: new MutationObserver((records) => {
      for (const record of records) probe.removals += [...record.removedNodes].filter((node) => node.contains(body)).length;
    }) };
    if (!body.contains(probe.focused)) throw new Error(`the focus is not in the ${paneName} pane`);
    probe.observer.observe(document.body, { childList: true, subtree: true });
    (window as ProbedWindow).panePlaceProbe = probe;
  }, { paneName: pane, watchedSessionId: sessionId, scrollTop: NATIVE_SCROLL_TOP });
}

async function readPlaceProbe(page: Page, pane: PaneName): Promise<KeptPlace> {
  await page.waitForTimeout(SETTLE_MS);
  return page.evaluate(async ({ paneName, registryUrl }) => {
    const probe = (window as ProbedWindow).panePlaceProbe;
    if (!probe) throw new Error('no place probe');
    probe.observer.disconnect();
    const nativeScrollTop = probe.nativeScroller.scrollTop;
    probe.nativeScroller.remove();
    const { sessionUIs } = await import(registryUrl) as { sessionUIs: Map<string, { term?: { buffer: { active: { viewportY: number } } } | null }> };
    return {
      isSameNode: document.querySelector(`#focus-pane-${paneName}`) === probe.body,
      removals: probe.removals,
      isFocusKept: document.activeElement === probe.focused,
      viewportRow: probe.sessionId === null ? null : sessionUIs.get(probe.sessionId)?.term?.buffer.active.viewportY ?? null,
      nativeScrollTop,
    };
  }, { paneName: pane, registryUrl: CARD_REGISTRY_URL });
}

async function printShellRows(page: Page): Promise<void> {
  await page.keyboard.type('seq 1 300');
  await page.keyboard.press('Enter');
}

async function scrollTerminalTo(page: Page, sessionId: string, row: number): Promise<void> {
  await pollFor('the terminal holds rows to scroll', PANE_TIMEOUT_MS, () => page.evaluate(async ({ id, registryUrl, targetRow }) => {
    const { sessionUIs } = await import(registryUrl) as { sessionUIs: Map<string, { term?: { buffer: { active: { length: number; viewportY: number; baseY: number } }; scrollToLine: (line: number) => void } | null }> };
    const term = sessionUIs.get(id)?.term;
    if (!term || term.buffer.active.baseY < 200) return null;
    term.scrollToLine(targetRow);
    return term.buffer.active.viewportY === targetRow ? true : null;
  }, { id: sessionId, registryUrl: CARD_REGISTRY_URL, targetRow: row }));
}

async function boxOf(page: Page, pane: PaneName): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.locator(`.pane-group[data-pane="${pane}"]`).boundingBox();
  assert.ok(box, `the ${pane} pane shows`);
  return box;
}

async function terminalShareOf(page: Page): Promise<number> {
  const terminal = await boxOf(page, 'terminal');
  const board = await boxOf(page, 'board');
  return terminal.width / (terminal.width + board.width);
}

function waitForTerminalShare(page: Page, share: number, message: string): Promise<true> {
  return pollFor(`${message}: the terminal takes ${share} of the row`, PANE_TIMEOUT_MS, async () => (Math.abs(await terminalShareOf(page) - share) <= SHARE_TOLERANCE ? true : null));
}

async function showSession(page: Page, sessionId: string): Promise<void> {
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
}

async function openBoard(page: Page, sessionId: string, boardTitle: string): Promise<string> {
  const boardId = await createSeparateBoardOverControl(page, boardTitle);
  await controlReplyOf(page, 'whiteboard-connect', { boardId, sessionId });
  await openBoardBesideSession(page, sessionId, boardTitle);
  await page.locator('#focus-pane-board').waitFor({ state: 'visible' });
  return boardId;
}

async function openShell(page: Page, { sessionId, projectDirectory }: PaneLayoutOptions): Promise<string> {
  const addedReply = await controlReplyOf(page, 'add-session', { name: `pane-shell-${sessionId.slice(0, 8)}`, path: projectDirectory, agent: 'shell' });
  const shellId = AddedSessionReply.parse(addedReply).sessionId;
  const shellRow = page.locator(`.focus-rail .session-row[data-id="${shellId}"]`).first();
  const hostRow = page.locator(`.focus-rail .session-row[data-id="${sessionId}"]`).first();
  await shellRow.waitFor();
  await hostRow.click();
  await shellRow.dragTo(hostRow);
  await page.locator(`#focus-pane-shell .session-card[data-id="${shellId}"]`).waitFor();
  return shellId;
}

async function readStayingPanePlaces(options: PaneLayoutOptions, shellId: string): Promise<Record<string, KeptPlace>> {
  const { page, sessionId, shotPrefix } = options;
  const kept: Record<string, KeptPlace> = {};
  await page.keyboard.press(SHELL_FOCUS_KEY);
  await page.locator('#focus-pane-shell textarea:focus').waitFor();
  await printShellRows(page);
  await scrollTerminalTo(page, shellId, TERMINAL_ROW);
  await page.screenshot({ path: `${shotPrefix}--two-panes.png` });
  await startPlaceProbe(page, 'shell', shellId);
  const boardId = await openBoard(page, sessionId, 'Pane place');
  kept.boardOpens = await readPlaceProbe(page, 'shell');
  await page.screenshot({ path: `${shotPrefix}--three-panes.png` });
  await page.locator('#focus-pane-shell textarea').focus();
  await scrollTerminalTo(page, shellId, TERMINAL_ROW);
  await startPlaceProbe(page, 'shell', shellId);
  await controlReplyOf(page, 'whiteboard-delete', { boardId });
  await page.locator('#focus-pane-board').waitFor({ state: 'hidden' });
  kept.boardShuts = await readPlaceProbe(page, 'shell');
  console.log(`pane place ${JSON.stringify(kept)}`);
  return kept;
}

async function verifyDividerShares({ page, sessionId, shotPrefix }: PaneLayoutOptions): Promise<void> {
  const divider = page.locator(ROW_DIVIDER);
  const terminal = await boxOf(page, 'terminal');
  const board = await boxOf(page, 'board');
  const rowWidth = board.x + board.width - terminal.x;
  const grip = await divider.boundingBox();
  assert.ok(grip, 'a divider stands between the terminal and the board');
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(terminal.x + rowWidth * 0.4, grip.y + grip.height / 2, { steps: 5 });
  await page.screenshot({ path: `${shotPrefix}--divider-held.png` });
  await page.mouse.up();
  await waitForTerminalShare(page, 0.4, 'after a pointer drag');
  await divider.focus();
  await divider.press('ArrowRight');
  await waitForTerminalShare(page, 0.45, 'after an arrow key');
  await page.reload();
  await showSession(page, sessionId);
  await waitForTerminalShare(page, 0.45, 'after a reload');
}

async function verifyDropOrder({ page, shotPrefix }: PaneLayoutOptions): Promise<void> {
  const terminal = await boxOf(page, 'terminal');
  const header = await page.locator('.pane-group[data-pane="shell"] > .pane-header').boundingBox();
  assert.ok(header, 'the shell pane has a header');
  await page.mouse.move(header.x + header.width / 2, header.y + header.height / 2);
  await page.mouse.down();
  await page.mouse.move(terminal.x + 20, terminal.y + terminal.height / 2, { steps: 8 });
  await page.locator('.pane-group[data-pane="terminal"][data-drop-zone="left"]').waitFor();
  await page.screenshot({ path: `${shotPrefix}--drop-tint.png` });
  await page.mouse.up();
  await pollFor('the dropped shell stands left of the terminal', PANE_TIMEOUT_MS, async () => ((await boxOf(page, 'shell')).x < (await boxOf(page, 'terminal')).x ? true : null));
  const windowOrder = await page.locator('.pane-group').evaluateAll((windows) => windows.map((paneWindow) => paneWindow.getAttribute('data-pane')));
  assert.deepEqual(windowOrder, ['shell', 'terminal', 'board'], 'the page order follows the drawn order after a drop');
  assert.equal(await page.locator('.pane-group[data-drop-zone]').count(), 0, 'no drop tint is left');
}

export async function verifyPaneLayout(options: PaneLayoutOptions): Promise<string> {
  const { page, sessionId } = options;
  await showSession(page, sessionId);
  const shellId = await openShell(page, options);
  const keptPlaces = await readStayingPanePlaces(options, shellId);
  await openBoard(page, sessionId, 'Pane shares');
  await verifyDividerShares(options);
  await verifyDropOrder(options);
  const place: KeptPlace = { isSameNode: true, removals: 0, isFocusKept: true, viewportRow: TERMINAL_ROW, nativeScrollTop: NATIVE_SCROLL_TOP };
  assert.deepEqual(keptPlaces, { boardOpens: place, boardShuts: place }, 'a pane that stays shown is never taken out of the page and keeps its focus and scroll');
  return 'divider shares by pointer, key and reload, order after a drop, and the place of a pane that stays shown';
}
