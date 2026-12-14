import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page, Request } from 'playwright-core';
import { CARD_REGISTRY_URL } from './probe.ts';
import { seedSessions } from './rail-minimize.ts';
import { showView, viewKey } from './show-view.ts';

interface CameraGesturesOptions {
  page: Page;
  shotPrefix: string;
}

type GesturePhoto = 'palm' | 'pointing_up' | 'thumb_up' | 'victory' | 'fist';

interface HarnessCamera {
  shownPhoto: GesturePhoto | null;
  tracks: MediaStreamTrack[];
}

interface HarnessSpeech {
  runs: { isOnDevice: boolean; say: (transcript: string) => void }[];
  wasPackAskedForInClick: boolean;
}

declare global {
  interface Window { harnessCamera?: HarnessCamera; harnessSpeech?: HarnessSpeech; harnessPastes?: string[] }
}

const PHOTO_DIRECTORY = path.join(import.meta.dirname, 'fixtures', 'gestures');
const PHOTOS: readonly GesturePhoto[] = ['palm', 'pointing_up', 'thumb_up', 'victory', 'fist'];
const STEP_TIMEOUT_MS = 20_000;
const MODEL_TIMEOUT_MS = 60_000;
const LONG_HOLD_MS = 2500;
const RELEASE_MS = 600;
const GESTURE_CODE = /\.wasm(?:\?|$)|\.task(?:\?|$)|gesture-worker|gesture-control|hand-camera|tasks-vision/;
const JUMP_KEY = process.platform === 'darwin' ? 'Meta+KeyJ' : 'Alt+KeyJ';
const SETTING = '[data-setting-id="camera-gestures"]';
const BAR = '.gesture-bar';
const START_SESSION_ID = 'mock-gv-3';
const CONFIRM_TITLE = 'Harness dialog over gestures';

async function replaceCamera(page: Page): Promise<void> {
  const photoUrls = await Promise.all(PHOTOS.map(async (photo): Promise<[GesturePhoto, string]> => {
    const bytes = await fs.readFile(path.join(PHOTO_DIRECTORY, `${photo}.jpg`));
    return [photo, `data:image/jpeg;base64,${bytes.toString('base64')}`];
  }));
  await page.evaluate(async (urls) => {
    const images = new Map(await Promise.all(urls.map(async ([photo, url]): Promise<[GesturePhoto, HTMLImageElement]> => {
      const image = new Image();
      image.src = url;
      await image.decode();
      return [photo, image];
    })));
    const camera: HarnessCamera = { shownPhoto: null, tracks: [] };
    window.harnessCamera = camera;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const pen = canvas.getContext('2d');
    if (!pen) throw new Error('the harness camera has no 2d canvas');
    window.setInterval(() => {
      pen.fillStyle = '#777';
      pen.fillRect(0, 0, canvas.width, canvas.height);
      const image = camera.shownPhoto === null ? undefined : images.get(camera.shownPhoto);
      if (!image) return;
      const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
      pen.drawImage(image, (canvas.width - image.width * scale) / 2, (canvas.height - image.height * scale) / 2, image.width * scale, image.height * scale);
    }, 50);
    navigator.mediaDevices.getUserMedia = async () => {
      const stream = canvas.captureStream(20);
      camera.tracks.push(...stream.getTracks());
      return stream;
    };
  }, photoUrls);
}

