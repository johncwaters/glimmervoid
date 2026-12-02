import assert from 'node:assert/strict';
import type { ConsoleMessage, Locator, Page } from 'playwright-core';
import type { ControlFaultController } from './continuity.ts';

const STEP_TIMEOUT_MS = 10_000;
const MOTION_SETTLE_MS = 800;
const INGEST_URL = '/state/ingest.ts';
const THEME_URL = '/theme.ts';
const LIGHT_THEME_ID = 'glimmer-light';
const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_IN_OUT_FLIGHT = 'cubic-bezier(0.5, 0, 0.2, 1)';
const WAITING_NAME = 'harness-attention-waiting-marker';
const FINISHED_NAME = 'harness-attention-finished-marker';
const FAILED_NAME = 'harness-attention-failed-marker';
const CROWD_NAME = 'harness-attention-crowd-marker';
const QUESTION_MARKER = 'harness-attention-question-marker';
const ANSWER_MARKER = 'harness-attention-answer-marker';
const RULE_MARKER = 'harness-attention-rule-marker';
const TYPING_MARKER = 'harness-attention-typing-marker';
const WAITING_ID = 'harness-attention-waiting';
const FINISHED_ID = 'harness-attention-finished';
const FAILED_ID = 'harness-attention-failed';
const CROWD_IDS = Array.from({ length: 12 }, (_, index) => `harness-attention-crowd-${String(index).padStart(2, '0')}`);
const TYPING_FIELD_ID = 'harness-attention-typing';
const ANSWERS_LABEL = 'Answers';
const MARKERS = [WAITING_NAME, FINISHED_NAME, FAILED_NAME, CROWD_NAME, QUESTION_MARKER, ANSWER_MARKER, RULE_MARKER, TYPING_MARKER];
const KEYBOARD_REACHABLE = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
const MAIN_MOTION_SIGNATURES = new Set([
  `opacity,transform|${EASE_OUT_EXPO}|{"duration":200}`,
  `opacity,transform|${EASE_OUT_EXPO}|{"duration":200,"fill":"forwards"}`,
  `transform|${EASE_OUT_EXPO}|{"delay":"stagger","duration":300,"fill":"backwards"}`,
  `filter,transform|${EASE_OUT_EXPO}|{"duration":360}`,
  `opacity,transform||{"duration":420,"easing":"${EASE_IN_OUT_FLIGHT}","fill":"forwards"}`,
  'opacity||{"duration":200,"fill":"forwards"}',
  `opacity|${EASE_OUT_EXPO}|{"duration":260,"pseudoElement":"::after"}`,
  `transform|${EASE_OUT_EXPO}|{"duration":260}`,
  `transform|${EASE_OUT_EXPO}|{"duration":260,"pseudoElement":"::after"}`,
  'opacity||{"duration":200}',
  `opacity||{"duration":360,"easing":"${EASE_OUT_EXPO}"}`,
]);

interface AttentionCheckResult {
  ok: boolean;
  detail: string;
}

interface AttentionOptions {
  page: Page;
  faults: ControlFaultController;
  shotPrefix: string;
}

interface RecordedMotion {
  role: string;
  signature: string;
}

interface SessionSeed {
  id: string;
  name: string;
  state: string;
  unseenOutcome: 'finished' | 'failed' | null;
}

function withoutMarkers(text: string): string {
  return MARKERS.reduce((scrubbed, marker) => scrubbed.split(marker).join('[marker]'), text);
}

async function showTheme(page: Page, themeId: string | null): Promise<string | null> {
  return page.evaluate(async ({ themeUrl, nextThemeId }) => {
    const theme = await import(themeUrl);
    const shownThemeId = theme.currentThemeColors().id;
    if (nextThemeId !== null) theme.applyTheme(nextThemeId);
    return shownThemeId;
  }, { themeUrl: THEME_URL, nextThemeId: themeId });
}

