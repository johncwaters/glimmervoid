import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

const TAB_TIMEOUT_MS = 20_000;

export interface HeaderTabsCheckResult {
  ok: boolean;
  detail: string;
}

interface TabBarSnapshot {
  views: string[];
  selectedView: string | null;
  focusedView: string | null;
  shownPanelView: string | null;
}

async function readTabBar(page: Page): Promise<TabBarSnapshot> {
  return page.evaluate(() => {
    const tabs = [...document.querySelectorAll<HTMLElement>('#header-tabs [role="tab"]')];
    const viewOf = (element: Element | null | undefined) => element?.id.replace(/^tab-/, '') ?? null;
    const shownPanel = [...document.querySelectorAll<HTMLElement>('[role="tabpanel"][id^="view-"]')].find((panel) => !panel.hidden);
    return {
      views: tabs.map((tab) => viewOf(tab) ?? ''),
      selectedView: viewOf(tabs.find((tab) => tab.getAttribute('aria-selected') === 'true')),
      focusedView: tabs.includes(document.activeElement as HTMLElement) ? viewOf(document.activeElement) : null,
      shownPanelView: shownPanel?.id.replace(/^view-/, '') ?? null,
    };
  });
}

async function expectSelected(page: Page, expectedView: string, message: string): Promise<TabBarSnapshot> {
  const deadline = Date.now() + 2_000;
  let snapshot = await readTabBar(page);
  while (Date.now() < deadline && (snapshot.selectedView !== expectedView || snapshot.shownPanelView !== expectedView || snapshot.focusedView !== expectedView)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    snapshot = await readTabBar(page);
  }
  assert.equal(snapshot.selectedView, expectedView, `${message}: the selected tab`);
  assert.equal(snapshot.shownPanelView, expectedView, `${message}: the shown view`);
  assert.equal(snapshot.focusedView, expectedView, `${message}: focus stays on the selected tab (focus is on ${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)})`);
  return snapshot;
}

async function verifyTabThemes(page: Page): Promise<void> {
  const unstyledByTheme = await page.evaluate(async (themeModuleUrl) => {
    const themeModule = (await import(themeModuleUrl)) as { getThemeList: () => { id: string }[]; applyTheme: (themeId: string) => void; currentThemeColors: () => { id: string | null } };
    const shownThemeId = themeModule.currentThemeColors().id;
    const findings: string[] = [];
    for (const theme of themeModule.getThemeList()) {
      themeModule.applyTheme(theme.id);
      const list = document.querySelector<HTMLElement>('#header-tabs[role="tablist"]');
      if (!list || getComputedStyle(list).display !== 'flex') findings.push(`${theme.id}: the tab list is not the flex header row`);
      for (const tab of document.querySelectorAll<HTMLElement>('#header-tabs [role="tab"]')) {
        const tabStyle = getComputedStyle(tab);
        if (tabStyle.borderTopStyle === 'outset' || tabStyle.appearance !== 'none') findings.push(`${theme.id}: tab ${tab.id} keeps the browser button style`);
        if (!tab.classList.contains('header-tab')) findings.push(`${theme.id}: tab ${tab.id} lacks the header-tab class`);
      }
    }
    if (shownThemeId !== null) themeModule.applyTheme(shownThemeId);
    return findings;
  }, '/theme.ts');
  assert.deepEqual(unstyledByTheme, [], 'every theme styles the header tab bar');
}

async function arrowRightFromFocus(page: Page, views: readonly string[], message: string): Promise<void> {
  await page.locator('#tab-focus').focus();
  await page.keyboard.press('ArrowRight');
  await expectSelected(page, views[(views.indexOf('focus') + 1) % views.length], message);
}