async function replaceSpeechRecognition(page: Page): Promise<void> {
  await page.evaluate(() => {
    const speech: HarnessSpeech = { runs: [], wasPackAskedForInClick: false };
    window.harnessSpeech = speech;
    class HarnessRecognition {
      static async install() {
        speech.wasPackAskedForInClick ||= navigator.userActivation.isActive;
        return true;
      }
      processLocally = false;
      onresult: ((event: { results: { transcript: string }[][] }) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        speech.runs.push({ isOnDevice: this.processLocally, say: (transcript) => this.onresult?.({ results: [[{ transcript }]] }) });
      }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    Reflect.set(window, 'SpeechRecognition', HarnessRecognition);
  });
}

async function showHand(page: Page, photo: GesturePhoto | null): Promise<void> {
  await page.evaluate((nextPhoto) => {
    if (!window.harnessCamera) throw new Error('the harness camera is not installed');
    window.harnessCamera.shownPhoto = nextPhoto;
  }, photo);
}

async function trackStates(page: Page): Promise<string[]> {
  return page.evaluate(() => (window.harnessCamera?.tracks ?? []).map((track) => track.readyState));
}

async function selectedSession(page: Page): Promise<string | null> {
  return page.locator('#focus-rail .session-row[aria-selected="true"]').first().getAttribute('data-id');
}

async function selectionsDuring(page: Page, durationMs: number): Promise<(string | null)[]> {
  return page.evaluate(async (watchMs) => {
    const readSelected = () => document.querySelector('#focus-rail .session-row[aria-selected="true"]')?.getAttribute('data-id') ?? null;
    const selections = [readSelected()];
    const sampler = setInterval(() => {
      const selected = readSelected();
      if (selected !== selections.at(-1)) selections.push(selected);
    }, 16);
    await new Promise((resolve) => setTimeout(resolve, watchMs));
    clearInterval(sampler);
    return selections;
  }, durationMs);
}

async function waitForSelected(page: Page, sessionId: string, message: string): Promise<void> {
  try {
    await page.locator(`#focus-rail .session-row[data-id="${sessionId}"][aria-selected="true"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
  } catch {
    assert.equal(await selectedSession(page), sessionId, message);
  }
}

async function waitForHeld(page: Page, keycapText: string): Promise<void> {
  await page.locator(`${BAR} .ui-keycap[data-tone="accent"]`, { hasText: keycapText }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function selectStart(page: Page): Promise<void> {
  await page.locator(`#focus-rail .session-row[data-id="${START_SESSION_ID}"]`).click();
  await waitForSelected(page, START_SESSION_ID, 'a click selects the starting session');
}

async function raisePalm(page: Page, timeout = STEP_TIMEOUT_MS): Promise<void> {
  await showHand(page, 'palm');
  await page.locator(BAR, { hasText: 'Hand on' }).waitFor({ timeout });
}

async function openShortcutSettings(page: Page): Promise<void> {
  await showView(page, 'settings');
  await page.evaluate(() => { location.hash = '#settings/browser-shortcuts'; });
  await page.locator(SETTING).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function lowerHand(page: Page): Promise<void> {
  await showHand(page, null);
  await page.locator(BAR).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
}

async function flipSetting(page: Page): Promise<void> {
  await openShortcutSettings(page);
  await page.locator(`${SETTING} input[role="switch"]`).click();
}

async function sessionsTheKeyOpens(page: Page): Promise<[string, string]> {
  await selectStart(page);
  await page.keyboard.press(JUMP_KEY);
  await page.waitForTimeout(RELEASE_MS);
  const first = await selectedSession(page);
  await page.keyboard.press(JUMP_KEY);
  await page.waitForTimeout(RELEASE_MS);
  const second = await selectedSession(page);
  assert.ok(first && second && first !== START_SESSION_ID && second !== first, `the shortcut moves twice (${first}, ${second})`);
  return [first, second];
}

async function verifyOffByDefault(page: Page, requestUrls: readonly string[]): Promise<void> {
  await openShortcutSettings(page);
  const settingIds = await page.locator('[data-setting-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-setting-id')));
  assert.deepEqual(settingIds.slice(0, 2), ['next-attention-key', 'camera-gestures'], 'the setting is second on the Keyboard shortcuts page');
  assert.equal(await page.locator(`${SETTING} input[role="switch"]`).isChecked(), false, 'camera gestures start off');
  assert.deepEqual(requestUrls.filter((url) => GESTURE_CODE.test(url)), [], 'nothing of the hand model loads while the setting is off');
  assert.deepEqual(await trackStates(page), [], 'no camera opens while the setting is off');
}

async function verifyDialogBlocks(page: Page): Promise<void> {
  await selectStart(page);
  await raisePalm(page);
  await page.evaluate(async ({ modalUrl, title }) => {
    const modal = await import(modalUrl) as { openConfirmDialog: (options: { title: string; message: string }) => void };
    modal.openConfirmDialog({ title, message: 'Gestures wait behind this.' });
  }, { modalUrl: '/session-card/modal.ts', title: CONFIRM_TITLE });
  const dialog = page.getByRole('dialog').filter({ hasText: CONFIRM_TITLE });
  await dialog.waitFor();
  await showHand(page, 'thumb_up');
  assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [START_SESSION_ID], 'an open dialog blocks thumb up');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [START_SESSION_ID], 'a pose held while the dialog was open stays spent after it closes');
  await lowerHand(page);
}

