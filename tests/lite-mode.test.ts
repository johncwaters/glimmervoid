import './helpers/isolate-home.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { syncLiteModeFromStorage } from '../public/ui/store-signal.ts';
import { saveMotionToggle } from '../public/settings/save-motion-toggle.ts';
import { localStorageBackend } from '../public/local-store.ts';
import { isNoxEligible } from '../public/nox/nox-brain-core.ts';
import { UI_PREFS_STORAGE_KEY as key, getFlyingAnimalsPreference, isFlyingAnimalsEnabled, isLiteModeEnabled, isNoxCompanionEnabled, onLiteModeChange, setFlyingAnimalsEnabled, setLiteModeEnabled, setNoxCompanionEnabled } from '../public/ui-prefs.ts';
import { BROWSER_APPEARANCE } from '../shared/settings/browser-sections.ts';

test('Appearance defaults to normal mode for old and malformed preferences', () => {
  const setting = BROWSER_APPEARANCE.settings.find(({ path }) => path === 'pref:liteModeEnabled');
  assert.equal(setting?.control, 'toggle');
  assert.equal(setting.defaultValue, false);
  for (const stored of ['{}', '{"liteModeEnabled":"true"}', 'invalid']) {
    localStorageBackend.setItem(key, stored);
    assert.equal(isLiteModeEnabled(), false);
  }
});

test('Lite survives a fresh process with the same browser storage', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lite-prefs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (action: string) => execFileSync(process.execPath, [
    '--experimental-webstorage', '--localstorage-file', join(dir, 'prefs.db'), '--input-type=module', '--eval',
    `import * as prefs from './public/ui-prefs.ts'; ${action}`,
  ], { encoding: 'utf8' });
  run('prefs.setLiteModeEnabled(true)');
  assert.equal(run('console.log(prefs.isLiteModeEnabled())').trim(), 'true');
});

test('Lite persists before notification and suppresses flights without losing changes made while paused', () => {
  const changes: boolean[] = [];
  const stop = onLiteModeChange(() => changes.push(isLiteModeEnabled()));
  setFlyingAnimalsEnabled(true);
  setLiteModeEnabled(true);
  const persisted: unknown = JSON.parse(localStorageBackend.getItem(key) ?? '{}');
  assert.equal(typeof persisted === 'object' && persisted !== null && 'liteModeEnabled' in persisted && persisted.liteModeEnabled === true, true);
  assert.equal(getFlyingAnimalsPreference(), true);
  assert.equal(isFlyingAnimalsEnabled(), false);
  setLiteModeEnabled(false);
  assert.equal(isFlyingAnimalsEnabled(), true);
  setLiteModeEnabled(true);
  setFlyingAnimalsEnabled(false);
  setLiteModeEnabled(false);
  assert.equal(isFlyingAnimalsEnabled(), false);
  stop();
  assert.deepEqual(changes, [true, false, true, false]);
});

test('Lite and system motion preferences independently suppress Nox', async () => {
  const query = { matches: false };
  let isLite = false;
  Object.assign(globalThis, {
    window: { matchMedia: () => query },
    document: { documentElement: { hasAttribute: (name: string) => name === 'data-lite-mode' && isLite } },
  });
  const { prefersReducedMotion } = await import('../public/attention-banner.ts');
  setNoxCompanionEnabled(true);
  for (isLite of [true, false]) {
    for (query.matches of [true, false]) {
      const isAllowed = !isLite && !query.matches;
      assert.equal(isNoxEligible({ isEnabled: isNoxCompanionEnabled(), isPhone: false, hasReducedMotion: prefersReducedMotion() }), isAllowed);
    }
  }
});

test('cross-tab Lite changes share the storage event and handle clear, unrelated keys and disposal', () => {
  const target = new EventTarget();
  Object.assign(globalThis, { window: target });
  const changes: boolean[] = [];
  const other: (string | null)[] = [];
  target.addEventListener('storage', (event) => {
    const storageKey: unknown = Reflect.get(event, 'key');
    other.push(typeof storageKey === 'string' ? storageKey : null);
  });
  const fire = (name: string | null) => target.dispatchEvent(Object.assign(new Event('storage'), { key: name }));
  localStorageBackend.setItem(key, '{}');
  const stop = onLiteModeChange(() => changes.push(isLiteModeEnabled()));
  const disconnect = syncLiteModeFromStorage();
  localStorageBackend.setItem(key, '{"liteModeEnabled":true}');
  fire('other');
  assert.deepEqual(changes, []);
  fire(key);
  fire(key);
  localStorageBackend.setItem(key, '{}');
  fire(null);
  disconnect();
  localStorageBackend.setItem(key, '{"liteModeEnabled":true}');
  fire(key);
  stop();
  assert.deepEqual(changes, [true, false]);
  assert.deepEqual(other, ['other', key, key, null, key]);
});

test('Appearance rolls back the switch when browser storage rejects a write', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (previous) { Object.defineProperty(globalThis, 'localStorage', previous); return; }
    Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const storage = {
    getItem: () => '{"liteModeEnabled":true,"flyingAnimalsEnabled":true}',
    setItem: () => { throw new Error('Storage full'); },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  for (const path of ['pref:liteModeEnabled', 'pref:flyingAnimalsEnabled'] as const) {
    const stored = { [path]: false };
    assert.equal(saveMotionToggle(stored, path, false), false);
    assert.equal(stored[path], true);
  }
});

test('gallery and forced flight launches respect Lite even with flying animals enabled', async () => {
  Object.assign(globalThis, { window: { matchMedia: () => ({ matches: false }) } });
  const { currentFlightBlockReason, flyAnimalNow } = await import('../public/nyan-cat.ts');
  setFlyingAnimalsEnabled(true);
  setLiteModeEnabled(true);
  assert.match(currentFlightBlockReason() ?? '', /Lite performance mode/);
  assert.match(currentFlightBlockReason(true) ?? '', /Lite performance mode/);
  flyAnimalNow('cat');
  setLiteModeEnabled(false);
  assert.equal(currentFlightBlockReason(), null);
});