async function shootBothSchemes(page: Page, pathStem: string): Promise<void> {
  await page.screenshot({ path: `${pathStem}-dark.png` });
  const darkThemeId = await showTheme(page, LIGHT_THEME_ID);
  await page.screenshot({ path: `${pathStem}-light.png` });
  await showTheme(page, darkThemeId);
}

async function ingest(page: Page, messages: readonly Record<string, unknown>[]): Promise<void> {
  await page.evaluate(async ({ ingestUrl, frames }) => {
    const ingestModule = await import(ingestUrl);
    for (const frame of frames) ingestModule.ingestControlMessage(frame);
  }, { ingestUrl: INGEST_URL, frames: messages });
}

function addedFrames({ id, name, state, unseenOutcome }: SessionSeed): Record<string, unknown>[] {
  const now = Date.now();
  const added = { type: 'session-added', id, session: name, state, path: '/harness/attention', agent: 'claude-code', agentDrawsAlternateScreen: false, hasTerminal: false, stateSince: now, taskTitle: null, taskTitleIsCustom: false, linkedPrs: [], attentionOwner: 'operator', parent: null, skipPerms: false, worktree: false };
  return [added, { type: 'session-status', id, session: name, timestamp: now, unseenOutcome }];
}

function outcomeFrame(id: string, name: string, unseenOutcome: 'finished' | 'failed' | null): Record<string, unknown> {
  return { type: 'session-status', id, session: name, timestamp: Date.now(), unseenOutcome };
}

async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(MOTION_SETTLE_MS);
}

async function startRecording(page: Page, rootSelector: string): Promise<void> {
  await page.evaluate(({ root, stagger }) => {
    const motions: { role: string; signature: string }[] = [];
    const animate = Element.prototype.animate;
    const roleOf = (element: Element): string => {
      if (element.classList.contains('attention-tile-ghost')) return 'ghost';
      if (!element.closest(`${root} .attention-banner`)) return '';
      if (element.hasAttribute('data-leaving')) return 'leaving';
      if (element.classList.contains('attention-tile')) return 'tile';
      if (element.classList.contains('attention-banner')) return 'banner';
      return 'keycap';
    };
    Element.prototype.animate = function recordedAnimate(this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null, options?: number | KeyframeAnimationOptions) {
      const role = roleOf(this);
      if (role && Array.isArray(frames) && typeof options === 'object') {
        const properties = [...new Set(frames.flatMap((frame) => Object.keys(frame).filter((key) => key !== 'offset' && key !== 'easing')))].sort().join(',');
        const easings = [...new Set(frames.map((frame) => frame.easing).filter(Boolean))].sort().join(',');
        const timing: Record<string, unknown> = { ...options };
        if (typeof timing.delay === 'number') timing.delay = timing.delay % stagger === 0 ? 'stagger' : timing.delay;
        const orderedTiming = Object.fromEntries(Object.entries(timing).sort(([first], [second]) => first.localeCompare(second)));
        motions.push({ role, signature: `${properties}|${easings}|${JSON.stringify(orderedTiming)}` });
      }
      return animate.call(this, frames, options);
    };
    const shifts: string[] = [];
    const shiftObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node | null }[] })[]) {
        if (entry.hadRecentInput || entry.value === 0) continue;
        const movedNodes = (entry.sources ?? []).map(({ node }) => (node instanceof Element ? node.className || node.tagName : 'text'));
        shifts.push(`${entry.value.toFixed(4)} ${movedNodes.join(' ')}`);
      }
    });
    shiftObserver.observe({ type: 'layout-shift' });
    Reflect.set(window, '__attentionMotions', motions);
    Reflect.set(window, '__attentionShifts', shifts);
    Reflect.set(window, '__attentionStopRecording', () => {
      Element.prototype.animate = animate;
      shiftObserver.disconnect();
    });
  }, { root: rootSelector, stagger: 28 });
}

async function stopRecording(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stop = Reflect.get(window, '__attentionStopRecording') as (() => void) | undefined;
    stop?.();
  });
}