async function recordPastesOfRealSession(page: Page): Promise<string> {
  return page.evaluate(async (registryUrl) => {
    const { sessionUIs } = await import(registryUrl) as typeof import('../../public/session-card/card-registry.ts');
    const realSession = [...sessionUIs].find(([, { term }]) => term);
    if (!realSession) throw new Error(`no session has a terminal (${[...sessionUIs.keys()].join(', ')})`);
    const [sessionId, { term }] = realSession;
    const pastes: string[] = [];
    window.harnessPastes = pastes;
    if (term) term.paste = (text) => { pastes.push(text); };
    return sessionId;
  }, CARD_REGISTRY_URL);
}

async function dictate(page: Page, transcript: string): Promise<void> {
  const earlierRuns = await page.evaluate(() => window.harnessSpeech?.runs.length ?? 0);
  await raisePalm(page);
  await showHand(page, 'victory');
  await page.waitForFunction((count) => (window.harnessSpeech?.runs.length ?? 0) > count, earlierRuns, { timeout: STEP_TIMEOUT_MS });
  assert.equal(await page.evaluate(() => window.harnessSpeech?.runs.at(-1)?.isOnDevice), true, 'speech is recognised on the device');
  await page.evaluate((spoken) => window.harnessSpeech?.runs.at(-1)?.say(spoken), transcript);
  await page.locator(BAR, { hasText: 'Listening for' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.locator('.gesture-bar-transcript').waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(RELEASE_MS * 2);
}

async function setSession(page: Page, sessionId: string, state: 'IDLE' | 'WAITING' | 'DONE', linkState: number = WebSocket.OPEN): Promise<void> {
  await page.evaluate(async (target) => {
    const { sessionUIs } = await import(target.registryUrl) as typeof import('../../public/session-card/card-registry.ts');
    const sessionUi = sessionUIs.get(target.sessionId);
    if (!sessionUi?.dataWs) throw new Error(`${target.sessionId} has no terminal link`);
    sessionUi.currentState = target.state;
    Object.defineProperty(sessionUi.dataWs, 'readyState', { configurable: true, value: target.linkState });
  }, { registryUrl: CARD_REGISTRY_URL, sessionId, state, linkState });
}

async function finishIntoTrouble(page: Page, troubleText: string): Promise<void> {
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);
  await showHand(page, 'victory');
  await page.locator(`${BAR}[data-trouble]`, { hasText: troubleText }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);
}

async function verifyDictation(page: Page, shotPrefix: string): Promise<void> {
  const readPastes = () => page.evaluate(() => window.harnessPastes);
  const sessionId = await recordPastesOfRealSession(page);
  await page.locator(`#focus-rail .session-row[data-id="${sessionId}"]`).click();
  await waitForSelected(page, sessionId, 'a click selects the session with a terminal');

  await dictate(page, 'run the\r\ntests');
  assert.deepEqual(await readPastes(), [], 'holding the first victory sign does not end the dictation');
  await page.screenshot({ path: `${shotPrefix}-3-dictating.png` });
  await showHand(page, null);
  await page.waitForTimeout(LONG_HOLD_MS);
  await page.locator(BAR, { hasText: 'Listening for' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'victory');
  await page.locator(BAR).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await readPastes(), ['run the tests'], 'a second victory sign puts one line in the prompt with no Enter');

  await showHand(page, null);
  await dictate(page, 'throw this away');
  await showHand(page, 'fist');
  await page.locator(BAR).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await readPastes(), ['run the tests'], 'a fist discards the words');

  await dictate(page, 'one');
  await setSession(page, sessionId, 'WAITING');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);
  await showHand(page, 'victory');
  await page.locator(`${BAR}[data-trouble]`, { hasText: 'is asking you something' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal((await page.locator('.gesture-bar-transcript').textContent())?.trim(), 'one', 'the refused words stay on the bar');
  assert.deepEqual(await readPastes(), ['run the tests'], 'nothing is typed into a session that is asking');
  await page.screenshot({ path: `${shotPrefix}-4-session-asking.png` });
  await lowerHand(page);

  await setSession(page, sessionId, 'IDLE');
  await dictate(page, 'two');
  await setSession(page, sessionId, 'DONE');
  await finishIntoTrouble(page, 'has ended');

  await setSession(page, sessionId, 'IDLE');
  await dictate(page, 'three');
  await setSession(page, sessionId, 'IDLE', WebSocket.CLOSED);
  await finishIntoTrouble(page, 'is reconnecting');
  assert.deepEqual(await readPastes(), ['run the tests'], 'nothing is typed into an ended session or held for a lost terminal link');
}

export async function verifyCameraGestures({ page, shotPrefix }: CameraGesturesOptions): Promise<{ ok: boolean; detail: string }> {
  const requestUrls: string[] = [];
  const recordRequest = (request: Request) => { requestUrls.push(request.url()); };
  page.context().on('request', recordRequest);
  try {
    await page.reload();
    await viewKey(page, 'focus').waitFor({ timeout: STEP_TIMEOUT_MS });
    await seedSessions(page);
    await replaceCamera(page);
    await replaceSpeechRecognition(page);
    await verifyOffByDefault(page, requestUrls);
    const [firstId, secondId] = await sessionsTheKeyOpens(page);

    await flipSetting(page);
    await page.waitForFunction(() => (window.harnessCamera?.tracks.length ?? 0) > 0, undefined, { timeout: STEP_TIMEOUT_MS });
    assert.equal(await page.evaluate(() => window.harnessSpeech?.wasPackAskedForInClick), true, 'the click that switches gestures on asks for the speech pack');
    await selectStart(page);
    await raisePalm(page, MODEL_TIMEOUT_MS);
    await page.screenshot({ path: `${shotPrefix}-1-hand-on.png` });
    await lowerHand(page);

    await showHand(page, 'pointing_up');
    assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [START_SESSION_ID], 'pointing up without the palm does nothing');
    assert.equal(await page.locator(BAR).count(), 0, 'pointing up without the palm shows no bar');

    await raisePalm(page);
    await showHand(page, 'pointing_up');
    await waitForHeld(page, 'Point up');
    await waitForSelected(page, firstId, 'palm then pointing up opens the session the shortcut opens');
    await page.screenshot({ path: `${shotPrefix}-2-point-up.png` });
    assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [firstId], 'one long hold fires once');
    await showHand(page, null);
    await page.waitForTimeout(RELEASE_MS);
    await showHand(page, 'pointing_up');
    await waitForSelected(page, secondId, 'lowering the finger and pointing again moves on');

    await verifyDialogBlocks(page);

    await raisePalm(page);
    const railIds = await page.locator('#focus-rail .session-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id')));
    const aboveId = railIds[railIds.indexOf(START_SESSION_ID) - 1];
    assert.ok(aboveId, `a session sits above ${START_SESSION_ID} (${railIds.join(', ')})`);
    await showHand(page, 'thumb_up');
    await waitForSelected(page, aboveId, 'thumb up opens the session above');

    await lowerHand(page);
    await verifyDictation(page, shotPrefix);

    assert.ok((await trackStates(page)).includes('live'), 'the camera is live while the setting is on');
    await flipSetting(page);
    await page.waitForFunction(() => window.harnessCamera?.tracks.every((track) => track.readyState === 'ended'), undefined, { timeout: STEP_TIMEOUT_MS });
    await page.locator(BAR).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
    const dashboardOrigin = new URL(page.url()).origin;
    const strayUrls = requestUrls.filter((url) => /^(?:https?|wss?):/.test(url) && new URL(url).host !== new URL(dashboardOrigin).host);
    assert.deepEqual(strayUrls, [], 'no request leaves the dashboard origin');
    return { ok: true, detail: 'off by default with no model loaded, palm arms, point up matches the shortcut and fires once per hold, dialog blocks, thumb up steps the rail, victory types one unsent line, fist discards, a session asking is never typed into, switching off ends every track, no request leaves the origin' };
  } catch (error) {
    await page.screenshot({ path: `${shotPrefix}-failed.png` });
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    page.context().off('request', recordRequest);
  }
}
