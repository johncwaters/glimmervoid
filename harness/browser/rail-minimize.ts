import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { ingest } from './attention.ts';

interface RailMinimizeOptions {
  page: Page;
  shotPrefix: string;
}

interface SeededSession {
  id: string;
  name: string;
  path: string;
  state: string;
  unseenOutcome: 'finished' | null;
}

const SEEDED_SESSIONS: readonly SeededSession[] = [
  { id: 'mock-gv-1', name: 'Quick terminal information displays', path: '/home/demo/glimmervoid', state: 'WAITING', unseenOutcome: null },
  { id: 'mock-gv-2', name: 'Pane header swap', path: '/home/demo/glimmervoid', state: 'WAITING', unseenOutcome: null },
  { id: 'mock-gv-3', name: 'Studio map overlays', path: '/home/demo/glimmervoid', state: 'RUNNING', unseenOutcome: null },
  { id: 'mock-gv-4', name: 'Release notes for 0.72', path: '/home/demo/glimmervoid', state: 'IDLE', unseenOutcome: 'finished' },
  { id: 'mock-df-1', name: 'Retro hook cleanup', path: '/home/demo/dotfiles', state: 'RUNNING', unseenOutcome: null },
  { id: 'mock-df-2', name: 'Landing preflight', path: '/home/demo/dotfiles', state: 'IDLE', unseenOutcome: null },
];

const STRIP_MAX_WIDTH_PX = 60;
const OPEN_MIN_WIDTH_PX = 280;
const RAIL_KEY = process.platform === 'darwin' ? 'Meta+KeyB' : 'Alt+KeyB';
const BOARD_CHANGE_KEY = process.platform === 'darwin' ? 'Meta+Alt+KeyB' : 'Alt+Shift+KeyB';
const JUMP_KEY = process.platform === 'darwin' ? 'Meta+KeyJ' : 'Alt+KeyJ';

function framesOf(session: SeededSession): Record<string, unknown>[] {
  const now = Date.now();
  return [
    { type: 'session-added', id: session.id, session: session.name, state: session.state, path: session.path, agent: 'claude-code', hasTerminal: false, stateSince: now, nameSource: 'automatic', linkedPrs: [], attentionOwner: 'operator', parent: null, skipPerms: false, worktree: false },
    { type: 'session-status', id: session.id, session: session.name, timestamp: now, unseenOutcome: session.unseenOutcome },
  ];
}

async function keepSeededSessionsLocal(page: Page): Promise<void> {
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendUnlessSeeded(this: WebSocket, payload: Parameters<WebSocket['send']>[0]) {
      if (typeof payload === 'string' && payload.includes('"mock-')) return;
      send.call(this, payload);
    };
  });
}

export async function seedSessions(page: Page): Promise<void> {
  await keepSeededSessionsLocal(page);
  await ingest(page, SEEDED_SESSIONS.flatMap(framesOf));
  await page.locator('#focus-rail .session-row[data-id="mock-df-2"]').waitFor({ state: 'visible' });
}

export async function seedLongProject(page: Page, sessionCount: number): Promise<void> {
  const sessions = Array.from({ length: sessionCount }, (_, index): SeededSession => ({ id: `mock-long-${index}`, name: `Long list ${index + 1}`, path: '/home/demo/long', state: 'RUNNING', unseenOutcome: null }));
  await ingest(page, sessions.flatMap(framesOf));
  await page.locator(`#focus-rail .session-row[data-id="mock-long-${sessionCount - 1}"]`).waitFor({ state: 'attached' });
}

async function isCollapsed(page: Page): Promise<boolean> {
  return page.evaluate(() => document.getElementById('app-body')?.hasAttribute('data-rail-collapsed') ?? false);
}

async function railWidth(page: Page): Promise<number> {
  const { rail, host } = await page.evaluate(() => ({
    rail: document.querySelector('.rail')?.getBoundingClientRect().width ?? 0,
    host: document.getElementById('focus-rail-host')?.getBoundingClientRect().width ?? 0,
  }));
  assert.ok(Math.abs(host - rail) <= 1, `rail host width (${host}px) should match rail width (${rail}px)`);
  return rail;
}