async function takeMotions(page: Page): Promise<RecordedMotion[]> {
  return page.evaluate(() => {
    const motions = Reflect.get(window, '__attentionMotions') as RecordedMotion[];
    return motions.splice(0, motions.length);
  });
}

async function takeShifts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const recorded = Reflect.get(window, '__attentionShifts') as string[];
    return recorded.splice(0, recorded.length);
  });
}

async function expectNoShift(page: Page, stage: string): Promise<void> {
  assert.deepEqual(await takeShifts(page), [], `${stage}: attention items push nothing on the page`);
}

function expectMainMotion(motions: readonly RecordedMotion[], stage: string): void {
  const strangers = motions.filter(({ signature }) => !MAIN_MOTION_SIGNATURES.has(signature));
  assert.deepEqual(strangers, [], `${stage}: every attention animation uses main's properties, durations and easing`);
}

async function tileIds(banner: Locator): Promise<string[]> {
  return banner.locator('.attention-banner-chips > .attention-tile:not([data-leaving])').evaluateAll((tiles) => tiles.map((tile) => (tile as HTMLElement).dataset.id ?? ''));
}

async function waitForTiles(banner: Locator, expected: readonly string[], stage: string): Promise<void> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let shown = await tileIds(banner);
  while (Date.now() < deadline && JSON.stringify(shown) !== JSON.stringify(expected)) {
    await banner.page().waitForTimeout(50);
    shown = await tileIds(banner);
  }
  assert.deepEqual(shown, expected, `${stage}: the tiles shown, head first`);
}

async function leavingCount(banner: Locator): Promise<number> {
  return banner.locator('.attention-banner-chips > [data-leaving]').count();
}

async function expectTypingKept(page: Page, stage: string): Promise<void> {
  const typing = await page.evaluate((fieldId) => {
    const field = document.getElementById(fieldId);
    return { isFocused: document.activeElement === field, value: field instanceof HTMLInputElement ? field.value : '' };
  }, TYPING_FIELD_ID);
  assert.equal(typing.isFocused, true, `${stage}: the typing field keeps focus while attention items arrive`);
  assert.equal(typing.value === TYPING_MARKER, true, `${stage}: the typing field keeps its text`);
}

async function keyboardReachable(container: Locator): Promise<string[]> {
  return container.evaluate((root, selector) => [...root.querySelectorAll<HTMLElement>(selector)]
    .filter((element) => !element.closest('[hidden]') && element.tabIndex >= 0)
    .map((element) => element.className.split(' ').find((name) => name.startsWith('attention-')) ?? element.tagName), KEYBOARD_REACHABLE);
}

async function answersLabel(ledger: Locator): Promise<string> {
  return ((await ledger.locator('.attention-ledger-answers').textContent()) ?? '').trim();
}