async function verifyArrowsAfterPressWithoutClick(page: Page, views: readonly string[]): Promise<void> {
  const focusTab = page.locator('#tab-focus');
  await focusTab.click();
  await focusTab.click({ button: 'right' });
  await page.keyboard.press('Escape');
  await arrowRightFromFocus(page, views, 'ArrowRight after a right-click on a tab');
  await focusTab.click();
  const focusBox = await focusTab.boundingBox();
  assert.ok(focusBox, 'the Focus tab has a box');
  await page.mouse.move(focusBox.x + focusBox.width / 2, focusBox.y + focusBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(focusBox.x + focusBox.width / 2, focusBox.y + 300, { steps: 5 });
  await page.mouse.up();
  await arrowRightFromFocus(page, views, 'ArrowRight after a press that slid off the tab');
  await focusTab.click();
}

async function verifyTouchTapRestoresViewFocus(page: Page): Promise<void> {
  await page.locator('#tab-focus').click();
  await page.locator('#tab-settings').click();
  const focusBox = await page.locator('#tab-focus').boundingBox();
  assert.ok(focusBox, 'the Focus tab has a box');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  const touchPoint = { x: focusBox.x + focusBox.width / 2, y: focusBox.y + focusBox.height / 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp.detach();
  const deadline = Date.now() + 2_000;
  let snapshot = await readTabBar(page);
  while (Date.now() < deadline && snapshot.shownPanelView !== 'focus') {
    await new Promise((resolve) => setTimeout(resolve, 50));
    snapshot = await readTabBar(page);
  }
  assert.equal(snapshot.shownPanelView, 'focus', 'a touch tap on the Focus tab shows Focus');
  assert.equal(snapshot.focusedView, null, 'a touch tap restores focus into the view, as a click does, instead of keeping it on the tab');
}

export async function verifyHeaderTabs(page: Page): Promise<HeaderTabsCheckResult> {
  try {
    const focusTab = page.locator('#header-tabs [role="tab"]#tab-focus');
    await focusTab.waitFor({ timeout: TAB_TIMEOUT_MS });
    await focusTab.click();
    const { views } = await expectSelected(page, 'focus', 'clicking Focus');
    assert.ok(views.length > 2, `the tab bar shows more than two views (${views.join(', ')})`);
    assert.equal(views.includes('prs'), false, 'a gated view with its feature off has no tab to reach');
    assert.equal(views.includes('boards'), false, 'the phone-only Boards view has no desktop tab');
    const focusIndex = views.indexOf('focus');
    await page.keyboard.press('ArrowRight');
    await expectSelected(page, views[(focusIndex + 1) % views.length], 'ArrowRight');
    await page.keyboard.press('ArrowLeft');
    await expectSelected(page, 'focus', 'ArrowLeft');
    await page.keyboard.press('End');
    await expectSelected(page, views[views.length - 1], 'End');
    await page.keyboard.press('ArrowRight');
    await expectSelected(page, views[0], 'ArrowRight past the last tab wraps');
    await page.keyboard.press('End');
    await page.keyboard.press('Home');
    await expectSelected(page, views[0], 'Home');
    await page.keyboard.press('s');
    await expectSelected(page, views[0], 'a letter on a tab switches nothing');
    await page.keyboard.press('Alt+ArrowRight');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterViewStep = await readTabBar(page);
    assert.ok(afterViewStep.selectedView === views[0] || afterViewStep.selectedView === views[1], `Alt+ArrowRight on a tab moves at most one tab, got ${afterViewStep.selectedView}`);
    await page.keyboard.press('Home');
    await expectSelected(page, views[0], 'Home after the view-step shortcut');
    await page.keyboard.press('Tab');
    assert.equal((await readTabBar(page)).focusedView, null, 'Tab leaves the tab list');
    await verifyArrowsAfterPressWithoutClick(page, views);
    await verifyTouchTapRestoresViewFocus(page);
    await verifyTabThemes(page);
    await focusTab.click();
    await expectSelected(page, 'focus', 'clicking Focus again');
    return { ok: true, detail: `arrows, Home, End, wrap, gated tabs skipped, letters ignored, view-step shortcut once, Tab leaves, arrows after right-click and slide-off, touch tap restores view focus, every theme (${views.join(', ')})` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
