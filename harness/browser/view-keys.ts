import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { seedSessions } from './rail-minimize.ts';
import { showView, viewKey } from './show-view.ts';

interface ViewKeysOptions {
  page: Page;
  shotPrefix: string;
}

const KEY_TIMEOUT_MS = 20_000;
const JUMP_KEY = process.platform === 'darwin' ? 'Meta+KeyJ' : 'Alt+KeyJ';

async function readKeys(page: Page): Promise<{ keys: string[]; latched: string[]; shownView: string | null }> {
  return page.evaluate(() => {
    const keys = [...document.querySelectorAll<HTMLElement>('#view-keys-host .cassette-key')];
    const viewOf = (key: HTMLElement) => key.id.replace(/^view-key-/, '');
    const shownPanel = [...document.querySelectorAll<HTMLElement>('#app-main > [id^="view-"]')].find((panel) => !panel.hidden);
    return {
      keys: keys.map(viewOf),
      latched: keys.filter((key) => key.getAttribute('aria-current') === 'page').map(viewOf),
      shownView: shownPanel?.id.replace(/^view-/, '') ?? null,
    };
  });
}

async function expectShown(page: Page, view: string, latchedKey: string, message: string): Promise<void> {
  await page.locator(`[id="view-${view}"]`).waitFor({ state: 'visible' });
  const reading = await readKeys(page);
  assert.equal(reading.shownView, view, `${message}: the shown view`);
  assert.deepEqual(reading.latched, [latchedKey], `${message}: exactly one key is pushed in`);
}

async function verifyRailStays(page: Page, view: string): Promise<void> {
  for (const selector of ['#view-keys-host', '#focus-rail .session-row[data-id="mock-gv-3"]', '#focus-rail .attention-banner', '.rail [data-action="add-session"]', '#rail-tools [data-action="toggle-mute"]', '#rail-tools [data-action="open-shortcuts-help"]']) {
    assert.equal(await page.locator(selector).first().isVisible(), true, `${selector} stays on the rail in ${view}`);
  }
}

async function verifyLostConnectionShows(page: Page): Promise<void> {
  const setConnection = (state: string, text: string) => page.evaluate((shown) => {
    const connection = document.getElementById('connection-status');
    if (connection) connection.dataset.state = shown.state;
    const label = connection?.querySelector('.connection-label');
    if (label) label.textContent = shown.text;
  }, { state, text });
  await setConnection('disconnected', 'Disconnected');
  const isLabelWhole = await page.evaluate(() => {
    const label = document.querySelector('#rail-brand .connection-label');
    return label !== null && label.checkVisibility() && label.clientWidth > 0 && label.scrollWidth <= label.clientWidth;
  });
  assert.equal(isLabelWhole, true, 'a lost connection is named in full beside the logo');
  await setConnection('connected', 'Connected');
}

async function moreRowViews(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('.more-row')].map((row) => row.id.replace(/^more-row-/, '')));
}

const viewPin = (page: Page, view: string) => page.locator(`[id="more-pin-${view}"]`);

async function pressPin(page: Page, view: string, expectedKeys: string[], message: string): Promise<void> {
  await viewPin(page, view).click();
  await page.waitForFunction((expected) => [...document.querySelectorAll('#view-keys-host .cassette-key')].map((key) => key.id.replace(/^view-key-/, '')).join() === expected, expectedKeys.join(), { timeout: KEY_TIMEOUT_MS })
    .catch(async () => assert.deepEqual((await readKeys(page)).keys, expectedKeys, message));
}