async function verifyArrivals(page: Page, banner: Locator, shotPrefix: string): Promise<void> {
  await page.evaluate((fieldId) => {
    const field = document.createElement('input');
    field.id = fieldId;
    field.setAttribute('aria-label', 'harness typing field');
    field.style.cssText = 'position:fixed;left:0;bottom:0;width:120px;opacity:0.01;z-index:2147483647';
    document.body.append(field);
    field.focus();
  }, TYPING_FIELD_ID);
  await page.keyboard.type(TYPING_MARKER);
  await ingest(page, addedFrames({ id: WAITING_ID, name: WAITING_NAME, state: 'WAITING', unseenOutcome: null }));
  await waitForTiles(banner, [WAITING_ID], 'one waiting session');
  await expectTypingKept(page, 'after a waiting session arrives');
  await ingest(page, addedFrames({ id: FINISHED_ID, name: FINISHED_NAME, state: 'IDLE', unseenOutcome: 'finished' }));
  await waitForTiles(banner, [WAITING_ID, FINISHED_ID], 'a finished session joins');
  await expectTypingKept(page, 'after a finished session arrives');
  await ingest(page, addedFrames({ id: FAILED_ID, name: FAILED_NAME, state: 'IDLE', unseenOutcome: 'failed' }));
  await waitForTiles(banner, [FAILED_ID, WAITING_ID, FINISHED_ID], 'a failed session takes the head');
  await expectTypingKept(page, 'after a failed session arrives');
  await settle(page);
  assert.equal(await banner.locator('.attention-tile[data-head]').getAttribute('data-id'), FAILED_ID, 'the failed tile is the head');
  assert.equal(await banner.getAttribute('data-head-kind'), 'failed', 'the banner names the head kind');
  assert.equal(await banner.locator(`.attention-tile[data-id="${WAITING_ID}"]`).getAttribute('aria-label'), `${WAITING_NAME}, needs you`, 'a tile names its session and need');
  const motions = await takeMotions(page);
  assert.ok(motions.some(({ role }) => role === 'tile'), 'arriving tiles animate in');
  expectMainMotion(motions, 'arrivals');
  await expectNoShift(page, 'arrivals');
  await page.evaluate((fieldId) => document.getElementById(fieldId)?.remove(), TYPING_FIELD_ID);
  await shootBothSchemes(page, `${shotPrefix}-tiles`);
}

async function verifyTether(page: Page, banner: Locator, rowSelector: (id: string) => string): Promise<void> {
  await banner.locator(`.attention-tile[data-id="${WAITING_ID}"]`).hover();
  await page.waitForFunction((selector) => document.querySelector(selector)?.hasAttribute('data-tethered') === true, rowSelector(WAITING_ID), { timeout: STEP_TIMEOUT_MS });
  assert.equal(await banner.locator(`.attention-tile[data-id="${WAITING_ID}"]`).getAttribute('data-tethered'), '', 'the hovered tile is tethered');
  await page.mouse.move(1, 1);
  await page.waitForFunction((selector) => document.querySelector(selector)?.hasAttribute('data-tethered') === false, rowSelector(WAITING_ID), { timeout: STEP_TIMEOUT_MS });
  assert.equal(await banner.locator('.attention-tile[data-tethered]').count(), 0, 'leaving the tile drops the tether');
}

async function verifyOverflow(page: Page, banner: Locator, shotPrefix: string): Promise<void> {
  await ingest(page, CROWD_IDS.flatMap((id, index) => addedFrames({ id, name: `${CROWD_NAME}-${index}`, state: 'WAITING', unseenOutcome: null })));
  await settle(page);
  const shownCount = (await tileIds(banner)).length;
  const hiddenCount = CROWD_IDS.length + 3 - shownCount;
  assert.ok(hiddenCount > 0, `a crowd of sessions overflows the line (${shownCount} shown)`);
  const overflow = banner.locator('.attention-tile-overflow');
  assert.equal(await overflow.isVisible(), true, 'the overflow count shows');
  assert.equal(((await overflow.textContent()) ?? '').trim(), `+${hiddenCount}`, 'the overflow counts the tiles left out');
  await shootBothSchemes(page, `${shotPrefix}-overflow`);
  await ingest(page, CROWD_IDS.map((id, index) => ({ type: 'session-removed', id, session: `${CROWD_NAME}-${index}` })));
  await waitForTiles(banner, [FAILED_ID, WAITING_ID, FINISHED_ID], 'the crowd leaves');
  await settle(page);
  assert.equal(await overflow.isVisible(), false, 'the overflow count hides again');
  assert.equal(await leavingCount(banner), 0, 'no leaving tile remains after the crowd leaves');
  expectMainMotion(await takeMotions(page), 'overflow');
  await takeShifts(page);
}

