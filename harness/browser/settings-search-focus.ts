import assert from 'node:assert/strict';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { ingest } from './attention.ts';

const SEARCH_BOX = '.settings-view-search';
const RESULT_LIST = '.settings-view-search-results';
const OPEN_BUTTON = `${RESULT_LIST} .settings-view-search-open`;
const QUERY = 'session';
const FILE_ONLY_SETTING_ID = 'spawned-sessions-max';
const FILE_ONLY_CURRENT = `${RESULT_LIST} li[data-setting-id="${FILE_ONLY_SETTING_ID}"] .settings-view-search-current`;
const SETTINGS_COLLECTION_URL = '/state/collections/settings.ts';
const STEP_TIMEOUT_MS = 10_000;
const SETTLE_MS = 300;
const LIST_MARK = 'harnessListMark';
const SETTINGS_VIEW_SHELL = '.settings-view-shell';

interface FocusReading {
  focusedSettingId: string | null;
  isFocusOnOpenButton: boolean;
  isSameList: boolean;
}

function readFocus(page: Page): Promise<FocusReading> {
  return page.evaluate(({ listSelector, listMark }) => {
    const active = document.activeElement;
    const list = document.querySelector<HTMLElement>(listSelector);
    return {
      focusedSettingId: active?.closest<HTMLElement>('[data-setting-id]')?.dataset.settingId ?? null,
      isFocusOnOpenButton: active?.classList.contains('settings-view-search-open') ?? false,
      isSameList: list?.dataset[listMark] === 'marked',
    };
  }, { listSelector: RESULT_LIST, listMark: LIST_MARK });
}

async function broadcastSettings(page: Page, patch: Record<string, unknown>): Promise<void> {
  const payload = await page.evaluate(async (collectionUrl) => {
    const { settingsPayloadSnapshot } = await import(collectionUrl) as { settingsPayloadSnapshot: () => Record<string, unknown> };
    return settingsPayloadSnapshot();
  }, SETTINGS_COLLECTION_URL);
  await ingest(page, [{ type: 'settings-updated', settings: { ...payload, ...patch } }]);
  await page.waitForTimeout(SETTLE_MS);
}

interface ObservedTarget {
  target: Element;
  callback: IntersectionObserverCallback;
  observer: IntersectionObserver;
}

type HarnessWindow = Window & { harnessVisibilityObservers?: ObservedTarget[] };

function recordVisibilityObservers(): void {
  const observedTargets: ObservedTarget[] = [];
  (window as HarnessWindow).harnessVisibilityObservers = observedTargets;
  const NativeObserver = window.IntersectionObserver;
  window.IntersectionObserver = class extends NativeObserver {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super(callback, options);
      const observer = this;
      const nativeObserve = this.observe.bind(this);
      this.observe = (target: Element) => {
        observedTargets.push({ target, callback, observer });
        nativeObserve(target);
      };
    }
  };
}

async function showSettingsAgain(page: Page): Promise<void> {
  const calledCount = await page.evaluate((shellSelector) => {
    const observedTargets = (window as HarnessWindow).harnessVisibilityObservers ?? [];
    const settingsObservers = observedTargets.filter(({ target }) => target.querySelector(shellSelector) !== null);
    for (const { target, callback, observer } of settingsObservers) {
      const bounds = target.getBoundingClientRect();
      const entry: IntersectionObserverEntry = { target, isIntersecting: true, intersectionRatio: 1, boundingClientRect: bounds, intersectionRect: bounds, rootBounds: null, time: performance.now() };
      callback([entry], observer);
    }
    return settingsObservers.length;
  }, SETTINGS_VIEW_SHELL);
  assert.ok(calledCount > 0, 'the settings view registered its visibility observer');
  await page.waitForTimeout(SETTLE_MS);
}

export async function verifySettingsSearchFocus(page: Page, captureDirectory: string, capturePrefix: string): Promise<string> {
  await page.addInitScript(recordVisibilityObservers);
  await page.reload();
  await page.locator('#header-tabs button', { hasText: /^Settings$/ }).first().click();
  await page.locator(SEARCH_BOX).fill(QUERY);
  await page.locator(OPEN_BUTTON).first().waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.locator(RESULT_LIST).evaluate((list, listMark) => { list.dataset[listMark] = 'marked'; }, LIST_MARK);
  await page.locator(OPEN_BUTTON).first().focus();
  const beforeBroadcast = await readFocus(page);
  assert.ok(beforeBroadcast.isFocusOnOpenButton, 'the first search result open button has focus');
  assert.ok(beforeBroadcast.focusedSettingId, 'the focused result names its setting');

  await broadcastSettings(page, { harnessUnshownSetting: Date.now() });
  const afterEqualBroadcast = await readFocus(page);
  assert.ok(afterEqualBroadcast.isSameList, 'a broadcast that leaves the results equal keeps the result list mounted');
  assert.ok(afterEqualBroadcast.isFocusOnOpenButton, 'a broadcast that leaves the results equal keeps the open button focused');
  assert.equal(afterEqualBroadcast.focusedSettingId, beforeBroadcast.focusedSettingId, 'focus stays on the same result');

  await showSettingsAgain(page);
  const afterSoundReload = await readFocus(page);
  assert.ok(afterSoundReload.isSameList, 'reloading the alert sounds with equal results keeps the result list mounted');
  assert.equal(afterSoundReload.focusedSettingId, beforeBroadcast.focusedSettingId, 'reloading the alert sounds keeps focus on the same result');

  const currentBefore = await page.locator(FILE_ONLY_CURRENT).textContent().catch(() => null);
  await broadcastSettings(page, { spawnedSessionsMax: 7 });
  await page.screenshot({ path: path.join(captureDirectory, `${capturePrefix}--search-focus.png`) });
  const currentAfter = await page.locator(FILE_ONLY_CURRENT).textContent();
  assert.notEqual(currentAfter, currentBefore, 'the file-only result shows the broadcast value');
  const afterChangedBroadcast = await readFocus(page);
  assert.ok(afterChangedBroadcast.isFocusOnOpenButton, 'a broadcast that changes the results keeps an open button focused');
  assert.equal(afterChangedBroadcast.focusedSettingId, beforeBroadcast.focusedSettingId, 'focus stays on the same setting after the results change');
  return `focus held on ${beforeBroadcast.focusedSettingId} through an equal broadcast, a sound reload and a changed broadcast`;
}
