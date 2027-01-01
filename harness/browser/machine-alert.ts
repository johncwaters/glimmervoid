import assert from 'node:assert/strict';
import path from 'node:path';
import type { Page, WebSocket } from 'playwright-core';

import { sessionHash } from '../../shared/session-link.ts';
import { ACT_TIMEOUT_MS, cardOf, openHomeSession, openMachineSession, showList, typeCommand, VIEW_TIMEOUT_MS } from './machine-session.ts';
import type { MachineSessionOptions, Scene } from './machine-session.ts';
import { pollFor } from './review-changes.ts';
import { linkMachine, MACHINE_NAME, startMachine, stopServer, unlinkMachine } from './second-machine.ts';

const RELAY_SETTLE_MS = 2_500;

interface RecordedBanner {
  title: string;
  body: string;
}

async function recordBanners(page: Page): Promise<void> {
  await page.evaluate(() => {
    const banners: EventTarget[] = [];
    class RecordingNotification extends EventTarget {
      static permission: NotificationPermission = 'default';
      static requestPermission = async () => RecordingNotification.permission;
      onclick: (() => void) | null = null;
      title: string;
      body: string;
      constructor(title: string, options: NotificationOptions = {}) {
        super();
        this.title = title;
        this.body = options.body ?? '';
        banners.push(this);
      }
      close(): void { this.dispatchEvent(new Event('close')); }
    }
    Reflect.set(window, 'harnessBanners', banners);
    Reflect.set(window, 'Notification', RecordingNotification);
  });
}

async function setPageFocus(page: Page, isFocused: boolean): Promise<void> {
  await page.evaluate((hasFocus) => { document.hasFocus = () => hasFocus; }, isFocused);
}

function bannersOf(page: Page): Promise<RecordedBanner[]> {
  return page.evaluate(() => (Reflect.get(window, 'harnessBanners') as RecordedBanner[]).map(({ title, body }) => ({ title, body })));
}

function seenRowIds(sentFrames: readonly string[]): string[] {
  return sentFrames.flatMap((frame) => {
    if (!frame.includes('"alert-seen"')) return [];
    const { id } = JSON.parse(frame) as { id: string };
    return [id];
  });
}

async function runAwayFromSession(scene: Scene, command: string, expectedState: string): Promise<void> {
  const { page, isPhone, machine } = scene;
  await setPageFocus(page, true);
  const card = await openMachineSession(scene);
  await card.and(page.locator('[data-state="IDLE"], [data-state="WAITING"]')).waitFor({ timeout: VIEW_TIMEOUT_MS });
  if (isPhone) await card.locator('.xterm-screen').click();
  await typeCommand(scene, card, `later ${command}`);
  await openHomeSession(scene);
  if (isPhone) await showList(scene);
  await setPageFocus(page, false);
  await page.locator(`.remote-session [data-id="remote:${MACHINE_NAME}:${machine.sessionId}"][data-state="${expectedState}"]:visible`).waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.waitForTimeout(RELAY_SETTLE_MS);
}