async function verifyLeaveAndPromote(page: Page, banner: Locator): Promise<void> {
  await ingest(page, [outcomeFrame(FAILED_ID, FAILED_NAME, null)]);
  await waitForTiles(banner, [WAITING_ID, FINISHED_ID], 'the failed session is seen');
  await settle(page);
  assert.equal(await leavingCount(banner), 0, 'the leaving tile is gone once its animation ends');
  assert.equal(await banner.locator('.attention-tile[data-head]').getAttribute('data-id'), WAITING_ID, 'the waiting tile is promoted to the head');
  const motions = await takeMotions(page);
  assert.ok(motions.some(({ role }) => role === 'leaving'), 'the leaving tile animates');
  assert.ok(motions.some(({ role, signature }) => role === 'tile' && signature.startsWith('filter,transform')), 'the promoted tile animates');
  expectMainMotion(motions, 'leave and promote');
  await expectNoShift(page, 'leave and promote');
}

async function verifyReducedMotion(page: Page, banner: Locator): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    await ingest(page, [outcomeFrame(FAILED_ID, FAILED_NAME, 'failed')]);
    await waitForTiles(banner, [FAILED_ID, WAITING_ID, FINISHED_ID], 'reduced motion: the failed session returns');
    await settle(page);
    await ingest(page, [outcomeFrame(FAILED_ID, FAILED_NAME, null)]);
    await waitForTiles(banner, [WAITING_ID, FINISHED_ID], 'reduced motion: the failed session is seen');
    await settle(page);
    assert.equal(await leavingCount(banner), 0, 'reduced motion: the leaving tile is gone once it fades');
    const motions = await takeMotions(page);
    assert.ok(motions.every(({ signature }) => !signature.includes('transform')), 'reduced motion moves nothing');
    assert.ok(motions.some(({ role, signature }) => role === 'leaving' && signature === 'opacity||{"duration":200,"fill":"forwards"}'), 'reduced motion: the leaving tile fades over 200 ms, as on main');
    expectMainMotion(motions, 'reduced motion');
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
}

async function reducedMotionPreference(page: Page): Promise<'reduce' | 'no-preference'> {
  const isReduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  return isReduced ? 'reduce' : 'no-preference';
}

async function verifyKeyboardJump(page: Page, banner: Locator): Promise<void> {
  assert.deepEqual(await keyboardReachable(banner), ['attention-banner-jump-row'], 'the banner has one keyboard stop, the jump row, as on main');
  await banner.locator('.attention-banner-jump-row').focus();
  await page.keyboard.press('Enter');
  await settle(page);
  const motions = await takeMotions(page);
  assert.ok(motions.some(({ role }) => role === 'banner'), 'Enter on the jump row presses the banner');
  assert.ok(motions.some(({ role }) => role === 'ghost'), 'Enter on the jump row sends the head tile to its row');
  assert.equal(await page.locator('.attention-tile-ghost').count(), 0, 'the flying tile is gone once it lands');
  expectMainMotion(motions, 'keyboard jump');
}

