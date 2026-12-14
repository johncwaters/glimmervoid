import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { VIEWPORTS } from './cases-core.ts';
import { moreRow, phoneKey } from './show-view.ts';

const ROWS = '.phone-screen[data-screen="more"] .more-rows';
const ROW = '.more-row';
const ROW_ID_PREFIX = 'more-row-';
const EVERY_BUILT_IN_MENU_PANEL = ['prs', 'usage', 'radar', 'display', 'boards', 'trace', 'benchmarks', 'packs', 'settings'];
const MENU_TIMEOUT_MS = 10_000;
const TAP_TIMEOUT_MS = 3000;
const LANDSCAPE = { name: 'landscape-740', width: 740, height: 360 };
const PHONE_SIZES = [
  ...VIEWPORTS.filter((viewport) => viewport.name.startsWith('phone-') && viewport.name !== 'phone-landscape'),
  LANDSCAPE,
];

interface MenuReading {
  size: string;
  shellHeight: number;
  menu: { top: number; bottom: number };
  items: { screen: string; top: number; bottom: number; isOnTopAtCenter: boolean }[];
}

async function resizeShell(page: Page, size: { width: number; height: number }) {
  await page.setViewportSize({ width: size.width, height: size.height });
  await page.waitForFunction((height) => Math.round(document.getElementById('phone-shell')?.getBoundingClientRect().height ?? 0) === height, size.height, { timeout: MENU_TIMEOUT_MS });
}

async function turnOnEveryPanel(page: Page) {
  await page.evaluate(async () => {
    const cardDebugUrl = '/session-card/card-debug.ts';
    const { setDebugMode } = await import(cardDebugUrl);
    setDebugMode(true);
  });
  await openMenu(page);
  for (const view of EVERY_BUILT_IN_MENU_PANEL) await moreRow(page, view).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
}

async function openMenu(page: Page) {
  if (!await page.locator(ROWS).isVisible()) await phoneKey(page, 'more').tap();
  await page.locator(ROWS).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
}

function readMenu(page: Page, size: string): Promise<MenuReading> {
  return page.evaluate(({ menuSelector, itemSelector, idPrefix, sizeName }) => {
    const menu = document.querySelector<HTMLElement>(menuSelector);
    const shell = document.getElementById('phone-shell');
    if (!menu || !shell) throw new Error('the phone More screen is not built');
    const menuBox = menu.getBoundingClientRect();
    const items = [...menu.querySelectorAll<HTMLElement>(itemSelector)].map((item) => {
      const box = item.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { screen: item.id.slice(idPrefix.length), top: Math.round(box.top), bottom: Math.round(box.bottom), isOnTopAtCenter: hit !== null && item.contains(hit) };
    });
    return { size: sizeName, shellHeight: Math.round(shell.getBoundingClientRect().height), menu: { top: Math.round(menuBox.top), bottom: Math.round(menuBox.bottom) }, items };
  }, { menuSelector: ROWS, itemSelector: ROW, idPrefix: ROW_ID_PREFIX, sizeName: size });
}

async function captureMenu(page: Page, size: string, captureDirectory: string, capturePrefix: string) {
  await openMenu(page);
  const reading = await readMenu(page, size);
  await page.screenshot({ path: path.join(captureDirectory, `${capturePrefix}--more-menu-${size}.png`) });
  return reading;
}

async function captureEverySize(page: Page, captureDirectory: string, capturePrefix: string) {
  const readings: MenuReading[] = [];
  for (const size of PHONE_SIZES) {
    await resizeShell(page, size);
    readings.push(await captureMenu(page, size.name, captureDirectory, capturePrefix));
  }
  fs.writeFileSync(path.join(captureDirectory, `${capturePrefix}--more-menu-boxes.json`), `${JSON.stringify(readings, null, 2)}\n`, 'utf8');
}

async function menuScreens(page: Page) {
  await openMenu(page);
  return page.locator(`${ROWS} ${ROW}`).evaluateAll((items, idPrefix) => items.map((item) => item.id.slice(idPrefix.length)), ROW_ID_PREFIX);
}

const phoneKeyIds = (page: Page) => page.locator('.phone-keys .cassette-key').evaluateAll((keys) => keys.map((key) => key.id.replace(/^phone-key-/, '')).join());

async function tapPin(page: Page, view: string, expectedKeys: string) {
  await openMenu(page);
  await page.locator(`[id="more-pin-${view}"]`).tap();
  await page.waitForFunction((expected) => [...document.querySelectorAll('.phone-keys .cassette-key')].map((key) => key.id.replace(/^phone-key-/, '')).join() === expected, expectedKeys, { timeout: MENU_TIMEOUT_MS })
    .catch(async () => assert.equal(await phoneKeyIds(page), expectedKeys, `the keys after tapping the ${view} pin`));
}

