import { SPEECH_PHRASE_CAP_BYTES, SPEECH_SAMPLE_RATE_HZ, SPEECH_STATUS_ROUTE, SPEECH_TRANSCRIBE_ROUTE } from '../../shared/contracts/speech.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page, Request } from 'playwright-core';
import { advanceGesture, GESTURES_OFF, readingInUse } from '../../public/gestures/gesture-core.ts';
import type { GestureEffect, GestureState } from '../../public/gestures/gesture-core.ts';
import type { HandSighting, TerminalQuestion } from '../../public/gestures/gesture-types.ts';
import { readHandShape } from '../../public/gestures/hand-shape-core.ts';
import { CARD_REGISTRY_URL } from './probe.ts';
import { ingest } from './attention.ts';
import { seedLongProject, seedSessions } from './rail-minimize.ts';
import { showView, viewKey } from './show-view.ts';

interface CameraGesturesOptions {
  page: Page;
  shotPrefix: string;
}

type GesturePhoto = 'palm' | 'pointing_up' | 'pinch' | 'fist' | 'thumb_up';

interface RecordedHand {
  id?: string;
  pose: string;
  worldMillimetres: [number, number, number][];
  screenPixels: [number, number][];
}

interface HandPlace {
  x: number;
  y: number;
  tiltDegrees: number;
}

interface HarnessCamera {
  shownPhoto: GesturePhoto | null;
  place: HandPlace;
  otherHand: { photo: GesturePhoto; place: HandPlace } | null;
  tracks: MediaStreamTrack[];
  connectedIds: string[];
  openedIds: string[];
}

interface HarnessSpeech {
  runs: { isOnDevice: boolean; say: (transcript: string) => void; endByItself: () => void }[];
  wasPackAskedForInClick: boolean;
  hasPack: boolean;
  packDownloadMs: number;
}

declare global {
  interface Window { harnessVoice?: { speak(isSpeaking: boolean): void }; harnessCamera?: HarnessCamera; harnessSpeech?: HarnessSpeech; harnessPastes?: string[]; harnessSoundCount?: number; harnessAnswers?: unknown[]; harnessTakesAnswers?: boolean; harnessSentActions?: string[] }
}

const PHOTO_DIRECTORY = path.join(import.meta.dirname, 'fixtures', 'gestures');
const PHOTOS: readonly GesturePhoto[] = ['palm', 'pointing_up', 'pinch', 'fist', 'thumb_up'];
const CENTRED: HandPlace = { x: 0, y: 0, tiltDegrees: 0 };
const POINTING_RIGHT: HandPlace = { x: 0, y: 0, tiltDegrees: -90 };
const WAVE_TILT_DEGREES = 40;
const HAND_SCALE = 0.5;
const HANGING_LEFT: HandPlace = { x: -150, y: 0, tiltDegrees: 180 };
const RAISED_RIGHT: HandPlace = { x: 150, y: 0, tiltDegrees: 0 };
const RAISED_LEFT: HandPlace = { x: -150, y: 0, tiltDegrees: 0 };
const MOVE_STEP_PX = 4;
const STEP_TIMEOUT_MS = 20_000;
const MODEL_TIMEOUT_MS = 60_000;
const LONG_HOLD_MS = 2500;
const SPOKEN_PHRASE_MS = 1200;
const SYLLABLE_MS = 150;
const SETTINGS_COLLECTION_URL = '/state/collections/settings.ts';
const RELEASE_MS = 600;
const SHORT_DOWNLOAD_MS = 800;
const LONG_DOWNLOAD_MS = 7000;
const LONG_PROJECT_SESSIONS = 14;
const TRACKER_JUMP_PX = 190;
const GESTURE_CODE = /\.wasm(?:\?|$)|\.task(?:\?|$)|gesture-worker|gesture-control|hand-camera|tasks-vision/;
const JUMP_KEY = process.platform === 'darwin' ? 'Meta+KeyJ' : 'Alt+KeyJ';
const SETTING = '[data-setting-id="camera-gestures"]';
const CAMERA_SELECT = '[data-setting-id="camera"] select';
const BAR = '.gesture-bar';
const STATUS = `${BAR} .gesture-bar-status`;
const HELD_KEYCAP = `${BAR} .ui-keycap[data-tone="accent"]`;
const PREVIEW_BUTTON = `${BAR} [data-action="toggle-camera-preview"]`;
const WHEEL = '.answer-wheel';
const FLICK_EAST: HandPlace = { x: 95, y: 0, tiltDegrees: 0 };
const FLICK_WEST: HandPlace = { x: -95, y: 0, tiltDegrees: 0 };
const FLICK_LOW: HandPlace = { x: 0, y: 90, tiltDegrees: 0 };
const FLICK_HIGH: HandPlace = { x: 0, y: -90, tiltDegrees: 0 };
const FLICK_STILL_MS = 400;
const HAND_OUT_OF_VIEW_MS = 150;
const LEANING_RIGHT: HandPlace = { x: -65, y: -35, tiltDegrees: 0 };
const LEANING_DOWN: HandPlace = { x: 0, y: 70, tiltDegrees: 0 };
const LEANING_LEFT: HandPlace = { x: 65, y: -35, tiltDegrees: 0 };
const CAMERA_LIGHT = '#rail-tools [data-action="toggle-camera-gestures"]';
const CAMERA_VIEW_SWITCH = '[data-setting-id="camera-view"] input[role="switch"]';
const START_SESSION_ID = 'mock-gv-3';
const CONFIRM_TITLE = 'Harness dialog over gestures';

async function replaceCamera(page: Page): Promise<void> {
  const photoUrls = await Promise.all(PHOTOS.map(async (photo): Promise<[GesturePhoto, string]> => {
    const bytes = await fs.readFile(path.join(PHOTO_DIRECTORY, `${photo}.jpg`));
    return [photo, `data:image/jpeg;base64,${bytes.toString('base64')}`];
  }));
  await page.evaluate(async ({ urls, handScale }) => {
    const images = new Map(await Promise.all(urls.map(async ([photo, url]): Promise<[GesturePhoto, HTMLImageElement]> => {
      const image = new Image();
      image.src = url;
      await image.decode();
      return [photo, image];
    })));
    const camera: HarnessCamera = { shownPhoto: null, place: { x: 0, y: 0, tiltDegrees: 0 }, otherHand: null, tracks: [], connectedIds: ['desk', 'laptop'], openedIds: [] };
    window.harnessCamera = camera;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const pen = canvas.getContext('2d');
    if (!pen) throw new Error('the harness camera has no 2d canvas');
    window.setInterval(() => {
      pen.fillStyle = '#777';
      pen.fillRect(0, 0, canvas.width, canvas.height);
      const drawHand = (photo: GesturePhoto | null, place: HandPlace) => {
        const image = photo === null ? undefined : images.get(photo);
        if (!image) return;
        const scale = Math.min(canvas.width / image.width, canvas.height / image.height) * handScale;
        pen.save();
        pen.translate(canvas.width / 2 + place.x, canvas.height / 2 + place.y);
        pen.rotate(place.tiltDegrees * Math.PI / 180);
        if (photo === 'pinch' || photo === 'fist') pen.scale(-1, 1);
        pen.drawImage(image, -image.width * scale / 2, -image.height * scale / 2, image.width * scale, image.height * scale);
        pen.restore();
      };
      drawHand(camera.shownPhoto, camera.place);
      if (camera.otherHand) drawHand(camera.otherHand.photo, camera.otherHand.place);
    }, 33);
    navigator.mediaDevices.enumerateDevices = async () => camera.connectedIds.map((id) => {
      const isNamed = camera.openedIds.length > 0;
      const device = { deviceId: isNamed ? id : '', groupId: '', kind: 'videoinput' as const, label: isNamed ? `Harness ${id} camera` : '' };
      return { ...device, toJSON: () => device };
    });
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const video = typeof constraints?.video === 'object' ? constraints.video : {};
      const askedId = typeof video.deviceId === 'object' && 'exact' in video.deviceId ? String(video.deviceId.exact) : null;
      if (askedId !== null && !camera.connectedIds.includes(askedId)) throw new OverconstrainedError('deviceId');
      camera.openedIds.push(askedId ?? 'default');
      const stream = canvas.captureStream(30);
      camera.tracks.push(...stream.getTracks());
      return stream;
    };
  }, { urls: photoUrls, handScale: HAND_SCALE });
}