async function stripRects(page: Page): Promise<string> {
  return page.evaluate(() => [...document.querySelectorAll('#focus-rail .session-row-item, #focus-rail .attention-banner')].map((item) => {
    const rect = item.getBoundingClientRect();
    return `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`;
  }).join(' '));
}

async function flyoutText(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const railRight = document.querySelector('.rail')?.getBoundingClientRect().right ?? 0;
    const shown = [...document.querySelectorAll<HTMLElement>('#focus-rail .session-row-main')].find((rowMain) => getComputedStyle(rowMain).display !== 'none');
    if (!shown) return null;
    const rect = shown.getBoundingClientRect();
    if (rect.left < railRight) return null;
    shown.style.pointerEvents = 'auto';
    const isPaintedOnTop = shown.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    shown.style.pointerEvents = '';
    if (!isPaintedOnTop) return null;
    return shown.textContent;
  });
}

async function bannerSize(page: Page): Promise<string> {
  return page.evaluate(() => {
    const rect = document.querySelector('#focus-rail .attention-banner')?.getBoundingClientRect();
    return rect ? `${Math.round(rect.width)}x${Math.round(rect.height)}` : '';
  });
}

async function foldDotfiles(page: Page): Promise<void> {
  const header = page.locator('#focus-rail .session-group-header', { hasText: 'dotfiles' });
  await header.locator('.session-group-fold').click();
  await page.waitForTimeout(400);
}

async function rowHeight(page: Page, sessionId: string): Promise<number> {
  return page.evaluate((id) => document.querySelector(`#focus-rail .session-row[data-id="${id}"]`)?.closest('.session-row-item')?.getBoundingClientRect().height ?? 0, sessionId);
}

async function clearAttention(page: Page): Promise<void> {
  await ingest(page, SEEDED_SESSIONS.map((session) => ({ type: 'session-status', id: session.id, session: session.name, timestamp: Date.now(), unseenOutcome: null })));
  await ingest(page, SEEDED_SESSIONS.filter((session) => session.state === 'WAITING').map((session) => ({ type: 'session-status', id: session.id, session: session.name, timestamp: Date.now(), unseenOutcome: null, transition: { from: 'WAITING', to: 'RUNNING' } })));
  await page.waitForTimeout(1200);
}

async function verifyHoverFlyout(page: Page, shotPrefix: string): Promise<void> {
  const hoveredRow = page.locator('#focus-rail .session-row[data-id="mock-gv-2"]');
  await hoveredRow.scrollIntoViewIfNeeded();
  const rectsBeforeHover = await stripRects(page);
  await hoveredRow.hover();
  assert.ok((await flyoutText(page))?.includes('Pane header swap'), 'hovering an icon names its session');
  assert.equal(await stripRects(page), rectsBeforeHover, 'the hover flyout moves nothing in the strip');
  await page.screenshot({ path: `${shotPrefix}-3-hover.png` });
  await page.mouse.move(900, 400);
  assert.equal(await flyoutText(page), null, 'leaving the icon hides the flyout');
}

