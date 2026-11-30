import assert from 'node:assert/strict';
import type { Page, Request, Route } from 'playwright-core';

const BOOT_TIMEOUT_MS = 30_000;
const MOUNT_TIMEOUT_MS = 20_000;
const MOUNT_SETTLE_MS = 400;
const SETTINGS_MODULE_PATH = '/settings/SettingsPanel.tsx';
const PACKS_MODULE_PATH = '/packs/packs-catalog.ts';
const LAZY_VIEW_MODULE_PATHS = new Set([
  '/board-session/board-session-view.ts',
  '/github/review-queue-panel.ts',
  '/usage/usage-panel.ts',
  '/radar/radar-panel.ts',
  '/community/community-panel.ts',
  '/whiteboard/boards-view.ts',
  '/trace-panel.ts',
  '/arena/arena-panel.ts',
  '/wargames/wargames-panel.ts',
  PACKS_MODULE_PATH,
  SETTINGS_MODULE_PATH,
]);
const RAIL_STATUS_KEY_SELECTOR = '#focus-rail details.rail-status-key';

export interface LazyViewsCheckResult {
  ok: boolean;
  detail: string;
}

declare global {
  interface Window { releaseHeldIdleCallbacks?: () => void; addedSettingsShellCount?: number }
}

function holdIdleCallbacks(): void {
  const originalRequestIdleCallback = window.requestIdleCallback.bind(window);
  const heldIdleCallbacks: IdleRequestCallback[] = [];
  window.requestIdleCallback = (callback: IdleRequestCallback) => heldIdleCallbacks.push(callback);
  window.releaseHeldIdleCallbacks = () => {
    window.requestIdleCallback = originalRequestIdleCallback;
    for (const callback of heldIdleCallbacks.splice(0)) callback({ didTimeout: false, timeRemaining: () => 50 });
  };
}

function countSettingsShellAdditions(): void {
  let addedSettingsShellCount = 0;
  window.addedSettingsShellCount = addedSettingsShellCount;
  const settingsPanel = document.getElementById('view-settings');
  if (!settingsPanel) throw new Error('the dashboard has no #view-settings panel');
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const addedNode of mutation.addedNodes) {
        if (!(addedNode instanceof Element)) continue;
        if (addedNode.matches('.settings-view-shell')) addedSettingsShellCount += 1;
        addedSettingsShellCount += addedNode.querySelectorAll('.settings-view-shell').length;
        window.addedSettingsShellCount = addedSettingsShellCount;
      }
    }
  }).observe(settingsPanel, { childList: true, subtree: true });
}

function countRailStatusKeys(page: Page): Promise<number> {
  return page.locator(RAIL_STATUS_KEY_SELECTOR).count();
}

async function waitForRequestedPath(requestedUrls: readonly string[], modulePath: string): Promise<string> {
  const deadline = Date.now() + MOUNT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const requestedUrl = requestedUrls.find((url) => new URL(url).pathname === modulePath);
    if (requestedUrl) return requestedUrl;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${modulePath} was never requested`);
}

async function openDashboardAtSettings(page: Page): Promise<void> {
  const dashboardUrl = new URL(page.url());
  dashboardUrl.hash = 'settings';
  await page.goto('about:blank');
  await page.goto(dashboardUrl.href, { waitUntil: 'domcontentloaded' });
  await page.locator('body.app-revealed').waitFor({ state: 'attached', timeout: BOOT_TIMEOUT_MS });
}

export async function verifyLazyViews(page: Page): Promise<LazyViewsCheckResult> {
  const requestedLazyModuleUrls: string[] = [];
  const recordLazyModuleRequest = (request: Request) => {
    if (LAZY_VIEW_MODULE_PATHS.has(new URL(request.url()).pathname)) requestedLazyModuleUrls.push(request.url());
  };
  let releaseSettingsModule: () => void = () => {};
  const settingsModuleReleased = new Promise<void>((resolve) => { releaseSettingsModule = resolve; });
  const settingsModuleRouteHandlings: Promise<void>[] = [];
  const holdSettingsModule = (route: Route) => {
    const handling = settingsModuleReleased.then(() => route.continue());
    settingsModuleRouteHandlings.push(handling);
    return handling;
  };
  const settingsModuleRoute = `**${SETTINGS_MODULE_PATH}*`;
  page.on('request', recordLazyModuleRequest);
  await page.addInitScript(holdIdleCallbacks);
  await page.route(settingsModuleRoute, holdSettingsModule);
  try {
    await openDashboardAtSettings(page);
    assert.equal(await countRailStatusKeys(page), 1, 'the eager Focus view is mounted at boot although Settings opened first: one Focus rail status key');
    const requestedPathsBeforePrefetch = requestedLazyModuleUrls.map((url) => new URL(url).pathname);
    assert.deepEqual(requestedPathsBeforePrefetch, [SETTINGS_MODULE_PATH], 'before the idle prefetch, the only lazy view module requested is the shown Settings view');

    await page.evaluate(() => window.releaseHeldIdleCallbacks?.());
    const packsModuleUrl = await waitForRequestedPath(requestedLazyModuleUrls, PACKS_MODULE_PATH);
    await page.evaluate(async (moduleUrl) => {
      await import(moduleUrl);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }, packsModuleUrl);
    assert.equal(await page.locator('#view-packs > *').count(), 0, 'the idle prefetch loads the Packs view without mounting it: #view-packs stays empty');

    await page.evaluate(countSettingsShellAdditions);
    await page.locator('#tab-settings').click();
    await page.locator('#tab-focus').click();
    await page.locator('#tab-settings').click();
    releaseSettingsModule();
    await page.locator('#view-settings .settings-view-shell').first().waitFor({ state: 'attached', timeout: MOUNT_TIMEOUT_MS });
    await new Promise((resolve) => setTimeout(resolve, MOUNT_SETTLE_MS));
    const addedSettingsShellCount = await page.evaluate(() => window.addedSettingsShellCount);
    assert.equal(addedSettingsShellCount, 1, 'Settings shown three times while its module loads mounts once: one .settings-view-shell added');
    assert.equal(await countRailStatusKeys(page), 1, 'showing Focus again mounts nothing more: still one Focus rail status key');
    return { ok: true, detail: 'Focus mounted at boot under #settings, no lazy module but Settings before the idle prefetch, Packs prefetched unmounted, Settings mounted once across three shows of a held load' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    releaseSettingsModule();
    await Promise.all(settingsModuleRouteHandlings);
    page.off('request', recordLazyModuleRequest);
    await page.unroute(settingsModuleRoute, holdSettingsModule);
  }
}