async function verifyLedger(page: Page, faults: ControlFaultController, ledger: Locator, shotPrefix: string): Promise<void> {
  faults.stubRequestReply('manager-seen', (frame, nextSeq) => ({ reply: { type: 'session-action-result', id: frame.id, ok: true, error: null, appliedSeq: nextSeq } }));
  await takeShifts(page);
  const decision = { kind: 'question-manager', seq: 1, ts: Date.now(), outcome: 'answered', by: 'rule', rule: RULE_MARKER, answers: { [QUESTION_MARKER]: ANSWER_MARKER } };
  await ingest(page, [{ type: 'session-manager-decision', id: FINISHED_ID, decision }]);
  await ledger.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await settle(page);
  const bannerShifts = (await takeShifts(page)).filter((shift) => shift.includes('attention-banner') || shift.includes('attention-tile'));
  assert.deepEqual(bannerShifts, [], 'an answer arrives: the banner does not move');
  const answers = ledger.locator('.attention-ledger-answers');
  assert.equal(((await ledger.locator('.attention-ledger-count').textContent()) ?? '').trim(), '1 answered for you', 'the ledger counts the answer');
  assert.equal(await answers.getAttribute('aria-expanded'), 'false', 'the answers start folded');
  assert.equal(await answersLabel(ledger), ANSWERS_LABEL, 'folded: the button keeps its label');
  assert.deepEqual(await keyboardReachable(ledger), ['attention-ledger-answers'], 'folded: the ledger has one keyboard stop, as on main');
  await answers.focus();
  await page.keyboard.press('Enter');
  const item = ledger.locator('.attention-ledger-item');
  await item.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.equal(await answers.getAttribute('aria-expanded'), 'true', 'the answers open');
  assert.equal(await answersLabel(ledger), ANSWERS_LABEL, 'open: the button keeps its label');
  assert.equal(((await item.textContent()) ?? '').trim(), `${FINISHED_NAME}: Answered ${QUESTION_MARKER}: ${ANSWER_MARKER} (${RULE_MARKER})`, 'the answer names its session, question, answer and rule');
  assert.deepEqual(await keyboardReachable(ledger), ['attention-ledger-answers', 'attention-ledger-item'], 'open: the answers button and each answer are keyboard stops, as on main');
  await shootBothSchemes(page, `${shotPrefix}-ledger`);
  await item.focus();
  await page.keyboard.press('Enter');
  await ledger.waitFor({ state: 'hidden', timeout: STEP_TIMEOUT_MS });
  assert.equal(await answers.getAttribute('aria-expanded'), 'false', 'opening an answer folds the list');
  assert.equal(await answersLabel(ledger), ANSWERS_LABEL, 'after opening an answer: the button keeps its label');
}

async function showBoard(page: Page, isPhone: boolean): Promise<void> {
  if (!isPhone) return;
  await page.locator('.phone-nav > .phone-nav-item[data-screen="board"]').click();
  await settle(page);
}

export async function verifyAttention(options: AttentionOptions): Promise<AttentionCheckResult> {
  const { page, faults, shotPrefix } = options;
  const consoleLines: string[] = [];
  const onConsole = (message: ConsoleMessage): void => { consoleLines.push(message.text()); };
  const onPageError = (error: Error): void => { consoleLines.push(error.message); };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  const isPhone = await page.evaluate(() => document.documentElement.dataset.layout === 'phone');
  const rootSelector = isPhone ? '.phone-board' : '#focus-rail';
  const banner = page.locator(`${rootSelector} .attention-banner`);
  const ledger = page.locator(`${rootSelector} .attention-ledger`);
  const rowSelector = (id: string) => `${rootSelector} .session-row[data-id="${id}"]`;
  const startingMotion = await reducedMotionPreference(page);
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await showBoard(page, isPhone);
    await banner.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await startRecording(page, rootSelector);
    await verifyArrivals(page, banner, shotPrefix);
    await verifyTether(page, banner, rowSelector);
    await verifyOverflow(page, banner, shotPrefix);
    await verifyLeaveAndPromote(page, banner);
    await verifyReducedMotion(page, banner);
    await verifyKeyboardJump(page, banner);
    await showBoard(page, isPhone);
    await verifyLedger(page, faults, ledger, shotPrefix);
    const logged = MARKERS.filter((marker) => consoleLines.some((line) => line.includes(marker)));
    assert.deepEqual(logged.length, 0, `no attention marker reaches the console log the harness keeps (${logged.length} found)`);
    return { ok: true, detail: 'arrivals keep typing focus, tiles enter and head by kind, tether, overflow, leaving tile gone, promote, reduced motion fades only, keyboard jump flies, ledger opens and opens a session, main motion kept' };
  } catch (error) {
    return { ok: false, detail: withoutMarkers(error instanceof Error ? error.message : String(error)) };
  } finally {
    await stopRecording(page);
    await page.emulateMedia({ reducedMotion: startingMotion });
    await ingest(page, [WAITING_ID, FINISHED_ID, FAILED_ID, ...CROWD_IDS].map((id) => ({ type: 'session-removed', id, session: 'harness' })));
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    faults.clearStubbedReplies();
  }
}