export async function verifyRailMinimize({ page, shotPrefix }: RailMinimizeOptions): Promise<{ ok: boolean; detail: string }> {
  try {
    await seedSessions(page);
    assert.equal(await isCollapsed(page), false, 'the rail starts open');
    const openWidth = await railWidth(page);
    await page.screenshot({ path: `${shotPrefix}-1-open.png` });
    await foldDotfiles(page);
    assert.equal(await rowHeight(page, 'mock-df-1'), 0, 'folding dotfiles hides its rows in the open rail');

    await page.locator('.rail-toggle').click();
    await page.waitForTimeout(300);
    assert.equal(await isCollapsed(page), true, 'the Session rail button minimizes the rail');
    assert.equal(await page.locator('.rail-toggle').getAttribute('aria-expanded'), 'false', 'the button reports the rail as collapsed');
    assert.ok(await railWidth(page) <= STRIP_MAX_WIDTH_PX, `the strip is at most ${STRIP_MAX_WIDTH_PX}px wide`);
    assert.equal(await page.locator('#focus-rail .attention-banner-status').getAttribute('data-compact-count'), '3', 'the compact tile counts the 3 sessions needing the operator');
    assert.ok(await rowHeight(page, 'mock-df-1') > 0, 'a folded project shows its sessions in the strip');
    const stripRowHeights = new Set(await page.evaluate(() => [...document.querySelectorAll('#focus-rail .session-row-item')].map((item) => Math.round(item.getBoundingClientRect().height))));
    assert.equal(stripRowHeights.size, 1, `every strip icon row is one height, got ${[...stripRowHeights].join(', ')}`);
    await page.screenshot({ path: `${shotPrefix}-2-collapsed.png` });

    await verifyHoverFlyout(page, shotPrefix);
    await page.locator('#focus-rail .session-row[data-id="mock-gv-2"]').focus();
    await page.keyboard.press('ArrowDown');
    const focusedTitle = await page.evaluate(() => document.activeElement?.closest('.session-row')?.querySelector('.session-row-main')?.textContent ?? '');
    assert.ok(focusedTitle.length > 0 && (await flyoutText(page)) === focusedTitle, 'keyboard focus on an icon names its session');
    await page.locator('#focus-rail .session-row[data-id="mock-df-1"]').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('.session-row')?.getAttribute('data-id')), 'mock-df-2', 'arrow keys reach a folded project\'s icons in the strip');
    await page.mouse.click(900, 400);

    const bannerSizeWithAttention = await bannerSize(page);
    await page.keyboard.press(JUMP_KEY);
    await page.waitForTimeout(1500);
    assert.equal(await isCollapsed(page), true, 'Cmd+J leaves the rail minimized');
    assert.equal(await page.locator('#focus-rail .session-row[aria-selected="true"]').getAttribute('data-id'), 'mock-gv-1', 'Cmd+J opens the next session needing the operator and marks its icon');
    await page.screenshot({ path: `${shotPrefix}-4-jump.png` });
    await clearAttention(page);
    assert.equal(await page.locator('#focus-rail .attention-banner-status').getAttribute('data-compact-count'), '0', 'the compact tile counts 0 when nothing needs the operator');
    assert.equal(await bannerSize(page), bannerSizeWithAttention, 'the compact tile keeps its size whatever the count');
    await page.screenshot({ path: `${shotPrefix}-5-all-clear.png` });

    await page.keyboard.press(BOARD_CHANGE_KEY);
    assert.equal(await isCollapsed(page), true, 'the board change shortcut leaves the rail alone');
    await page.keyboard.press(RAIL_KEY);
    await page.waitForTimeout(300);
    assert.equal(await isCollapsed(page), false, 'the rail shortcut restores the rail');
    assert.ok(Math.abs(await railWidth(page) - openWidth) <= 1 && openWidth >= OPEN_MIN_WIDTH_PX, 'the rail returns at its saved width');
    assert.equal(await rowHeight(page, 'mock-df-1'), 0, 'the dotfiles fold comes back on restore');
    await page.keyboard.press(RAIL_KEY);
    await page.waitForTimeout(300);
    assert.equal(await isCollapsed(page), true, 'the rail shortcut minimizes the rail');

    await page.reload();
    await page.locator('.rail-toggle').waitFor({ state: 'visible' });
    assert.equal(await isCollapsed(page), true, 'the rail stays minimized across a reload');
    await page.locator('.rail-toggle').click();
    assert.equal(await isCollapsed(page), false, 'the rail opens again after a reload');
    return { ok: true, detail: 'button and shortcut minimize and restore, strip width, compact count, folds, flyout on hover and focus, Cmd+J while minimized, reload' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