async function replaceSpeechRecognition(page: Page): Promise<void> {
  await page.evaluate(() => {
    const speech: HarnessSpeech = { runs: [], wasPackAskedForInClick: false, hasPack: true, packDownloadMs: 0 };
    window.harnessSpeech = speech;
    let hasFreshClick = false;
    document.addEventListener('click', () => { hasFreshClick = true; }, true);
    class HarnessRecognition {
      static async install() {
        if (!hasFreshClick) throw new DOMException('install() requires transient user activation', 'NotAllowedError');
        hasFreshClick = false;
        speech.wasPackAskedForInClick ||= navigator.userActivation.isActive;
        await new Promise((resolve) => setTimeout(resolve, speech.packDownloadMs));
        return speech.hasPack;
      }
      static async available() {
        return speech.hasPack ? 'available' : 'downloadable';
      }
      processLocally = false;
      onresult: ((event: { results: { transcript: string }[][] }) => void) | null = null;
      onend: (() => void) | null = null;
      start() {
        speech.runs.push({ isOnDevice: this.processLocally, say: (transcript) => this.onresult?.({ results: [[{ transcript }]] }), endByItself: () => this.onend?.() });
      }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    Reflect.set(window, 'SpeechRecognition', HarnessRecognition);
  });
}

async function showHand(page: Page, photo: GesturePhoto | null, place: HandPlace = CENTRED): Promise<void> {
  await page.evaluate((next) => {
    if (!window.harnessCamera) throw new Error('the harness camera is not installed');
    Object.assign(window.harnessCamera, next);
  }, { shownPhoto: photo, place });
}

async function showOtherHand(page: Page, otherHand: HarnessCamera['otherHand']): Promise<void> {
  await page.evaluate((next) => {
    if (!window.harnessCamera) throw new Error('the harness camera is not installed');
    window.harnessCamera.otherHand = next;
  }, otherHand);
}

async function highlightedSession(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector('#focus-rail[data-aiming] .session-row[aria-selected="true"], [data-aiming] .session-row[aria-selected="true"]')?.getAttribute('data-id') ?? null);
}

async function openSession(page: Page): Promise<string | null> {
  return page.locator('#focus-rail .session-row.focused').first().getAttribute('data-id');
}

async function moveHandTo(page: Page, photo: 'pinch', sessionId: string, direction: -1 | 1, startY = 0): Promise<number> {
  let handY = startY;
  for (; Math.abs(handY - startY) < 200; handY += direction * MOVE_STEP_PX) {
    await showHand(page, photo, { ...CENTRED, y: handY });
    await page.waitForTimeout(90);
    if (await highlightedSession(page) === sessionId) return handY;
  }
  throw new Error(`the ${photo} moved ${handY - startY}px and ${sessionId} was never highlighted (${await highlightedSession(page)})`);
}

async function railIdsOf(page: Page): Promise<(string | null)[]> {
  return page.locator('#focus-rail .session-row').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id')));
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
    await page.locator(`#focus-rail .session-row[data-id="${sessionId}"][aria-selected="true"].focused`).waitFor({ timeout: STEP_TIMEOUT_MS });
  } catch {
    assert.equal(await selectedSession(page), sessionId, message);
  }
}

async function waitForHeld(page: Page, keycapText: string): Promise<void> {
  await page.locator(HELD_KEYCAP, { hasText: keycapText }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function tiltPalm(page: Page, direction: 'left' | 'right'): Promise<void> {
  await showHand(page, 'palm');
  await page.waitForTimeout(FLICK_STILL_MS);
  await showHand(page, 'palm', { ...CENTRED, tiltDegrees: direction === 'right' ? -WAVE_TILT_DEGREES : WAVE_TILT_DEGREES });
}

async function wavePalm(page: Page, direction: 'left' | 'right'): Promise<void> {
  await Promise.all([page.waitForFunction(({ heldKeycap, text, place }) => {
    return [...document.querySelectorAll(heldKeycap)].some((keycap) => keycap.textContent?.includes(text)) && window.harnessCamera && Object.assign(window.harnessCamera, { place });
  }, { heldKeycap: HELD_KEYCAP, text: `Wave ${direction} & back`, place: CENTRED }, { timeout: STEP_TIMEOUT_MS }), tiltPalm(page, direction)]);
}

async function selectStart(page: Page): Promise<void> {
  await page.locator(`#focus-rail .session-row[data-id="${START_SESSION_ID}"]`).click();
  await waitForSelected(page, START_SESSION_ID, 'a click selects the starting session');
}

async function flickPalm(page: Page, from: HandPlace, to: HandPlace): Promise<void> {
  await showHand(page, null);
  await page.waitForTimeout(HAND_OUT_OF_VIEW_MS);
  await showHand(page, 'palm', from);
  await page.waitForTimeout(FLICK_STILL_MS);
  await page.evaluate(({ start, end }) => {
    const camera = window.harnessCamera;
    if (!camera) throw new Error('the harness camera is not installed');
    const progressByFrame = [0.23, 0.7, 1];
    Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
      apply(post, worker, messages) {
        Reflect.apply(post, worker, messages);
        if (!(messages[0]?.image instanceof ImageBitmap)) return;
        const progress = progressByFrame.shift() ?? 1;
        camera.place = { x: start.x + (end.x - start.x) * progress, y: start.y + (end.y - start.y) * progress, tiltDegrees: 0 };
        if (!progressByFrame.length) Worker.prototype.postMessage = post;
      },
    });
  }, { start: from, end: to });
  await page.waitForFunction((end) => window.harnessCamera?.place.x === end.x && window.harnessCamera.place.y === end.y, to, { timeout: STEP_TIMEOUT_MS });
}

async function verifyFlicks(page: Page, firstId: string, secondId: string, shotPrefix: string): Promise<void> {
  await showHand(page, 'pointing_up', POINTING_RIGHT);
  assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [START_SESSION_ID], 'a hand that is not an open palm does nothing');
  assert.equal(await page.locator(`${BAR} .gesture-bar-detail`).count(), 0, 'a hand that is not an open palm shows no hints');
  assert.equal(await page.locator(STATUS).textContent(), 'Raise palm', 'a hand that is not an open palm leaves the panel waiting for a palm');

  await raisePalm(page, STEP_TIMEOUT_MS, FLICK_EAST);
  await flickPalm(page, FLICK_EAST, FLICK_WEST);
  await waitForSelected(page, firstId, 'a flick right opens the next session needing you');
  await page.screenshot({ path: `${shotPrefix}-2-flick-right.png` });
  assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [firstId], 'a palm held still after a flick does nothing more');
  await flickPalm(page, FLICK_EAST, FLICK_WEST);
  await waitForSelected(page, secondId, 'flicking right again moves on');

  await page.evaluate(() => {
    const sentActions: string[] = [];
    window.harnessSentActions = sentActions;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function recordSentAction(message) {
      if (typeof message === 'string' && /"type":"(quick-session|remove-session)"/.test(message)) sentActions.push(message);
      return send.call(this, message);
    };
  });
  const readSentActions = () => page.evaluate(() => (window.harnessSentActions ?? []).map((message) => JSON.parse(message) as { type: string; id: string; checkOnly?: boolean }));
  await flickPalm(page, FLICK_LOW, FLICK_HIGH);
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual((await readSentActions()).map(({ type, id }) => [type, id]), [['quick-session', secondId]], 'a flick up asks once for a session like the open one');
  await flickPalm(page, FLICK_WEST, FLICK_EAST);
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual((await readSentActions()).map(({ type, id, checkOnly }) => [type, id, checkOnly]), [['quick-session', secondId, undefined], ['remove-session', secondId, true]], 'a flick left starts the undoable close of the open session');
  await showHand(page, null);
}

async function raisePalm(page: Page, timeout = STEP_TIMEOUT_MS, place: HandPlace = CENTRED): Promise<void> {
  await showHand(page, 'palm', place);
  await page.locator(BAR, { hasText: 'Hand on' }).waitFor({ timeout });
}

async function openCameraSettings(page: Page): Promise<void> {
  await showView(page, 'settings');
  await page.evaluate(() => { location.hash = '#settings/browser-camera'; });
  await page.locator(SETTING).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function lowerHand(page: Page): Promise<void> {
  await showHand(page, null);
  await page.locator(STATUS, { hasText: 'Raise palm' }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function railRowTops(page: Page): Promise<number[]> {
  return page.locator('#focus-rail .session-row').evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().top)));
}

async function verifySteadyRail(page: Page): Promise<void> {
  await selectStart(page);
  const restingTops = await railRowTops(page);
  await raisePalm(page);
  assert.deepEqual(await railRowTops(page), restingTops, 'raising a palm moves no session row');
  await showHand(page, 'pointing_up');
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await railRowTops(page), restingTops, 'holding a sign moves no session row');
  await lowerHand(page);
  assert.deepEqual(await railRowTops(page), restingTops, 'lowering the hand moves no session row');
}

async function breakFirstHandModelDownload(page: Page): Promise<{ brokenServes: () => number; stop: () => Promise<void> }> {
  const modelPattern = '**/gesture_recognizer*.task';
  let brokenServeCount = 0;
  await page.context().route(modelPattern, async (route) => {
    if (brokenServeCount > 0) {
      await route.continue();
      return;
    }
    const intact = await route.fetch();
    brokenServeCount += 1;
    await route.fulfill({ response: intact, body: Buffer.alloc((await intact.body()).length) });
  });
  return { brokenServes: () => brokenServeCount, stop: () => page.context().unroute(modelPattern) };
}

