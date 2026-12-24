import assert from 'node:assert/strict';
import path from 'node:path';
import type { Page, WebSocket } from 'playwright-core';

import { sessionHash } from '../../shared/session-link.ts';
import { ACT_TIMEOUT_MS, cardOf, openHomeSession, openNodeSession, showList, typeCommand, VIEW_TIMEOUT_MS } from './machine-session.ts';
import type { MachineSessionOptions, Scene } from './machine-session.ts';
import { pollFor } from './review-changes.ts';
import { linkMachine, MACHINE_NAME, SESSION_NAME, startMachine, stopServer, unlinkMachine } from './second-machine.ts';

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
  const card = await openNodeSession(scene);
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
  await page.screenshot({ path: `${shotPrefix}--node-notify.png` });
  if (!isPhone) await page.locator('#notify-permission-notice').waitFor({ timeout: ACT_TIMEOUT_MS });
  assert.deepEqual(await bannersOf(page), [], 'no banner before the browser allows notifications');

  await page.evaluate(() => { Reflect.set(Notification, 'permission', 'granted'); });
  await runAwayFromSession(scene, 'edit-shop', 'COMPLETE');
  const alertedName = `${MACHINE_NAME}: ${SESSION_NAME}`;
  const banners = await bannersOf(page);
  assert.deepEqual(banners.map(({ title }) => title), [alertedName], 'the finished turn raises one banner');
  assert.ok(banners[0].body.includes(`${alertedName} finished working`), banners[0].body);

  await setPageFocus(page, true);
  const seenBeforePress = seenRowIds(sentFrames).length;
  await page.evaluate(() => { (Reflect.get(window, 'harnessBanners') as Notification[])[0].onclick?.(new Event('click')); });
  const card = cardOf(scene, machine.sessionId);
  await card.waitFor({ timeout: VIEW_TIMEOUT_MS });
  await pollFor('opening the session tells the home server the alert was seen', ACT_TIMEOUT_MS, async () => (seenRowIds(sentFrames).slice(seenBeforePress).includes(rowId) ? true : null));
  await card.and(page.locator('[data-state="IDLE"]')).waitFor({ timeout: ACT_TIMEOUT_MS });
  await page.waitForTimeout(RELAY_SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--node-notify-opened.png` });

  const seenBeforeWatching = seenRowIds(sentFrames).length;
  await typeCommand(scene, card, 'edit-shop');
  await pollFor('a session on screen answers its own alert as seen', ACT_TIMEOUT_MS, async () => (seenRowIds(sentFrames).length > seenBeforeWatching ? true : null));
  assert.equal((await bannersOf(page)).length, 1, 'a session on screen raises no banner');

  await openHomeSession(scene);
  await page.evaluate((hash) => { history.replaceState(null, '', hash); }, sessionHash(rowId));
  await page.reload();
  await card.waitFor({ timeout: VIEW_TIMEOUT_MS });
}

export async function verifyMachineAlert(options: MachineSessionOptions): Promise<string> {
  const { page, isPhone, projectDirectory } = options;
  const tempDirectory = path.resolve(projectDirectory, '..', '..');
  const sentFrames: string[] = [];
  page.setDefaultTimeout(ACT_TIMEOUT_MS);
  page.on('websocket', (socket: WebSocket) => { socket.on('framesent', ({ payload }) => { if (!socket.url().includes('/frames/')) sentFrames.push(String(payload)); }); });
  await page.reload();
  await cardOf(options, options.sessionId).or(page.locator('.phone-board-list:visible')).first().waitFor({ timeout: VIEW_TIMEOUT_MS });
  const machine = await startMachine(tempDirectory, path.join(tempDirectory, `alert-node-${isPhone ? 'phone' : 'desktop'}`));
  try {
    await driveAlerts({ ...options, machine, nodeSockets: [] }, sentFrames);
  } finally {
    await unlinkMachine(machine);
    await stopServer(machine.server);
  }
  return 'a session of a second backend raised one banner under the name of its machine, opened from it and from a phone alert link, and told the home server its alerts were seen once it was on screen';
}