async function pinnedViewGetsTheFreeKey(page: Page, captureDirectory: string, capturePrefix: string) {
  assert.equal(await phoneKeyIds(page), 'board,terminal,display,more', 'Display has the free key until the operator picks another');
  await tapPin(page, 'benchmarks', 'board,terminal,benchmarks,more');
  await page.screenshot({ path: path.join(captureDirectory, `${capturePrefix}--more-menu-pinned.png`) });
  await phoneKey(page, 'board').tap();
  await phoneKey(page, 'benchmarks').tap();
  await page.locator('section.phone-screen[data-screen="benchmarks"]').waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  assert.equal(await page.locator('.phone-keys .cassette-key[data-latched]').evaluateAll((keys) => keys.map((key) => key.id).join()), 'phone-key-benchmarks', 'the pinned view lights its own key');
  await page.goBack();
  await page.locator('section.phone-screen[data-screen="board"]').waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  const packView = 'pack:pin-probe/main';
  const showPackPanel = (label: string) => page.evaluate(async ({ viewId, panelLabel, ingestUrl, seqUrl }) => {
    const { ingestControlMessage } = (await import(ingestUrl)) as { ingestControlMessage: (message: unknown) => void };
    const { currentSeq } = (await import(seqUrl)) as { currentSeq: () => number };
    ingestControlMessage({
      type: 'packs-status', seq: currentSeq() + 1, packs: [], sources: [], themes: [], launchers: [], providers: [], warnings: [],
      panels: panelLabel === '' ? [] : [{ viewId, id: 'main', pack: 'pin-probe', label: panelLabel, entryUrl: 'about:blank#pin-probe', iconUrl: null, reads: [], acts: [], isAttentionRaised: false }],
    });
  }, { viewId: packView, panelLabel: label, ingestUrl: '/state/ingest.ts', seqUrl: '/state/seq.ts' });
  await showPackPanel('Old name');
  await tapPin(page, packView, `board,terminal,${packView},more`);
  await showPackPanel('New name');
  await phoneKey(page, packView).getByText('New name').waitFor({ timeout: MENU_TIMEOUT_MS });
  await tapPin(page, packView, 'board,terminal,more');
  await showPackPanel('');
  await tapPin(page, 'display', 'board,terminal,display,more');
}

async function tapItemAndLand(page: Page, screen: string, place: string) {
  await openMenu(page);
  await moreRow(page, screen).tap({ timeout: TAP_TIMEOUT_MS }).catch((error: unknown) => {
    throw new Error(`the ${screen} More row cannot be tapped at ${place}: ${String(error).split('\n')[0]}`);
  });
  await page.locator(`section.phone-screen[data-screen="${screen}"]`).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  assert.equal(await page.locator(ROWS).isVisible(), false, `${screen} replaces the More screen at ${place}`);
  assert.equal(await page.locator('.phone-keys .cassette-key[data-latched]').evaluateAll((keys) => keys.map((key) => key.id).join()), 'phone-key-more', `More alone stays pushed in while ${screen} shows at ${place}`);
}

async function tabThroughEveryItem(page: Page, place: string) {
  const screens = await menuScreens(page);
  await moreRow(page, screens[0]).focus();
  for (const screen of screens) {
    if (screen !== screens[0]) {
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
    }
    const focused = await page.evaluate(() => {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const box = active?.getBoundingClientRect();
      const hit = box ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) : null;
      return { id: active?.id ?? '', isOnTopAtCenter: !!active && hit !== null && active.contains(hit) };
    });
    assert.equal(focused.id, `${ROW_ID_PREFIX}${screen}`, `Tab reaches the ${screen} item next at ${place}`);
    assert.ok(focused.isOnTopAtCenter, `the focused ${screen} item is in view and on top at ${place}`);
  }
}

async function swipeBackReturnsToMore(page: Page) {
  await phoneKey(page, 'board').tap();
  await tapItemAndLand(page, 'benchmarks', 'the swipe back');
  await page.goBack();
  await page.locator(ROWS).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await page.goBack();
  await page.locator('section.phone-screen[data-screen="board"]').waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
}

const historyIndex = (page: Page) => page.evaluate(() => navigation.currentEntry?.index);

async function reloadUnwindsMoreHistory(page: Page) {
  await phoneKey(page, 'board').tap();
  await page.waitForFunction(() => history.state === null, undefined, { timeout: MENU_TIMEOUT_MS });
  const boardIndex = await historyIndex(page);
  await tapItemAndLand(page, 'benchmarks', 'the reload');
  await page.evaluate(() => { history.replaceState({ ...history.state, glimmervoidScreen: 'pack:removed' }, ''); });
  await page.reload();
  await page.locator('section.phone-screen[data-screen="board"]').waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await page.waitForFunction(() => history.state === null, undefined, { timeout: MENU_TIMEOUT_MS });
  assert.equal(await historyIndex(page), boardIndex, 'a reload on a view that is gone leaves no More entry under Focus');
}