async function cameraLabels(page: Page): Promise<string[]> {
  return page.locator(`${CAMERA_SELECT} option`).allTextContents();
}

async function waitForOpened(page: Page, cameraIds: readonly string[], message: string): Promise<void> {
  await page.waitForFunction((count) => (window.harnessCamera?.openedIds.length ?? 0) >= count, cameraIds.length, { timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await page.evaluate(() => window.harnessCamera?.openedIds), cameraIds, message);
}

async function verifyCameraChoice(page: Page): Promise<void> {
  await openCameraSettings(page);
  const select = page.locator(CAMERA_SELECT);
  await page.locator(`${CAMERA_SELECT} option`, { hasText: 'Harness laptop camera' }).waitFor({ state: 'attached', timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await cameraLabels(page), ['Browser default', 'Harness desk camera', 'Harness laptop camera'], 'every connected camera is listed once one is in use');
  await select.selectOption('laptop');
  await waitForOpened(page, ['default', 'laptop'], 'choosing a camera opens it without toggling');
  assert.deepEqual(await trackStates(page), ['ended', 'live'], 'the camera used before is let go');
  await page.locator(`${CAMERA_LIGHT}[data-outline-state="pressed"]`).waitFor({ timeout: MODEL_TIMEOUT_MS });
}

async function verifyCameraChoiceAfterReload(page: Page, shotPrefix: string): Promise<void> {
  await page.reload();
  await viewKey(page, 'focus').waitFor({ timeout: STEP_TIMEOUT_MS });
  await replaceCamera(page);
  await replaceSpeechRecognition(page);
  await flipSetting(page);
  await waitForOpened(page, ['laptop'], 'the chosen camera is used after a reload');
  await page.waitForFunction((selector) => document.querySelector<HTMLSelectElement>(selector)?.value === 'laptop', CAMERA_SELECT, { timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-17-camera-chosen.png` });
  await page.evaluate(() => {
    if (!window.harnessCamera) throw new Error('the harness camera is not installed');
    window.harnessCamera.connectedIds = ['desk'];
    for (const track of window.harnessCamera.tracks) track.dispatchEvent(new Event('ended'));
  });
  await waitForOpened(page, ['laptop', 'default'], 'the browser default takes over when the chosen camera is unplugged in use');
  await page.waitForFunction((selector) => document.querySelector<HTMLSelectElement>(selector)?.value === '', CAMERA_SELECT, { timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await cameraLabels(page), ['Browser default', 'Harness desk camera'], 'an unplugged camera leaves the list');
  await flipSetting(page);
  await flipSetting(page);
  await waitForOpened(page, ['laptop', 'default', 'default'], 'the browser default stands in for a camera that is not connected');
  await flipSetting(page);
}

async function flipSetting(page: Page): Promise<void> {
  await openCameraSettings(page);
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
  await showView(page, 'settings');
  await page.evaluate(() => { location.hash = '#settings/browser-shortcuts'; });
  await page.locator('.settings-view-shortcuts').waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await page.locator('[data-setting-id]').count(), 0, 'the Help page holds no settings');
  await openCameraSettings(page);
  const settingIds = await page.locator('[data-setting-id]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-setting-id')));
  assert.deepEqual(settingIds, ['camera-gestures', 'dictation-engine'], 'the camera list and the debug view wait for the gestures switch');
  assert.equal(await page.locator(`${SETTING} input[role="switch"]`).isChecked(), false, 'camera gestures start off');
  assert.deepEqual(requestUrls.filter((url) => GESTURE_CODE.test(url)), [], 'nothing of the hand model loads while the setting is off');
  assert.deepEqual(await trackStates(page), [], 'no camera opens while the setting is off');
  assert.equal(await page.locator(`${CAMERA_LIGHT}[aria-pressed="false"]`).count(), 1, 'the hand icon shows, not pressed, while the setting is off');
}

async function verifyRecordedHands(): Promise<void> {
  const recordedHands = JSON.parse(await fs.readFile(path.join(PHOTO_DIRECTORY, 'recorded-hands.json'), 'utf8')) as RecordedHand[];
  const sightings = recordedHands.map(({ worldMillimetres, screenPixels }) => readHandShape({
    world: worldMillimetres.map(([x, y, z]) => ({ x, y, z })),
    screen: screenPixels.map(([x, y]) => ({ x, y, z: 0 })),
    frameWidth: 1,
    frameHeight: 1,
  }));
  assert.deepEqual(sightings.map((hand) => hand.pose), recordedHands.map(({ pose }) => pose), 'a webcam pinch and a sideways thumb up that once read as a palm read right');
  const pinch = sightings.find((hand) => hand.pose === 'pinch');
  const thumb = sightings.find((hand) => hand.pose === 'thumb-up');
  assert.ok(pinch && thumb);
  const recordedPinch = recordedHands.find((hand) => hand.id === 'raised-pinch');
  assert.ok(recordedPinch);
  const sidePalm = readHandShape({
    world: recordedPinch.worldMillimetres.map(([x, y, z], index) => ({ x, y, z: index === 4 ? z + 70 : z })),
    screen: recordedPinch.screenPixels.map(([x, y]) => ({ x: x / 640, y: y / 480, z: 0 })),
    frameWidth: 640,
    frameHeight: 480,
  });
  assert.equal(sidePalm.pose, 'palm', 'tips overlapping only in projection leave the hand open');
  assert.ok(sidePalm.areThumbAndIndexApart);
  const restingHand = { ...sidePalm, isRaised: false };
  const lowPalm = { ...sidePalm, y: 430 };
  const idle = { ...GESTURES_OFF, phase: 'idle' } as const;
  const frame = { atMs: 0, readMs: 0, frameWidth: 640, frameHeight: 480 };
  const typing = readingInUse(idle, { ...frame, hands: [restingHand] });
  const resting = advanceGesture(idle, { kind: 'frame', reading: typing, isBlocked: false, room: { above: 1, below: 1 }, waitingPrompt: null });
  assert.equal(resting.state.handPlace, null, 'a resting hand does not start tracking');
  assert.equal(typing.hand, restingHand, 'the camera preview can still explain the posture');
  assert.equal(readingInUse(idle, { ...frame, hands: [restingHand, lowPalm] }).hand, lowPalm, 'a raised palm can start at the bottom of the picture');
  let state: GestureState = { ...GESTURES_OFF, phase: 'engaged' };
  let shortcutCount = 0;
  function track(atMs: number, ...hands: HandSighting[]) {
    const reading = readingInUse(state, { hands, atMs, readMs: 0, frameWidth: 640, frameHeight: 480 });
    const next = advanceGesture(state, { kind: 'frame', reading, isBlocked: false, room: { above: 1, below: 1 }, waitingPrompt: null });
    state = next.state;
    shortcutCount += next.effects.filter((effect) => effect.kind === 'shortcut').length;
    return reading.hand?.pose;
  }
  const at = (hand: HandSighting, centreX: number) => ({ ...hand, x: centreX, y: 240, handUnit: 48 });
  state = idle;
  track(0, sidePalm);
  track(50, sidePalm);
  assert.equal(state.phase, 'idle', 'a glimpse of an open hand cannot arm gestures');
  for (const atMs of [100, 150, 200, 250]) track(atMs, sidePalm);
  const raised = state;
  assert.equal(raised.phase, 'engaged', 'a steady palm arms gestures');
  track(300);
  track(400, sidePalm);
  for (let i = 0; i < 12; i++) track(450 + i * 50, { ...sidePalm, pose: 'fist' });
  assert.equal(state.phase, 'engaged', 'one palm frame after losing the hand cannot start dictation');
  state = raised;
  const restingFist = { ...restingHand, pose: 'fist' as const };
  for (let i = 0; i < 12; i++) track(300 + i * 50, restingFist);
  assert.equal(state.phase, 'idle', 'curling a lowered hand cannot start dictation');
  state = raised;
  assert.equal(track(300, restingFist, lowPalm), 'palm', 'a raised palm takes over even lower in the picture');
  for (let i = 0; i < 12; i++) track(350 + i * 50, restingFist, { ...lowPalm, pose: 'fist' });
  assert.equal(state.phase, 'idle', 'a new hand cannot finish the previous hand gesture');

  state = { ...GESTURES_OFF, phase: 'engaged' };
  track(0, at(pinch, 100));
  track(50, at(thumb, 400), at(pinch, 100));
  track(100, at(pinch, 200), at(thumb, 300));
  const approaching = state;
  assert.equal(track(150, at(thumb, 200)), undefined, 'the other hand cannot take over during a crossing');
  state = approaching;
  assert.equal(track(150, at(pinch, 300)), 'pinch', 'the pinch can cross alone');
  state = approaching;
  assert.equal(track(150, at(thumb, 300), at(pinch, 200)), 'pinch', 'hands can stop short of crossing');
  state = approaching;
  assert.equal(track(150, at(thumb, 200), at(pinch, 300)), 'pinch', 'crossing hands keep control with the moving pinch');

  const palm = { ...pinch, pose: 'palm' as const, palmWidth: 80 };
  state = { ...GESTURES_OFF, phase: 'engaged' };
  const drifting = [300, 300, 300, 300, 300, 280, 260, 240, 220, 60, 200];
  for (const [i, x] of drifting.entries()) track(i * 50, at(palm, x));
  assert.equal(shortcutCount, 0, 'one bad palm position cannot switch sessions');

  state = { ...GESTURES_OFF, phase: 'engaged' };
  for (const atMs of [0, 60, 120, 180]) track(atMs, at(palm, 454));
  track(220, at(palm, 400));
  track(280);
  track(340, at(palm, 222));
  track(400, at(palm, 194));
  assert.equal(shortcutCount, 1, 'a fast flick survives a missing middle frame');

  state = { ...GESTURES_OFF, phase: 'engaged' };
  for (const atMs of [0, 60, 120, 180]) track(atMs, at(palm, 454));
  track(246);
  track(312, at(palm, 280));
  track(378, at(palm, 194));
  track(444, at(palm, 194));
  assert.equal(shortcutCount, 2, 'a fast flick survives losing its first moving frame');

  const returnsElsewhere: [atMs: number, x: number | null][][] = [
    [[0, 454], [60, 454], [120, 454], [180, 454], [246, null], [312, 194], [378, 194], [444, 194], [510, 194]],
    [[0, 454], [60, 454], [120, 454], [180, 454], [246, 430], [312, 428], [378, null], [444, 194], [510, 194], [576, 194]],
    [[0, 454], [60, 454], [120, 454], [180, 454], [246, null], [312, 194], [345, 220], [378, 250]],
    [[0, 200], [60, 200], [120, 200], [180, 200], [246, null], [279, 480], [312, 460], [345, 430], [378, 400], [411, 400]],
  ];
  for (const sightingsInTime of returnsElsewhere) {
    state = { ...GESTURES_OFF, phase: 'engaged' };
    for (const [atMs, x] of sightingsInTime) track(atMs, ...(x === null ? [] : [at(palm, x)]));
  }
  assert.equal(shortcutCount, 2, 'a palm lost while still and seen elsewhere is no flick unless it is seen finishing one');

  state = { ...GESTURES_OFF, phase: 'engaged' };
  for (let i = 0; i < 16; i++) track(i * 33, at({ ...pinch, palmWidth: 80 }, 300 + 3 * (-1) ** i));
  assert.equal(state.phase, 'grabbing', 'a pinch can settle through webcam wobble');

  state = { ...GESTURES_OFF, phase: 'engaged' };
  const left = { ...palm, handedness: 'Left' };
  const right = { ...palm, handedness: 'Right' };
  track(0, at(left, 100), at(right, 300));
  track(50, at(right, 230), at(left, 170));
  const near = state;
  track(100, at(palm, 190), at(right, 210));
  track(150, at(left, 170), at(right, 230));
  assert.equal(state.handPlace?.x, 170, 'a missing label as palms reverse cannot transfer control');
  state = near;
  track(100, at(palm, 230), at(palm, 170));
  assert.equal(state.handPlace?.x, 170, 'palms stopping short of a crossing retain control');
  state = near;
  track(100, at(right, 190), at(left, 210));
  track(150, at(right, 140), at(left, 260));
  assert.equal(state.handPlace?.x, 260, 'overlapping palms keep the original hand in control');

  state = { ...GESTURES_OFF, phase: 'engaged' };
  for (const atMs of [0, 100, 200, 700, 800]) track(atMs, pinch);
  assert.equal(state.phase, 'engaged', 'a partial pinch before a camera stall cannot finish a grab after it');
  track(900, pinch);
  track(1000, pinch);
  assert.equal(state.phase, 'grabbing', 'a fresh pinch after the stall can grab');

  const waitingPrompt = questionPrompt('Which way?', ['North', 'South']);
  state = idle;
  const answers: GestureEffect[] = [];
  for (let i = 0; i < 18; i++) {
    const hand = at(i >= 10 && i < 13 ? pinch : sidePalm, i < 5 ? 320 : 250);
    const reading = readingInUse(state, { ...frame, atMs: i * 33, hands: [hand] });
    const next = advanceGesture(state, { kind: 'frame', reading, isBlocked: false, room: { above: 1, below: 1 }, waitingPrompt });
    state = next.state;
    answers.push(...next.effects);
  }
  assert.deepEqual(answers, [{ kind: 'answer-prompt', promptId: waitingPrompt.promptId, answer: { kind: 'option', optionIndex: 0, label: 'North' } }], 'a 99 ms click answers exactly once');
}

async function verifyCameraView(page: Page, shotPrefix: string): Promise<void> {
  const cameraView = page.locator('.camera-view');
  await selectStart(page);
  await page.locator(`${PREVIEW_BUTTON}[aria-pressed="false"]`).click();
  await page.locator(`${PREVIEW_BUTTON}[aria-pressed="true"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
  await cameraView.getByText('No hand', { exact: true }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'pinch');
  await cameraView.getByText('Pinch', { exact: true }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await cameraView.getByText('Start with an open palm', { exact: true }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await cameraView.locator('circle').count(), 21, 'the view draws every hand point');
  await raisePalm(page);
  await cameraView.getByText('Open palm', { exact: true }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-1-camera-view.png` });
  await showOtherHand(page, { photo: 'fist', place: RAISED_LEFT });
  await cameraView.locator('circle[data-other-hand]').nth(20).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-1-camera-view-two-hands.png` });
  await showOtherHand(page, null);
  await cameraView.locator('circle[data-other-hand]').first().waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await page.evaluate(() => { navigator.clipboard.writeText = async (text) => { document.body.dataset.copiedLog = text; }; });
  await cameraView.getByRole('button', { name: 'Copy log' }).click();
  const copiedLog = await page.evaluate(() => document.body.dataset.copiedLog ?? '');
  assert.match(copiedLog, /\| idle \| pinch \|/, 'the log says the pinch was read before the palm');
  assert.match(copiedLog, /\| engaged \| palm \|/, 'the log says the palm started the gestures');
  await openCameraSettings(page);
  assert.equal(await page.locator(CAMERA_VIEW_SWITCH).isChecked(), true, 'the preview button and the Settings switch are one setting');
  await page.locator(CAMERA_VIEW_SWITCH).click();
  await cameraView.waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await selectStart(page);
  await page.locator(`${PREVIEW_BUTTON}[aria-pressed="false"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
  await lowerHand(page);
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
  await showHand(page, 'pinch');
  assert.deepEqual(await selectionsDuring(page, LONG_HOLD_MS), [START_SESSION_ID], 'an open dialog blocks a pinch');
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
    if (term) term.input = (keys) => { pastes.push(keys); };
    return sessionId;
  }, CARD_REGISTRY_URL);
}

async function dictate(page: Page, transcript: string, typedText: string = transcript): Promise<void> {
  const earlierRuns = await page.evaluate(() => window.harnessSpeech?.runs.length ?? 0);
  await raisePalm(page);
  await showHand(page, 'fist');
  await page.waitForFunction((count) => (window.harnessSpeech?.runs.length ?? 0) > count, earlierRuns, { timeout: STEP_TIMEOUT_MS });
  assert.equal(await page.evaluate(() => window.harnessSpeech?.runs.at(-1)?.isOnDevice), true, 'speech is recognised on the device');
  await page.evaluate((spoken) => window.harnessSpeech?.runs.at(-1)?.say(spoken), transcript);
  await page.locator(STATUS, { hasText: 'Listening' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.waitForFunction((typed) => window.harnessPastes?.at(-1) === typed, typedText, { timeout: STEP_TIMEOUT_MS });
  assert.equal(await page.locator('.gesture-bar-transcript').count(), 0, 'words typed into the terminal are not copied onto the card');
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
  await wavePalm(page, 'right');
  await page.locator(`${BAR}[data-trouble]`, { hasText: troubleText }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);
}

async function verifyWordsFollowOpenSession(page: Page, originId: string, readPastes: () => Promise<string[] | undefined>): Promise<void> {
  await dictate(page, 'follow me');
  await showHand(page, 'fist');
  await page.waitForTimeout(LONG_HOLD_MS);
  await page.locator(STATUS, { hasText: 'Listening' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  const otherId = (await railIdsOf(page)).find((id) => id !== originId);
  await page.locator(`#focus-rail .session-row[data-id="${otherId}"]`).click();
  await finishIntoTrouble(page, 'to send');
  assert.deepEqual(await readPastes(), ['run the tests', '\r', 'follow me'], 'words typed into one session are never typed again into another');
  await page.locator(`#focus-rail .session-row[data-id="${originId}"]`).click();
  await waitForPastes(page, ['run the tests', '\r', 'follow me', '\r'], 'Enter waits until the session holding the words is open again');
}

async function waitForPastes(page: Page, expected: readonly string[], message: string): Promise<void> {
  await page.waitForFunction((count) => window.harnessPastes?.length === count, expected.length, { timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await page.evaluate(() => window.harnessPastes), expected, message);
  await page.locator('.gesture-bar-transcript').waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
}

async function setHasPack(page: Page, hasPack: boolean, packDownloadMs = 0): Promise<void> {
  await page.evaluate((next) => { if (window.harnessSpeech) Object.assign(window.harnessSpeech, next); }, { hasPack, packDownloadMs });
}

async function setTabHidden(page: Page, isHidden: boolean): Promise<void> {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, isHidden);
}

async function verifyPackDownload(page: Page, shotPrefix: string): Promise<void> {
  const download = page.locator(`${BAR} .gesture-bar-download`);
  await setHasPack(page, false);
  await raisePalm(page);
  await showHand(page, 'fist');
  await page.locator(BAR, { hasText: 'speech pack is missing' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, null);
  await page.screenshot({ path: `${shotPrefix}-8-pack-missing.png` });
  await setHasPack(page, false, SHORT_DOWNLOAD_MS);
  await download.click();
  await setTabHidden(page, true);
  await page.waitForTimeout(SHORT_DOWNLOAD_MS * 2);
  await setTabHidden(page, false);
  await page.locator(BAR, { hasText: 'did not download' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await setHasPack(page, true);
  await download.click();
  await page.locator(BAR, { hasText: 'speech pack is ready' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await download.count(), 0, 'a ready speech pack offers no download');
  await setHasPack(page, false);
  await raisePalm(page);
  await showHand(page, 'fist');
  await page.locator(BAR, { hasText: 'speech pack is missing' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, null);
  await setHasPack(page, false, LONG_DOWNLOAD_MS);
  await download.click();
  await raisePalm(page);
  await showHand(page, 'fist');
  await page.locator(BAR, { hasText: 'speech pack is downloading' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, null);
  await setHasPack(page, true);
  await page.locator(BAR, { hasText: 'speech pack is ready' }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function chooseDictationEngine(page: Page, dictationEngine: 'browser' | 'whisper'): Promise<void> {
  await page.evaluate(async ({ settingsUrl, chosenEngine }) => {
    const { patchSettingsPayload } = await import(settingsUrl) as typeof import('../../public/state/collections/settings.ts');
    patchSettingsPayload({ dictationEngine: chosenEngine });
  }, { settingsUrl: SETTINGS_COLLECTION_URL, chosenEngine: dictationEngine });
}

async function replaceMicrophone(page: Page): Promise<void> {
  await page.evaluate((syllableMs) => {
    const openCamera = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (!constraints?.audio) return openCamera(constraints);
      const audioContext = new AudioContext();
      const voice = audioContext.createOscillator();
      const loudness = audioContext.createGain();
      const microphone = audioContext.createMediaStreamDestination();
      loudness.gain.value = 0;
      voice.connect(loudness).connect(microphone);
      voice.start();
      await audioContext.resume();
      let syllables: ReturnType<typeof setInterval> | undefined;
      const speak = (isSpeaking: boolean) => {
        clearInterval(syllables);
        loudness.gain.value = 0;
        if (!isSpeaking) return;
        let isMidSyllable = false;
        syllables = setInterval(() => {
          isMidSyllable = !isMidSyllable;
          loudness.gain.value = isMidSyllable ? 0.5 : 0;
        }, syllableMs);
      };
      window.harnessVoice = { speak };
      return microphone.stream;
    };
  }, SYLLABLE_MS);
}

async function sayPhrase(page: Page, typedTail: string): Promise<void> {
  await page.waitForFunction(() => window.harnessVoice !== undefined, undefined, { timeout: STEP_TIMEOUT_MS });
  await page.evaluate(() => window.harnessVoice?.speak(true));
  await page.waitForTimeout(SPOKEN_PHRASE_MS);
  await page.evaluate(() => window.harnessVoice?.speak(false));
  await page.waitForFunction((typed) => window.harnessPastes?.at(-1) === typed, typedTail, { timeout: STEP_TIMEOUT_MS });
}

async function verifyWhisperDictation(page: Page, requestUrls: readonly string[]): Promise<void> {
  const readPastes = async () => await page.evaluate(() => window.harnessPastes) ?? [];
  const phraseHeaders: string[] = [];
  let enginePhase = 'ready';
  await page.route(`**${SPEECH_STATUS_ROUTE}`, (route) => route.fulfill({ json: { phase: enginePhase, part: null, receivedBytes: 0, totalBytes: 0, trouble: null } }));
  await page.route(`**${SPEECH_TRANSCRIBE_ROUTE}`, (route) => {
    const wav = route.request().postDataBuffer() ?? Buffer.alloc(0);
    phraseHeaders.push(`${wav.toString('latin1', 0, 4)} ${wav.toString('latin1', 8, 12)} ${wav.readUInt32LE(24)} Hz, over ${SPEECH_PHRASE_CAP_BYTES} bytes: ${wav.length > SPEECH_PHRASE_CAP_BYTES}`);
    return route.fulfill({ json: { text: `phrase ${phraseHeaders.length}` } });
  });
  await replaceMicrophone(page);
  await chooseDictationEngine(page, 'whisper');
  const sentBefore = await readPastes();

  await raisePalm(page);
  await showHand(page, 'fist');
  await sayPhrase(page, 'phrase 1');
  await showHand(page, null);
  await page.waitForTimeout(LONG_HOLD_MS);
  await sayPhrase(page, ' phrase 2');
  assert.deepEqual(await readPastes(), [...sentBefore, 'phrase 1', ' phrase 2'], 'Whisper types each phrase as heard and keeps listening across a pause');
  await wavePalm(page, 'right');
  await waitForPastes(page, [...sentBefore, 'phrase 1', ' phrase 2', '\r'], 'a right wave sends the words Whisper heard');
  const speechWavHeader = `RIFF WAVE ${SPEECH_SAMPLE_RATE_HZ} Hz, over ${SPEECH_PHRASE_CAP_BYTES} bytes: false`;
  assert.deepEqual(phraseHeaders, [speechWavHeader, speechWavHeader], 'each phrase reaches the server as one small 16 kHz WAV, and silence is never sent');
  assert.ok(requestUrls.some((url) => url.includes('/speech/pcm-tap-worklet.ts')), 'the microphone tap loads as an audio worklet');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);

  enginePhase = 'missing';
  await raisePalm(page);
  await showHand(page, 'fist');
  await page.locator(BAR, { hasText: 'Whisper is not installed. Install it in Settings, under Dictation.' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(phraseHeaders.length, 2, 'nothing is recorded for an engine that is not installed');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);

  await chooseDictationEngine(page, 'browser');
  await page.unroute(`**${SPEECH_STATUS_ROUTE}`);
  await page.unroute(`**${SPEECH_TRANSCRIBE_ROUTE}`);
}

async function verifyDictation(page: Page, shotPrefix: string, requestUrls: readonly string[]): Promise<void> {
  const readPastes = () => page.evaluate(() => window.harnessPastes);
  const sessionId = await recordPastesOfRealSession(page);
  await page.locator(`#focus-rail .session-row[data-id="${sessionId}"]`).click();
  await waitForSelected(page, sessionId, 'a click selects the session with a terminal');

  await verifyPackDownload(page, shotPrefix);

  await dictate(page, 'run the\r\ntests', 'run the tests');
  assert.deepEqual(await readPastes(), ['run the tests'], 'heard words go into the prompt as one line, and holding the fist does not send them');
  await page.screenshot({ path: `${shotPrefix}-3-dictating.png` });
  await showHand(page, null);
  await page.waitForTimeout(LONG_HOLD_MS);
  await page.locator(STATUS, { hasText: 'Listening' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await wavePalm(page, 'right');
  await page.locator(STATUS, { hasText: 'Listening' }).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await waitForPastes(page, ['run the tests', '\r'], 'a right wave puts one line in the prompt and presses Enter');

  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);
  await verifyWordsFollowOpenSession(page, sessionId, readPastes);

  await dictate(page, 'left alone');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);
  const runsBeforePause = await page.evaluate(() => window.harnessSpeech?.runs.length ?? 0);
  await page.evaluate(() => window.harnessSpeech?.runs.at(-1)?.endByItself());
  await page.waitForFunction((count) => (window.harnessSpeech?.runs.length ?? 0) > count, runsBeforePause, { timeout: STEP_TIMEOUT_MS });
  await page.evaluate(() => window.harnessSpeech?.runs.at(-1)?.say('after a pause'));
  await waitForPastes(page, ['run the tests', '\r', 'follow me', '\r', 'left alone', ' after a pause'], 'speech that ends by itself keeps typing with the hand lowered');
  await wavePalm(page, 'right');
  await waitForPastes(page, ['run the tests', '\r', 'follow me', '\r', 'left alone', ' after a pause', '\r'], 'words from before and after a pause go in as one message');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);

  await dictate(page, 'one');
  await setSession(page, sessionId, 'WAITING');
  await finishIntoTrouble(page, 'is asking you something');
  assert.deepEqual(await readPastes(), ['run the tests', '\r', 'follow me', '\r', 'left alone', ' after a pause', '\r', 'one'], 'Enter is never pressed in a session that is asking');
  await page.screenshot({ path: `${shotPrefix}-4-session-asking.png` });
  await setSession(page, sessionId, 'IDLE');
  await waitForPastes(page, ['run the tests', '\r', 'follow me', '\r', 'left alone', ' after a pause', '\r', 'one', '\r'], 'the words go in once the session stops asking');

  await dictate(page, 'two');
  await setSession(page, sessionId, 'IDLE', WebSocket.CLOSED);
  await finishIntoTrouble(page, 'is reconnecting');
  await setSession(page, sessionId, 'IDLE');
  await waitForPastes(page, ['run the tests', '\r', 'follow me', '\r', 'left alone', ' after a pause', '\r', 'one', '\r', 'two', '\r'], 'the words go in once the terminal link is back');

  const sentSoFar = await readPastes() ?? [];
  await dictate(page, 'half a thought');
  await setTabHidden(page, true);
  await setTabHidden(page, false);
  await waitForPastes(page, [...sentSoFar, 'half a thought'], 'hiding the tab types the words');
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await readPastes(), [...sentSoFar, 'half a thought'], 'hiding the tab mid-dictation never presses Enter');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);

  const typedBeforeScrap = await readPastes() ?? [];
  await dictate(page, 'never mind');
  await wavePalm(page, 'left');
  await page.locator(STATUS, { hasText: 'Listening' }).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await waitForPastes(page, [...typedBeforeScrap, 'never mind', '\x7f'.repeat('never mind'.length)], 'a left wave erases the dictated words and sends nothing');
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS);

  const typedBeforeAwayScrap = await readPastes() ?? [];
  await dictate(page, 'not here');
  const awayId = (await railIdsOf(page)).find((id) => id !== sessionId);
  await page.locator(`#focus-rail .session-row[data-id="${awayId}"]`).click();
  await wavePalm(page, 'left');
  await page.locator(STATUS, { hasText: 'Listening' }).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await readPastes(), [...typedBeforeAwayScrap, 'not here'], 'words scrapped from another session wait for theirs to open');
  await showHand(page, null);
  await page.locator(`#focus-rail .session-row[data-id="${sessionId}"]`).click();
  await waitForPastes(page, [...typedBeforeAwayScrap, 'not here', '\x7f'.repeat('not here'.length)], 'scrapped words are erased once their session opens again');
  await page.waitForTimeout(RELEASE_MS);

  await verifyWhisperDictation(page, requestUrls);
  await verifyVoiceAnswer(page, sessionId, shotPrefix);
}

async function verifyGrab(page: Page, shotPrefix: string): Promise<void> {
  const railIds = await railIdsOf(page);
  const startIndex = railIds.indexOf(START_SESSION_ID);
  const [secondAboveId, aboveId, lastId] = [railIds[startIndex - 2], railIds[startIndex - 1], railIds[startIndex + 1]];
  assert.ok(secondAboveId && aboveId && lastId && lastId === railIds.at(-1), `${START_SESSION_ID} sits above the last session and below two others (${railIds.join(', ')})`);
  const stateOf = (id: string) => page.locator(`#focus-rail .session-row[data-id="${id}"]`).getAttribute('data-state');
  const stateBefore = await stateOf(lastId);

  await raisePalm(page);
  await showHand(page, 'pinch');
  await page.locator(STATUS, { hasText: 'Choosing' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  assert.equal(await highlightedSession(page), START_SESSION_ID, 'grabbing highlights the open session');
  const lastY = await moveHandTo(page, 'pinch', lastId, 1);
  await showHand(page, 'pinch', { ...CENTRED, y: lastY + 90 });
  await page.waitForTimeout(RELEASE_MS);
  assert.equal(await highlightedSession(page), lastId, 'the highlight stops at the last session');
  await page.screenshot({ path: `${shotPrefix}-5-grabbed.png` });
  assert.equal(await openSession(page), START_SESSION_ID, 'moving the pinch opens nothing');
  assert.equal(await stateOf(lastId), stateBefore, 'passing a session does not mark it seen');
  await lowerHand(page);
  assert.deepEqual([await openSession(page), await highlightedSession(page)], [START_SESSION_ID, null], 'lowering the hand cancels the grab');

  await raisePalm(page);
  await showHand(page, 'pinch', { ...CENTRED, y: 80 });
  await page.locator(STATUS, { hasText: 'Choosing' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  const firstY = await moveHandTo(page, 'pinch', aboveId, -1, 80);
  await showHand(page, null);
  await page.waitForTimeout(250);
  const secondY = await moveHandTo(page, 'pinch', secondAboveId, -1, firstY);
  await page.waitForTimeout(RELEASE_MS);
  await showHand(page, 'palm', { ...CENTRED, y: secondY });
  await waitForSelected(page, secondAboveId, 'letting go opens the highlighted session');
  await lowerHand(page);
}

async function verifyTwoHands(page: Page, shotPrefix: string): Promise<void> {
  await selectStart(page);
  await showOtherHand(page, { photo: 'fist', place: RAISED_LEFT });
  await page.waitForTimeout(RELEASE_MS);
  await raisePalm(page, STEP_TIMEOUT_MS, RAISED_RIGHT);
  await showOtherHand(page, null);
  await lowerHand(page);
  await showOtherHand(page, { photo: 'palm', place: HANGING_LEFT });
  await page.waitForTimeout(RELEASE_MS);
  await raisePalm(page, STEP_TIMEOUT_MS, RAISED_RIGHT);
  await page.screenshot({ path: `${shotPrefix}-6-two-hands.png` });
  await showHand(page, 'pinch', RAISED_RIGHT);
  await page.locator(STATUS, { hasText: 'Choosing' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showOtherHand(page, { photo: 'palm', place: RAISED_LEFT });
  await page.waitForTimeout(LONG_HOLD_MS);
  assert.equal(await page.locator(STATUS, { hasText: 'Choosing' }).count(), 1, 'a palm raised by the other hand does not let go of the grab');
  assert.equal(await openSession(page), START_SESSION_ID, 'the other hand opens nothing');
  await showHand(page, null);
  await page.waitForTimeout(150);
  await showHand(page, 'pinch', RAISED_RIGHT);
  await page.waitForTimeout(RELEASE_MS);
  assert.equal(await page.locator(STATUS, { hasText: 'Choosing' }).count(), 1, 'losing the grabbing hand for a moment does not hand the grab to the other hand');
  assert.equal(await openSession(page), START_SESSION_ID, 'the other hand opens nothing after the grabbing hand drops out');
  await showOtherHand(page, null);
  await lowerHand(page);
}

async function recordAnswers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const answers: unknown[] = [];
    window.harnessAnswers = answers;
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendRecorded(this: WebSocket, payload: Parameters<WebSocket['send']>[0]) {
      const message: unknown = typeof payload === 'string' && payload.includes('answer-terminal-prompt') ? JSON.parse(payload) : null;
      if (typeof message !== 'object' || message === null || !('promptId' in message) || !('answer' in message) || !('requestId' in message)) {
        send.call(this, payload);
        return;
      }
      answers.push([message.promptId, message.answer]);
      if (!window.harnessTakesAnswers) {
        send.call(this, payload);
        return;
      }
      const reply = { type: 'session-action-result', requestId: message.requestId, ok: true, appliedSeq: 0 };
      queueMicrotask(() => { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })); });
    };
  });
}

async function setPrompt(page: Page, terminalPrompt: Record<string, unknown> | null, state: 'WAITING' | 'RUNNING' = 'WAITING', sessionId = START_SESSION_ID): Promise<void> {
  await ingest(page, [{ type: 'session-status', id: sessionId, session: sessionId, timestamp: Date.now(), transition: { from: 'RUNNING', to: state, event: 'prompt_detected' }, terminalPrompt }]);
}

function commandPrompt(summary: string): Record<string, unknown> & { promptId: string } {
  return { kind: 'permission', promptId: crypto.randomUUID(), summary };
}

function questionPrompt(question: string, options: string[]): TerminalQuestion {
  return { kind: 'question', promptId: crypto.randomUUID(), question, options };
}

async function readAnswers(page: Page): Promise<unknown[]> {
  return page.evaluate(() => window.harnessAnswers ?? []);
}

async function waitForAnswers(page: Page, expected: unknown[], message: string): Promise<void> {
  await page.waitForFunction((count) => window.harnessAnswers?.length === count, expected.length, { timeout: STEP_TIMEOUT_MS }).catch(() => undefined);
  assert.deepEqual(await readAnswers(page), expected, message);
}

async function raiseToWheel(page: Page): Promise<void> {
  await showHand(page, null);
  await page.locator(STATUS, { hasText: 'Raise palm' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'palm');
  await page.locator(WHEEL, { hasText: 'Lean to highlight' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(RELEASE_MS);
}

async function pinchAnswer(page: Page, place: HandPlace, label: string): Promise<void> {
  await showHand(page, 'palm', place);
  await page.locator('.answer-wheel-label[data-look="leaned"]', { hasText: label }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'pinch', place);
  await page.locator('.answer-wheel-label[data-look="held"]', { hasText: label }).waitFor({ timeout: STEP_TIMEOUT_MS });
}

async function verifyWheel(page: Page, shotPrefix: string): Promise<void> {
  await page.evaluate(() => { window.harnessAnswers?.splice(0); });
  const asked = questionPrompt('How should old sign-in links behave?', ['Redirect them', 'Show a notice']);
  await selectStart(page);
  await setPrompt(page, asked);
  await showHand(page, 'palm');
  await raiseToWheel(page);
  await showHand(page, 'pinch');
  await page.waitForTimeout(LONG_HOLD_MS);
  assert.equal(await page.locator('.answer-wheel-label:not([data-look="plain"])').count(), 0, 'a pinch with no lean takes no answer');
  await raiseToWheel(page);
  await showHand(page, 'palm', LEANING_RIGHT);
  await page.locator('.answer-wheel-label[data-look="leaned"]', { hasText: 'Redirect them' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-12-wheel-lean.png` });
  await showHand(page, null);
  await page.locator(WHEEL, { hasText: 'Raise palm to aim' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(LONG_HOLD_MS);
  assert.equal(await page.locator(WHEEL).getByText('Redirect them').count(), 1, 'the choices stay visible while resting');
  await page.screenshot({ path: `${shotPrefix}-12-wheel-rest.png` });
  await showHand(page, 'palm', LEANING_LEFT);
  await page.locator(WHEEL, { hasText: 'Lean to highlight' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(RELEASE_MS);
  assert.equal(await page.locator('.answer-wheel-label:not([data-look="plain"])').count(), 0, 'a returning hand starts centred');
  await pinchAnswer(page, LEANING_RIGHT, 'Redirect them');
  await page.screenshot({ path: `${shotPrefix}-13-wheel-held.png` });
  await showHand(page, 'pinch', LEANING_DOWN);
  await page.locator(WHEEL, { hasText: 'Release to cancel' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'palm', LEANING_DOWN);
  await page.waitForTimeout(LONG_HOLD_MS);
  assert.deepEqual(await readAnswers(page), [], 'dragging off an answer before letting go cancels it');

  await raiseToWheel(page);
  await pinchAnswer(page, LEANING_RIGHT, 'Redirect them');
  await showHand(page, null);
  await page.waitForTimeout(250);
  await showHand(page, 'palm', LEANING_DOWN);
  await page.waitForTimeout(LONG_HOLD_MS);
  assert.deepEqual(await readAnswers(page), [], 'a hand lost while dragging off and seen open elsewhere cancels it');

  await raiseToWheel(page);
  await pinchAnswer(page, LEANING_RIGHT, 'Redirect them');
  const longLabel = 'Keep them working for thirty more days, then send everyone who opens one a fresh link by email and log who still used the old address';
  const next = questionPrompt('Which of these should the cleanup do first?', [longLabel, 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight']);
  await setPrompt(page, next);
  await page.locator(WHEEL, { hasText: 'Which of these' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'palm', LEANING_RIGHT);
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await readAnswers(page), [], 'an answer held for one question never reaches the next');
  await raiseToWheel(page);
  await showHand(page, 'palm', { x: -20, y: -70, tiltDegrees: 0 });
  await page.locator('.answer-wheel-label[data-look="leaned"]', { hasText: 'Keep them working' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-14-wheel-full.png` });

  await setPrompt(page, asked);
  await raiseToWheel(page);
  await pinchAnswer(page, LEANING_DOWN, 'Show a notice');
  assert.deepEqual(await readAnswers(page), [], 'holding an answer sends nothing');
  await showHand(page, 'palm', LEANING_DOWN);
  await waitForAnswers(page, [[asked.promptId, { kind: 'option', optionIndex: 1, label: 'Show a notice' }]], 'letting go on an answer sends it once');
  await showHand(page, null);
  await setPrompt(page, null, 'RUNNING');
  await page.locator(WHEEL).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
}

async function verifyVoiceAnswer(page: Page, sessionId: string, shotPrefix: string): Promise<void> {
  await page.evaluate(() => {
    window.harnessAnswers?.splice(0);
    window.harnessPastes?.splice(0);
    window.harnessTakesAnswers = true;
  });
  await page.locator(`#focus-rail .session-row[data-id="${sessionId}"]`).click();
  await waitForSelected(page, sessionId, 'a click selects the session that asks');
  const asked = questionPrompt('Which way?', ['North', 'South']);
  await setPrompt(page, asked, 'WAITING', sessionId);
  await setSession(page, sessionId, 'WAITING');
  await raiseToWheel(page);
  await pinchAnswer(page, LEANING_LEFT, 'Answer by voice');
  const earlierRuns = await page.evaluate(() => window.harnessSpeech?.runs.length ?? 0);
  await showHand(page, 'palm', LEANING_LEFT);
  await page.waitForFunction((count) => (window.harnessSpeech?.runs.length ?? 0) > count, earlierRuns, { timeout: STEP_TIMEOUT_MS });
  await page.evaluate(() => window.harnessSpeech?.runs.at(-1)?.say('west, by the river'));
  await page.locator('.gesture-bar-transcript', { hasText: 'west' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-15-voice-answer.png` });
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await readAnswers(page), [], 'the question stays open while you speak');
  await wavePalm(page, 'right');
  await waitForAnswers(page, [[asked.promptId, { kind: 'close' }]], 'ending the dictation closes the question');
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await page.evaluate(() => window.harnessPastes), [], 'no words are typed while the question is still open');
  await setPrompt(page, null, 'RUNNING', sessionId);
  await setSession(page, sessionId, 'IDLE');
  await waitForPastes(page, ['west, by the river', '\r'], 'the spoken answer is typed and sent once the question closes');
  await page.evaluate(() => { window.harnessTakesAnswers = false; });
  await showHand(page, null);
  await page.waitForTimeout(RELEASE_MS * 2);
}

async function verifyWaves(page: Page, shotPrefix: string): Promise<void> {
  await recordAnswers(page);
  await selectStart(page);
  await raisePalm(page);
  const first = commandPrompt('Bash: npm run typecheck');
  await setPrompt(page, first);
  await page.locator('.gesture-bar-hint', { hasText: 'Approve' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await showHand(page, 'thumb_up');
  await page.waitForTimeout(LONG_HOLD_MS);
  assert.deepEqual(await readAnswers(page), [], 'a held thumb no longer approves a command');

  await raisePalm(page);
  await tiltPalm(page, 'right');
  await waitForHeld(page, 'Wave right & back');
  const approved = commandPrompt('Bash: npm test -- --only camera-gestures');
  await setPrompt(page, approved);
  await page.waitForTimeout(FLICK_STILL_MS);
  await showHand(page, 'palm');
  await page.waitForTimeout(RELEASE_MS);
  assert.deepEqual(await readAnswers(page), [], 'a wave cannot approve a command that replaced the original prompt');
  assert.equal(await page.locator(BAR, { hasText: 'npm test' }).count(), 0, 'the asked command stays in the terminal, not on the card');
  await page.screenshot({ path: `${shotPrefix}-10-approve.png` });
  await wavePalm(page, 'right');
  const approval = [approved.promptId, { kind: 'approve' }];
  await waitForAnswers(page, [approval], 'a right wave approves on return');

  const denied = commandPrompt('Bash: rm -rf build');
  await setPrompt(page, denied);
  await page.waitForTimeout(RELEASE_MS);
  await waitForAnswers(page, [approval], 'one wave approves only one command');
  await wavePalm(page, 'left');
  const answers = [approval, [denied.promptId, { kind: 'deny' }]];
  await waitForAnswers(page, answers, 'a left wave denies on return');

  await setPrompt(page, null);
  await tiltPalm(page, 'right');
  await page.waitForTimeout(FLICK_STILL_MS);
  await showHand(page, 'palm');
  await page.locator(`${BAR}[data-trouble]`, { hasText: 'Answer it by hand' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.screenshot({ path: `${shotPrefix}-11-by-hand.png` });
  await waitForAnswers(page, answers, 'a prompt nothing can answer safely is left alone');
  await setPrompt(page, null, 'RUNNING');
  await lowerHand(page);
}

async function countSounds(page: Page): Promise<void> {
  await page.evaluate(() => {
    const start = AudioBufferSourceNode.prototype.start;
    window.harnessSoundCount = 0;
    AudioBufferSourceNode.prototype.start = function startCounted(this: AudioBufferSourceNode, ...startArguments: Parameters<typeof start>) {
      window.harnessSoundCount = (window.harnessSoundCount ?? 0) + 1;
      start.apply(this, startArguments);
    };
  });
}

async function aimLeanPx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const aimedRow = document.querySelector('[data-aiming] .session-row[aria-selected="true"]')?.closest('.session-row-item');
    return aimedRow ? new DOMMatrix(getComputedStyle(aimedRow, '::after').transform).f : 0;
  });
}

async function verifyLongReach(page: Page, shotPrefix: string): Promise<void> {
  await seedLongProject(page, LONG_PROJECT_SESSIONS);
  await countSounds(page);
  const soundCount = () => page.evaluate(() => window.harnessSoundCount ?? 0);
  const railIds = await railIdsOf(page);
  const [firstId, lastId] = [railIds[0], railIds.at(-1)];
  assert.ok(firstId && lastId && railIds.length >= 20, `the list is long (${railIds.length})`);
  await page.locator(`#focus-rail .session-row[data-id="${firstId}"]`).click();
  await waitForSelected(page, firstId, 'a click selects the first session');

  await raisePalm(page);
  await showHand(page, 'pinch', { ...CENTRED, y: -90 });
  await page.locator(STATUS, { hasText: 'Choosing' }).waitFor({ timeout: STEP_TIMEOUT_MS });
  await page.waitForTimeout(RELEASE_MS);
  for (let jump = 0; jump < 5; jump += 1) {
    await showHand(page, 'pinch', { ...CENTRED, y: -90 + TRACKER_JUMP_PX });
    await page.waitForTimeout(40);
    await showHand(page, 'pinch', { ...CENTRED, y: -90 });
    await page.waitForTimeout(200);
    assert.equal(await highlightedSession(page), firstId, 'a one frame jump of the hand moves no row');
  }
  assert.equal(await soundCount(), 0, 'nothing sounds while no row moves');
  await showHand(page, 'pinch', { ...CENTRED, y: -72 });
  await page.waitForTimeout(RELEASE_MS);
  assert.equal(await highlightedSession(page), firstId, 'a short move stays on the row');
  assert.equal(await aimLeanPx(page), 0, 'reduced motion keeps the outline still');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForTimeout(RELEASE_MS);
  assert.ok(await aimLeanPx(page) > 3, `the outline leans toward the next row (${await aimLeanPx(page)}px)`);
  await page.screenshot({ path: `${shotPrefix}-9-leaning.png` });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const lastY = await moveHandTo(page, 'pinch', lastId, 1, -72);
  await page.screenshot({ path: `${shotPrefix}-9-long-reach.png` });
  const soundsOfRows = await soundCount();
  assert.ok(soundsOfRows > 0 && soundsOfRows < railIds.length, `rows sound at most once a frame (${soundsOfRows})`);
  await page.waitForTimeout(RELEASE_MS);
  await showHand(page, 'palm', { ...CENTRED, y: lastY });
  await waitForSelected(page, lastId, 'one grab reaches and opens the end of a long list');
  assert.ok(await soundCount() > soundsOfRows, 'letting go sounds');
  await lowerHand(page);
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

    const firstHandModelDownload = await breakFirstHandModelDownload(page);
    await setHasPack(page, false);
    await flipSetting(page);
    await page.locator(SETTING, { hasText: 'The speech pack did not download.' }).waitFor({ timeout: STEP_TIMEOUT_MS });
    const descriptionShare = await page.locator(SETTING).evaluate((row) => (row.querySelector('.settings-view-setting-text')?.clientWidth ?? 0) / row.clientWidth);
    assert.ok(descriptionShare > 0.5, 'a long error beside a switch leaves the description most of the row');
    await setHasPack(page, true);
    await page.waitForFunction(() => (window.harnessCamera?.tracks.length ?? 0) > 0, undefined, { timeout: STEP_TIMEOUT_MS });
    assert.equal(await page.evaluate(() => window.harnessSpeech?.wasPackAskedForInClick), true, 'the click that switches gestures on asks for the speech pack');
    await selectStart(page);
    await raisePalm(page, MODEL_TIMEOUT_MS);
    assert.ok(firstHandModelDownload.brokenServes() > 0, 'the first hand model download arrives broken');
    await firstHandModelDownload.stop();
    await page.screenshot({ path: `${shotPrefix}-1-hand-on.png` });
    await lowerHand(page);
    await page.locator(`${CAMERA_LIGHT}[data-outline-state="pressed"][aria-pressed="true"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
    await page.screenshot({ path: `${shotPrefix}-1-camera-light.png` });
    await verifyCameraChoice(page);
    await selectStart(page);
    await verifyRecordedHands();
    await verifyCameraView(page, shotPrefix);
    await verifySteadyRail(page);

    await verifyFlicks(page, firstId, secondId, shotPrefix);

    await verifyDialogBlocks(page);

    await verifyWaves(page, shotPrefix);
    await verifyWheel(page, shotPrefix);
    await verifyGrab(page, shotPrefix);
    await verifyTwoHands(page, shotPrefix);
    await verifyLongReach(page, shotPrefix);
    await verifyDictation(page, shotPrefix, requestUrls);

    assert.ok((await trackStates(page)).includes('live'), 'the camera is live while the setting is on');
    await page.locator(CAMERA_LIGHT).click();
    await page.waitForFunction(() => window.harnessCamera?.tracks.every((track) => track.readyState === 'ended'), undefined, { timeout: STEP_TIMEOUT_MS });
    await page.locator(BAR).waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS });
    await page.locator(`${CAMERA_LIGHT}[aria-pressed="false"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
    await openCameraSettings(page);
    assert.equal(await page.locator(`${SETTING} input[role="switch"]`).isChecked(), false, 'the hand icon switched the setting off');
    await page.locator(CAMERA_LIGHT).click();
    await page.locator(`${SETTING} input[role="switch"]:checked`).waitFor({ timeout: STEP_TIMEOUT_MS });
    await page.locator(`${CAMERA_LIGHT}[aria-pressed="true"]`).waitFor({ timeout: STEP_TIMEOUT_MS });
    await page.locator(CAMERA_LIGHT).click();
    await page.locator(`${SETTING} input[role="switch"]:not(:checked)`).waitFor({ timeout: STEP_TIMEOUT_MS });
    await page.waitForFunction(() => window.harnessCamera?.tracks.every((track) => track.readyState === 'ended'), undefined, { timeout: STEP_TIMEOUT_MS });
    const dashboardOrigin = new URL(page.url()).origin;
    const strayUrls = requestUrls.filter((url) => /^(?:https?|wss?):/.test(url) && new URL(url).host !== new URL(dashboardOrigin).host);
    assert.deepEqual(strayUrls, [], 'no request leaves the dashboard origin');
    await page.evaluate(() => { location.hash = '#settings/browser-shortcuts'; });
    const guideRow = page.locator('.shortcut-label', { hasText: 'Next needing you' });
    await guideRow.scrollIntoViewIfNeeded({ timeout: STEP_TIMEOUT_MS });
    await page.screenshot({ path: `${shotPrefix}-16-help-gestures.png` });
    await verifyCameraChoiceAfterReload(page, shotPrefix);
    return { ok: true, detail: 'help lists every gesture, off by default with no model loaded, a hand model that fails to start is downloaded again and starts, palm arms, point right matches the shortcut and fires once per hold, dialog blocks, a wrist wave approves or denies only the command it started on, letting go of an answer on the wheel sends it once and dragging off cancels, a spoken answer closes the question and is sent, a pinch grabs the list and letting go opens the highlighted session, one grab reaches the end of 20 sessions, a one frame jump moves nothing, a missing speech pack downloads from the bar, a phone hand types and sends one line into the session open at that moment, listening survives a pause, a hidden tab types without sending, words a session cannot take wait for one that can, a session asking is never typed into, the hand icon stays and switches gestures off, ending every track, and back on, no request leaves the origin' };
  } catch (error) {
    await page.screenshot({ path: `${shotPrefix}-failed.png` });
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    page.context().off('request', recordRequest);
  }
}