async function verifyPins(page: Page, shotPrefix: string): Promise<void> {
  const packView = 'pack:pin-probe/main';
  const showPackPanel = () => page.evaluate(async ({ viewId, ingestUrl, seqUrl }) => {
    const { currentSeq } = (await import(seqUrl)) as { currentSeq: () => number };
    const { ingestControlMessage } = (await import(ingestUrl)) as { ingestControlMessage: (message: unknown) => void };
    ingestControlMessage({
      type: 'packs-status', seq: currentSeq() + 1, packs: [], sources: [], themes: [], launchers: [], providers: [], warnings: [],
      panels: [{ viewId, id: 'main', pack: 'pin-probe', label: 'A pack with a long name', entryUrl: 'about:blank#pin-probe', iconUrl: null, reads: [], acts: [], isAttentionRaised: false }],
    });
  }, { viewId: packView, ingestUrl: '/state/ingest.ts', seqUrl: '/state/seq.ts' });
  await showPackPanel();
  await viewKey(page, 'more').click();
  assert.equal(await viewPin(page, 'focus').count() + await viewPin(page, 'more').count(), 0, 'Focus and More have no pin');
  await pressPin(page, packView, ['focus', packView, 'more'], 'a pack panel takes a free key while the views chosen before are off');
  await viewKey(page, packView).click();
  await expectShown(page, packView, packView, 'pressing the pack key');
  await viewKey(page, 'more').click();
  await pressPin(page, 'benchmarks', ['focus', 'benchmarks', packView, 'more'], 'a second pin fills the last key');
  await page.screenshot({ path: `${shotPrefix}-6-pinned-pack.png` });
  await pressPin(page, packView, ['focus', 'benchmarks', 'more'], 'pressing a lit pin takes the key away');
  await pressPin(page, packView, ['focus', 'benchmarks', packView, 'more'], 'the pack is pinned again, after Arena');
  await pressPin(page, 'settings', ['focus', 'settings', packView, 'more'], 'a third pin replaces the one pinned longest ago');
  await page.reload();
  await viewKey(page, 'settings').waitFor({ timeout: KEY_TIMEOUT_MS });
  assert.deepEqual((await readKeys(page)).keys, ['focus', 'settings', 'more'], 'the choice survives a reload, and a pack that is off has no key');
  await showPackPanel();
  await viewKey(page, packView).waitFor({ timeout: KEY_TIMEOUT_MS });
  await viewKey(page, 'more').click();
  await pressPin(page, 'settings', ['focus', packView, 'more'], 'pressing a lit pin takes the key away');
  await pressPin(page, packView, ['focus', 'more'], 'Focus and More stay with nothing pinned');
  await page.evaluate(async (actionUrl) => {
    const { default: updateSettings } = (await import(actionUrl)) as { default: (input: { settings: Record<string, unknown> }) => Promise<unknown> };
    await updateSettings({ settings: { viewKeys: ['prs', 'usage'] } });
  }, '/state/actions/update-settings.ts');
}

async function verifyTouchTap(page: Page): Promise<void> {
  await showView(page, 'settings');
  const box = await viewKey(page, 'focus').boundingBox();
  assert.ok(box, 'the Focus key has a box');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp.detach();
  await expectShown(page, 'focus', 'focus', 'a touch tap on Focus');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.cassette-key')?.id ?? null), null, 'a tap leaves focus off the key');
}

async function verifyThemes(page: Page): Promise<void> {
  const findings = await page.evaluate(async (themeModuleUrl) => {
    const themeModule = (await import(themeModuleUrl)) as { getThemeList: () => { id: string }[]; applyTheme: (themeId: string) => void; currentThemeColors: () => { id: string | null } };
    const shownThemeId = themeModule.currentThemeColors().id;
    const unstyled: string[] = [];
    for (const theme of themeModule.getThemeList()) {
      themeModule.applyTheme(theme.id);
      const inkOf = (selector: string) => getComputedStyle(document.querySelector(selector) ?? document.body).color;
      if (inkOf('.cassette-key[data-latched] .cassette-key-label') === inkOf('.cassette-key:not([data-latched]) .cassette-key-label')) unstyled.push(theme.id);
    }
    if (shownThemeId !== null) themeModule.applyTheme(shownThemeId);
    return unstyled;
  }, '/theme.ts');
  assert.deepEqual(findings, [], 'every theme marks the pushed-in key');
}

async function verifyAddSessionRow(page: Page): Promise<void> {
  await page.locator('#focus-rail').evaluate((rail) => { rail.scrollTop = rail.scrollHeight; });
  const rows = await page.locator('#focus-rail .session-row').last().boundingBox();
  const addRow = await page.locator('.rail [data-action="add-session"]').boundingBox();
  assert.ok(rows && addRow && addRow.y >= rows.y + rows.height - 1, 'the Session row comes after the last session');
  const viewport = page.viewportSize();
  assert.ok(viewport);
  await page.setViewportSize({ width: viewport.width, height: 420 });
  const isScrollable = await page.locator('#focus-rail').evaluate((rail) => { rail.scrollTop = 0; return rail.scrollHeight > rail.clientHeight; });
  assert.equal(isScrollable, true, 'the short window makes the list scroll');
  assert.equal(await page.evaluate(() => {
    const rect = document.querySelector('.rail [data-action="add-session"]')?.getBoundingClientRect();
    return rect ? document.elementFromPoint(rect.left + 20, rect.top + rect.height / 2)?.closest<HTMLElement>('button')?.dataset.action : null;
  }), 'add-session', 'the Session row stays in reach at the bottom of a scrolled list');
  await page.setViewportSize(viewport);
}