async function noKeyStaysHeld(page: Page) {
  await page.evaluate(() => { Reflect.deleteProperty(window, 'AudioContext'); });
  const centerOf = async (key: string, id: number) => {
    const box = await phoneKey(page, key).boundingBox();
    assert.ok(box, `the ${key} key has a box`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, id };
  };
  const firstFinger = await centerOf('board', 2);
  const secondFinger = await centerOf('more', 1);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [firstFinger] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [secondFinger, firstFinger] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  await page.locator(ROWS).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await page.waitForFunction(() => document.querySelector('.phone-keys .cassette-key[data-held]') === null, undefined, { timeout: TAP_TIMEOUT_MS });
}

async function returnRestoresFocus(page: Page) {
  const screen = 'settings';
  await tapItemAndLand(page, screen, 'the focus return');
  const sectionSelector = `section.phone-screen[data-screen="${screen}"]`;
  const focusTarget = page.locator(`${sectionSelector} button:visible`).last();
  await focusTarget.focus();
  const focusLabel = await focusTarget.evaluate((button) => button.textContent?.trim() ?? '');
  await phoneKey(page, 'board').tap();
  await page.locator('section.phone-screen[data-screen="board"]').waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await tapItemAndLand(page, screen, 'the focus return');
  const focusAfterReturn = await page.evaluate((selector) => {
    const section = document.querySelector<HTMLElement>(selector);
    const active = document.activeElement;
    return { isInside: !!section && !section.hidden && active instanceof HTMLElement && section.contains(active), label: active?.textContent?.trim() ?? '' };
  }, sectionSelector);
  assert.ok(focusAfterReturn.isInside, `returning to ${screen} puts focus back inside its shown section`);
  assert.equal(focusAfterReturn.label, focusLabel, `returning to ${screen} restores focus to the control it left on`);
}

async function tappedControlReturnsWithoutFocusRing(page: Page) {
  const boardSection = page.locator('section.phone-screen[data-screen="board"]');
  const terminalSection = page.locator('section.phone-screen[data-screen="terminal"]');
  const attentionJumpRow = boardSection.locator('.attention-banner-jump-row');
  const isRingShown = () => attentionJumpRow.evaluate((row) => row.matches(':focus-visible'));
  await phoneKey(page, 'board').tap();
  await boardSection.waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await attentionJumpRow.tap();
  assert.equal(await isRingShown(), false, 'tapping the attention banner shows no focus ring');
  await phoneKey(page, 'terminal').tap();
  await terminalSection.waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await terminalSection.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Shift');
  await phoneKey(page, 'board').tap();
  await boardSection.waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  await page.waitForFunction(() => document.activeElement?.matches('.attention-banner-jump-row'), undefined, { timeout: MENU_TIMEOUT_MS });
  assert.equal(await isRingShown(), false, 'returning to Focus after typing shows no focus ring on the tapped attention banner');
}

export async function verifyPhoneMoreMenuReach(page: Page, captureDirectory: string, capturePrefix: string): Promise<string> {
  const originalViewport = page.viewportSize();
  assert.ok(originalViewport, 'the page has a viewport');
  await turnOnEveryPanel(page);
  await captureEverySize(page, captureDirectory, capturePrefix);
  const itemCount = (await menuScreens(page)).length;
  for (const size of PHONE_SIZES) {
    await resizeShell(page, size);
    const screens = await menuScreens(page);
    await tapItemAndLand(page, screens[0], size.name);
    await tapItemAndLand(page, screens[screens.length - 1], size.name);
    await tabThroughEveryItem(page, size.name);
  }
  await resizeShell(page, originalViewport);
  await pinnedViewGetsTheFreeKey(page, captureDirectory, capturePrefix);
  await swipeBackReturnsToMore(page);
  await returnRestoresFocus(page);
  await tappedControlReturnsWithoutFocusRing(page);
  await reloadUnwindsMoreHistory(page);
  await noKeyStaysHeld(page);
  return `with ${itemCount} items listed, the first and last More rows land on their views with More alone pushed in and Tab reaches every item at ${PHONE_SIZES.map((size) => size.name).join(', ')}, and Back from a view returns to More then Focus, returning to settings restores its focus, a tapped attention banner returns without a focus ring, a reload on a view that is gone leaves no More entry under Focus, and no key stays held after two overlapping fingers without Web Audio`;
}