async function driveAlerts(scene: Scene, sentFrames: readonly string[]): Promise<void> {
  const { page, isPhone, machine, shotPrefix } = scene;
  const rowId = `remote:${MACHINE_NAME}:${machine.sessionId}`;
  await linkMachine(machine);
  await recordBanners(page);
  await runAwayFromSession(scene, 'ask', 'WAITING');
  await page.screenshot({ path: `${shotPrefix}--machine-notify.png` });
  if (!isPhone) await page.locator('#notify-permission-notice').waitFor({ timeout: ACT_TIMEOUT_MS });
  assert.deepEqual(await bannersOf(page), [], 'no banner before the browser allows notifications');

  await page.evaluate(() => { Reflect.set(Notification, 'permission', 'granted'); });
  await runAwayFromSession(scene, 'edit-shop', 'COMPLETE');
  const sessionName = await page.locator(`.remote-session [data-id="${rowId}"]:visible .session-row-name`).innerText();
  assert.notEqual(sessionName, '', 'the machine session has a name on its row');
  const alertedName = `${MACHINE_NAME}: ${sessionName}`;
  const banners = await bannersOf(page);
  assert.deepEqual(banners.map(({ title }) => title), [alertedName], 'the finished turn raises one banner');
  assert.ok(banners[0].body.includes(`${alertedName} finished working`), banners[0].body);

  await setPageFocus(page, true);
  const seenBeforePress = seenRowIds(sentFrames).length;
  await page.evaluate(() => { (Reflect.get(window, 'harnessBanners') as Notification[])[0].onclick?.(new Event('click')); });
  await page.waitForTimeout(RELAY_SETTLE_MS);
  assert.equal(await cardOf(scene, machine.sessionId).isVisible(), false, 'pressing a banner only brings the window forward, as for a home session');
  const card = await openMachineSession(scene);
  await pollFor('opening the session tells the home server the alert was seen', ACT_TIMEOUT_MS, async () => (seenRowIds(sentFrames).slice(seenBeforePress).includes(rowId) ? true : null));
  await card.and(page.locator('[data-state="IDLE"]')).waitFor({ timeout: ACT_TIMEOUT_MS });
  await page.waitForTimeout(RELAY_SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--machine-notify-opened.png` });

  const seenBeforeWatching = seenRowIds(sentFrames).length;
  await typeCommand(scene, card, 'edit-shop');
  await pollFor('a session on screen answers its own alert as seen', ACT_TIMEOUT_MS, async () => (seenRowIds(sentFrames).length > seenBeforeWatching ? true : null));
  assert.equal((await bannersOf(page)).length, 1, 'a session on screen raises no banner');

  await openHomeSession(scene);
  await page.evaluate((hash) => { history.replaceState(null, '', hash); }, sessionHash(rowId));
  await page.reload();
  await card.waitFor({ timeout: VIEW_TIMEOUT_MS });
}

async function followSessionLinkWhileAway(scene: Scene): Promise<void> {
  const { page, isPhone, machine, shotPrefix } = scene;
  const linkHash = sessionHash(`remote:${MACHINE_NAME}:${machine.sessionId}`);
  const refusal = page.locator('#header-error-notice', { hasText: `${MACHINE_NAME} is not connected or no longer has that session, so it could not be opened.` });
  const awayLine = page.locator('.machine-line:visible', { hasText: /reconnecting|unreachable/i });
  await openHomeSession(scene);
  await stopServer(machine.server);
  if (isPhone) await showList(scene);
  await awayLine.waitFor({ timeout: VIEW_TIMEOUT_MS });
  await page.evaluate((hash) => { location.hash = hash; }, linkHash);
  await refusal.waitFor({ timeout: ACT_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}--machine-notify-away.png` });
  await page.evaluate((hash) => { history.replaceState(null, '', hash); }, linkHash);
  await page.reload();
  await refusal.waitFor({ timeout: VIEW_TIMEOUT_MS });
  if (isPhone) await showList(scene);
  await awayLine.waitFor({ timeout: VIEW_TIMEOUT_MS });
  machine.server = await machine.start();
  await awayLine.waitFor({ state: 'hidden', timeout: VIEW_TIMEOUT_MS });
  await page.waitForTimeout(RELAY_SETTLE_MS);
  assert.equal(await cardOf(scene, machine.sessionId).isVisible(), false, 'a link followed while the machine was away opens nothing once it is back');
}

export async function verifyMachineAlert(options: MachineSessionOptions): Promise<string> {
  const { page, isPhone, projectDirectory } = options;
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  const sentFrames: string[] = [];
  page.setDefaultTimeout(ACT_TIMEOUT_MS);
  page.on('websocket', (socket: WebSocket) => { socket.on('framesent', ({ payload }) => { if (!socket.url().includes('/frames/')) sentFrames.push(String(payload)); }); });
  await page.reload();
  await cardOf(options, options.sessionId).or(page.locator('.phone-board-list:visible')).first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  const machine = await startMachine(tempDirectory, path.join(tempDirectory, `alert-machine-${isPhone ? 'phone' : 'desktop'}`));
  try {
    const scene: Scene = { ...options, machine, machineSockets: [] };
    await driveAlerts(scene, sentFrames);
    await followSessionLinkWhileAway(scene);
  } finally {
    await unlinkMachine(machine);
    await stopServer(machine.server);
  }
  return 'a session of a second backend raised one banner under the name of its machine, opened from a phone alert link, told the home server its alerts were seen once it was on screen, and answered a link at once while its machine was away without opening later';
}