export async function verifyViewKeys({ page, shotPrefix }: ViewKeysOptions): Promise<{ ok: boolean; detail: string }> {
  try {
    await viewKey(page, 'focus').waitFor({ timeout: KEY_TIMEOUT_MS });
    await seedSessions(page);
    await page.evaluate(async (viewTabsUrl) => {
      const viewTabs = (await import(viewTabsUrl)) as { applySurfaceSettings: (settings: Record<string, unknown>) => void };
      viewTabs.applySurfaceSettings({ teamReview: { enabled: false } });
    }, '/boot/view-tabs.ts');
    const { keys } = await readKeys(page);
    assert.deepEqual(keys, ['focus', 'usage', 'more'], 'Reviews is off in this server, so it has no key; Boards never has one');
    assert.ok((await page.locator('#app-main').boundingBox())?.y === 0, 'no bar sits above the views');
    await viewKey(page, 'focus').click();
    await expectShown(page, 'focus', 'focus', 'pressing Focus');
    await verifyRailStays(page, 'focus');
    await verifyLostConnectionShows(page);
    await verifyAddSessionRow(page);
    await page.screenshot({ path: `${shotPrefix}-1-focus.png` });

    await viewKey(page, 'usage').click();
    await expectShown(page, 'usage', 'usage', 'pressing Usage');
    await verifyRailStays(page, 'usage');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shotPrefix}-2-usage.png` });

    await viewKey(page, 'more').click();
    await expectShown(page, 'more', 'more', 'pressing More');
    await verifyRailStays(page, 'more');
    const rowViews = await moreRowViews(page);
    assert.ok(rowViews.includes('settings') && rowViews.includes('packs'), `More lists the other views (${rowViews.join(', ')})`);
    assert.equal(rowViews.some((view) => ['focus', 'more', 'boards', 'prs'].includes(view)), false, 'More shows no fixed key and no view that is off or phone only');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shotPrefix}-3-more.png` });
    for (const view of rowViews) {
      await page.locator(`[id="more-row-${view}"]`).click();
      await expectShown(page, view, keys.includes(view) ? view : 'more', `opening ${view} from More`);
      await viewKey(page, 'more').click();
      await expectShown(page, 'more', 'more', `pressing More inside ${view}`);
    }

    await page.locator('#rail-tools [data-action="open-shortcuts-help"]').click();
    await expectShown(page, 'settings', 'more', 'pressing Help');
    await page.locator('#view-settings .shortcut-groups').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#view-settings .status-legend').count(), 2, 'Help explains the session statuses and the pull request icons');
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shotPrefix}-4-help.png` });
    await page.locator('#view-settings .status-legend').last().scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shotPrefix}-5-help-status-key.png` });
    await page.locator('#focus-rail .session-row[data-id="mock-gv-3"]').click();
    await expectShown(page, 'focus', 'focus', 'pressing a session from Settings');
    assert.equal(await page.locator('#focus-rail .session-row[aria-selected="true"]').getAttribute('data-id'), 'mock-gv-3', 'the pressed session is the one shown');
    await showView(page, 'settings');
    await page.keyboard.press(JUMP_KEY);
    await expectShown(page, 'focus', 'focus', 'the next attention shortcut from Settings');
    assert.equal(await page.locator('#focus-rail .session-row[aria-selected="true"]').getAttribute('data-id'), 'mock-gv-1', 'the shortcut opens the next session needing the operator');

    await viewKey(page, 'usage').focus();
    await page.keyboard.press('Enter');
    await expectShown(page, 'usage', 'usage', 'Enter on Usage');
    await verifyTouchTap(page);
    await verifyThemes(page);
    await verifyPins(page, shotPrefix);
    return { ok: true, detail: `one key pushed in, rail in every view, More opens ${rowViews.join(', ')}, session press and next attention from Settings, keyboard, touch, every theme, pins` };
  } catch (error) {
    await page.screenshot({ path: `${shotPrefix}-failed.png` });
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}
