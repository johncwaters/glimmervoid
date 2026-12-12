import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { dismissOrdinaryNotice, showOrdinaryNotice } from './notice-helpers.ts';
import { VIEWPORTS } from './cases-core.ts';

const MORE_BUTTON = 'button.phone-nav-item[aria-expanded]';
const MENU = '.phone-nav-more-menu';
const SHOWN_MENU_ITEMS = 'button.phone-nav-menu-item:not([hidden])';
const EVERY_BUILT_IN_MENU_PANEL = ['prs', 'usage', 'radar', 'community', 'trace', 'benchmarks', 'wargames', 'packs', 'settings'];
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
  await page.waitForFunction((screens) => screens.every((screen) => {
    const item = document.querySelector<HTMLButtonElement>(`button.phone-nav-menu-item[data-screen="${screen}"]`);
    return item !== null && !item.hidden;
  }), EVERY_BUILT_IN_MENU_PANEL, { timeout: MENU_TIMEOUT_MS });
}

async function openMenu(page: Page) {
  const moreButton = page.locator(MORE_BUTTON).first();
  if (await moreButton.getAttribute('aria-expanded') !== 'true') await moreButton.tap();
  await page.locator(MENU).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
}

async function closeMenu(page: Page) {
  const moreButton = page.locator(MORE_BUTTON).first();
  if (await moreButton.getAttribute('aria-expanded') === 'true') await moreButton.tap();
}

function readMenu(page: Page, size: string): Promise<MenuReading> {
  return page.evaluate(({ menuSelector, itemSelector, sizeName }) => {
    const menu = document.querySelector<HTMLElement>(menuSelector);
    const shell = document.getElementById('phone-shell');
    if (!menu || !shell) throw new Error('the phone More menu is not built');
    const menuBox = menu.getBoundingClientRect();
    const items = [...menu.querySelectorAll<HTMLElement>(itemSelector)].map((item) => {
      const box = item.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { screen: item.dataset.screen ?? '', top: Math.round(box.top), bottom: Math.round(box.bottom), isOnTopAtCenter: hit !== null && item.contains(hit) };
    });
    return { size: sizeName, shellHeight: Math.round(shell.getBoundingClientRect().height), menu: { top: Math.round(menuBox.top), bottom: Math.round(menuBox.bottom) }, items };
  }, { menuSelector: MENU, itemSelector: SHOWN_MENU_ITEMS, sizeName: size });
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
  await closeMenu(page);
  await showOrdinaryNotice(page);
  await resizeShell(page, LANDSCAPE);
  readings.push(await captureMenu(page, `${LANDSCAPE.name}-notice`, captureDirectory, capturePrefix));
  await closeMenu(page);
  await dismissOrdinaryNotice(page);
  fs.writeFileSync(path.join(captureDirectory, `${capturePrefix}--more-menu-boxes.json`), `${JSON.stringify(readings, null, 2)}\n`, 'utf8');
}

async function menuScreens(page: Page) {
  await openMenu(page);
  return page.locator(SHOWN_MENU_ITEMS).evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.screen ?? ''));
}

async function tapItemAndLand(page: Page, screen: string, place: string) {
  await openMenu(page);
  const item = page.locator(`${SHOWN_MENU_ITEMS}[data-screen="${screen}"]`).first();
  await item.tap({ timeout: TAP_TIMEOUT_MS }).catch((error: unknown) => {
    throw new Error(`the ${screen} More menu item cannot be tapped at ${place}: ${String(error).split('\n')[0]}`);
  });
  await page.locator(`section.phone-screen[data-screen="${screen}"]`).waitFor({ state: 'visible', timeout: MENU_TIMEOUT_MS });
  assert.equal(await page.locator(MENU).isVisible(), false, `tapping ${screen} at ${place} closes the More menu`);
}

async function tabThroughEveryItem(page: Page, place: string) {
  const screens = await menuScreens(page);
  await page.locator(MORE_BUTTON).first().focus();
  for (const screen of screens) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const box = active?.getBoundingClientRect();
      const hit = box ? document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) : null;
      return { screen: active?.dataset.screen ?? '', isOnTopAtCenter: !!active && hit !== null && active.contains(hit) };
    });
    assert.equal(focused.screen, screen, `Tab reaches the ${screen} item next at ${place}`);
    assert.ok(focused.isOnTopAtCenter, `the focused ${screen} item is in view and on top at ${place}`);
  }
  await closeMenu(page);
}

async function returnRestoresFocus(page: Page) {
  const screen = 'settings';
  await tapItemAndLand(page, screen, 'the focus return');
  const sectionSelector = `section.phone-screen[data-screen="${screen}"]`;
  const focusTarget = page.locator(`${sectionSelector} button:visible`).last();
  await focusTarget.focus();
  const focusLabel = await focusTarget.evaluate((button) => button.textContent?.trim() ?? '');
  await page.locator('.phone-nav > .phone-nav-item[data-screen="board"]').tap();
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
  await resizeShell(page, LANDSCAPE);
  await showOrdinaryNotice(page);
  await tapItemAndLand(page, (await menuScreens(page))[0], `${LANDSCAPE.name} under a notice`);
  await dismissOrdinaryNotice(page);
  await resizeShell(page, originalViewport);
  await returnRestoresFocus(page);
  return `with ${itemCount} items listed, the first and last More menu items land on their views and Tab reaches every item at ${PHONE_SIZES.map((size) => size.name).join(', ')}, and the first item taps through over a notice, and returning to settings restores its focus`;
}
