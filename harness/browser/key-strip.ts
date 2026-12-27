import assert from 'node:assert/strict';
import type { CDPSession, Page } from 'playwright-core';
import { STATES } from '../../shared/states.ts';
import { parseStatusRow, WIDE_ROW_LEAD, WIDE_ROW_NUMBER, WIDE_ROW_TARGET } from './frame-core.ts';
import { TIP_NOTICE, assertNothingMovesWhile, dismissOrdinaryNotice, dismissTipNotice, showOrdinaryNotice, showTipNotice, showTipNoticeUnseen, steadyBoxesOf, tipSeenCountOf } from './notice-helpers.ts';
import { heightWithKeyboardUp, VIEWPORTS } from './cases-core.ts';
import { PHONE_MAX_WIDTH_PX } from '../../public/form-factor-core.ts';
import { CARD_REGISTRY_URL, readGrid } from './probe.ts';

const CONTEXT_TIMEOUT_MS = 10_000;

const keyStrip = '.phone-key-strip';
const starNotice = '#star-notice';
const ARROW_RIGHT_BYTES = '\x1b[C';
const ARROW_UP_BYTES = '\x1b[A';
const ARROW_LEFT_BYTES = '\x1b[D';
const SLIDE_REPEAT_WAIT_MS = 600;
const WOBBLE_MS = 900;
const SLOWEST_SLIDE_MAX_ARROWS = 5;
const HOLD_LONG_ENOUGH_TO_REPEAT_MS = 700;
const QUIET_AFTER_RELEASE_MS = 1000;
const GRID_SETTLE_HOLD_MS = 600;
const TERMINAL_STEADY_SELECTORS = ['.phone-terminal-bar', '.phone-card-slot', keyStrip, '.phone-keys'];
const WORKING_STATES: string[] = [STATES.INITIALIZING, STATES.STARTING, STATES.RUNNING];
const ROW_KEY_IDS = ['esc', 'more', 'left', 'up', 'down', 'right', 'enter', 'attach', 'keyboard'];
const PHONE_LANDSCAPE = { width: 740, height: 360 };

declare global {
  interface Window { sentTerminalInputs?: string[]; countedPhoneKeys?: string[]; terminalDataSocket?: WebSocket }
}

export const terminalTextarea = '.phone-card-slot .xterm-helper-textarea';

export async function recordTerminalInputs(page: Page) {
  await page.evaluate(() => {
    const isAlreadyRecording = window.sentTerminalInputs !== undefined;
    window.sentTerminalInputs = [];
    window.countedPhoneKeys = [];
    if (isAlreadyRecording) return;
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function recordInput(this: WebSocket, frame) {
      if (typeof frame === 'string' && frame.includes('"type":"input"')) {
        window.terminalDataSocket = this;
        window.sentTerminalInputs?.push(JSON.parse(frame).data);
      }
      if (typeof frame === 'string' && frame.includes('"phone-keys"')) window.countedPhoneKeys?.push(JSON.parse(frame).properties.action);
      return originalSend.call(this, frame);
    };
  });
}

export async function sentInputs(page: Page) {
  return page.evaluate(() => window.sentTerminalInputs ?? []);
}

async function centerOf(page: Page, selector: string) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box, `${selector} is on screen`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function waitForTurn(page: Page, turn: 'working' | 'ready') {
  await page.waitForFunction(({ workingStates, isWorkingExpected }) => {
    const state = document.querySelector<HTMLElement>('.phone-terminal-bar')?.dataset.state;
    return state !== undefined && workingStates.includes(state) === isWorkingExpected;
  }, { workingStates: WORKING_STATES, isWorkingExpected: turn === 'working' }, { timeout: CONTEXT_TIMEOUT_MS });
}

async function toggleMoreSheet(page: Page, isOpen: boolean) {
  await page.locator('.phone-key-more').click();
  await page.locator('.phone-key-more-sheet').waitFor({ state: isOpen ? 'visible' : 'hidden' });
}
const isMoreKeyLit = (page: Page) => page.locator('.phone-key-more').getAttribute('data-modifier-held').then((value) => value !== null);
const rowKeyIds = (page: Page) => page.locator(`${keyStrip} > [data-key]`).evaluateAll((keys) => keys.map((key) => (key as HTMLElement).dataset.key));
async function assertRowFitsWithoutScroll(page: Page) {
  assert.equal(await page.locator(keyStrip).evaluate((row) => row.scrollWidth - row.clientWidth), 0, 'the key strip fits its row without scrolling');
}

async function assertElementsDoNotOverlap(page: Page, firstSelector: string, secondSelector: string, description: string) {
  const firstBox = await page.locator(firstSelector).boundingBox();
  const secondBox = await page.locator(secondSelector).boundingBox();
  assert.ok(firstBox, `${firstSelector} is on screen`);
  assert.ok(secondBox, `${secondSelector} is on screen`);
  const isClear = firstBox.x + firstBox.width <= secondBox.x
    || secondBox.x + secondBox.width <= firstBox.x
    || firstBox.y + firstBox.height <= secondBox.y
    || secondBox.y + secondBox.height <= firstBox.y;
  assert.ok(isClear, `${description} (${JSON.stringify(firstBox)} vs ${JSON.stringify(secondBox)})`);
}

interface ShownGrid { proposedCols: number | null; proposedRows: number | null; termRows: number | null; ptyCols: number | null; ptyRows: number | null; dataGrid: string | null; statusRows: number | null }

async function waitForShownGrid(page: Page, isReady: (grid: ShownGrid) => boolean, cardSelector = '.phone-card-slot .session-card'): Promise<ShownGrid> {
  const deadline = Date.now() + CONTEXT_TIMEOUT_MS;
  let grid = await readShownGrid(page, cardSelector);
  while (!isReady(grid)) {
    assert.ok(Date.now() < deadline, `the shown terminal grid settles (${JSON.stringify(grid)})`);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    grid = await readShownGrid(page, cardSelector);
  }
  return grid;
}

function waitForSettledShownGrid(page: Page, cardSelector = '.phone-card-slot .session-card'): Promise<ShownGrid> {
  return waitForShownGrid(page, (grid) => grid.dataGrid === 'exact' && grid.proposedCols !== null && grid.proposedCols === grid.ptyCols && grid.proposedRows !== null && grid.proposedRows === grid.termRows && grid.termRows === grid.ptyRows && grid.ptyRows === grid.statusRows, cardSelector);
}

async function readShownGrid(page: Page, cardSelector = '.phone-card-slot .session-card'): Promise<ShownGrid> {
  const sessionId = await page.locator(cardSelector).first().getAttribute('data-id') ?? '';
  const reading = await page.evaluate(readGrid, { sessionId, registryUrl: CARD_REGISTRY_URL });
  if (!reading) return { proposedCols: null, proposedRows: null, termRows: null, ptyCols: null, ptyRows: null, dataGrid: null, statusRows: null };
  const statusRow = reading.lines.map(parseStatusRow).filter((row) => row !== null).at(-1) ?? null;
  return { proposedCols: reading.proposedCols, proposedRows: reading.proposedRows, termRows: reading.rows, ptyCols: reading.ptySize?.cols ?? null, ptyRows: reading.ptySize?.rows ?? null, dataGrid: reading.dataGrid, statusRows: statusRow?.rows ?? null };
}

async function assertPtyGridSteady(page: Page, cardSelector: string, expected: ShownGrid, message: string): Promise<void> {
  await page.evaluate((holdMs) => new Promise<void>((resolve) => {
    let firstFrameMs: number | null = null;
    const onFrame = (frameMs: number) => {
      if (firstFrameMs === null) firstFrameMs = frameMs;
      if (frameMs - firstFrameMs >= holdMs) { resolve(); return; }
      requestAnimationFrame(onFrame);
    };
    requestAnimationFrame(onFrame);
  }), GRID_SETTLE_HOLD_MS);
  const current = await readShownGrid(page, cardSelector);
  assert.deepEqual({ cols: current.ptyCols, rows: current.ptyRows, dataGrid: current.dataGrid }, { cols: expected.ptyCols, rows: expected.ptyRows, dataGrid: 'exact' }, message);
}

async function modifierState(page: Page, slotId: string) {
  const modifier = page.locator(`[data-key="${slotId}"]`).first();
  return { isPressed: await modifier.getAttribute('aria-pressed') === 'true', isLocked: await modifier.getAttribute('data-locked') !== null };
}

export async function verifyKeyStripContexts(page: Page, typeCommand: (command: string) => Promise<void>, shotPrefix: string): Promise<string> {
  await verifyPhoneNoticesMoveNothing(page);
  await typeCommand('work');
  await waitForTurn(page, 'working');
  assert.deepEqual(await rowKeyIds(page), ROW_KEY_IDS, 'Ctrl, Tab and Shift+Tab stay off the row while the agent works');
  await assertRowFitsWithoutScroll(page);

  await typeCommand('stop');
  await waitForTurn(page, 'ready');
  assert.deepEqual(await rowKeyIds(page), ROW_KEY_IDS, 'a ready agent shows the same row');
  await assertRowFitsWithoutScroll(page);

  await waitForSettledShownGrid(page);

  await recordTerminalInputs(page);
  await typeCommand('');
  const touch = await page.context().newCDPSession(page);
  const rightArrow = await centerOf(page, `${keyStrip} [data-key="right"]`);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [rightArrow] });
  for (let step = 1; step <= 10; step += 1) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: rightArrow.x - step * 20, y: rightArrow.y }] });
  }
  await page.waitForTimeout(SLIDE_REPEAT_WAIT_MS);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const inputsFromSlide = await sentInputs(page);
  assert.equal(inputsFromSlide.filter((input) => input === ARROW_RIGHT_BYTES).length, 0, 'a slide goes where the finger goes, not where the pressed arrow points');
  const leftArrowsFromSlide = inputsFromSlide.filter((input) => input === ARROW_LEFT_BYTES).length;
  assert.ok(leftArrowsFromSlide > 1, `a held slide keeps sending its arrow (${leftArrowsFromSlide})`);
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  assert.equal((await sentInputs(page)).filter((input) => input === ARROW_LEFT_BYTES).length, leftArrowsFromSlide, 'a slide stops when the finger lifts');

  const countArrowsFromWobble = async (firstOffset: ScreenPoint, secondOffset: ScreenPoint) => {
    const inputsBefore = (await sentInputs(page)).length;
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [rightArrow] });
    const wobbleEndsAtMs = Date.now() + WOBBLE_MS;
    for (let move = 0; Date.now() < wobbleEndsAtMs; move++) {
      const offset = move % 2 === 0 ? firstOffset : secondOffset;
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: rightArrow.x + offset.x, y: rightArrow.y + offset.y }] });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return (await sentInputs(page)).length - inputsBefore;
  };
  const arrowsAtStartEdge = await countArrowsFromWobble({ x: -25, y: 0 }, { x: -22, y: 0 });
  const arrowsOnDiagonal = await countArrowsFromWobble({ x: -40, y: -38 }, { x: -40, y: -42 });
  const arrowsAtSpeedEdge = await countArrowsFromWobble({ x: -66, y: 0 }, { x: -62, y: 0 });
  assert.ok(arrowsAtStartEdge <= SLOWEST_SLIDE_MAX_ARROWS && arrowsOnDiagonal <= SLOWEST_SLIDE_MAX_ARROWS, `a trembling finger does not flood arrows (${arrowsAtStartEdge} at the start edge, ${arrowsOnDiagonal} on the diagonal)`);
  assert.ok(arrowsAtSpeedEdge > 3, `a trembling finger at a speed edge keeps repeating (${arrowsAtSpeedEdge})`);
  await page.evaluate(() => { window.countedPhoneKeys = ['arrow-pad']; });

  const upArrow = await centerOf(page, `${keyStrip} [data-key="up"]`);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [upArrow] });
  await page.waitForTimeout(HOLD_LONG_ENOUGH_TO_REPEAT_MS);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const upArrowsAtRelease = (await sentInputs(page)).filter((input) => input === ARROW_UP_BYTES).length;
  assert.ok(upArrowsAtRelease > 1, 'holding an arrow repeats it');
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  const upArrowsAfterRelease = (await sentInputs(page)).filter((input) => input === ARROW_UP_BYTES).length;
  assert.ok(upArrowsAfterRelease <= upArrowsAtRelease, `the repeat stops when the finger lifts (${upArrowsAtRelease} at release, ${upArrowsAfterRelease} a second later)`);
  await page.locator(`${keyStrip} [data-key="left"]`).click();
  await toggleMoreSheet(page, true);
  await toggleMoreSheet(page, false);
  assert.deepEqual(await page.evaluate(() => window.countedPhoneKeys), ['arrow-pad', 'up', 'left', 'more', 'more'], 'each press counts once, a slide and a held arrow included');
  await typeCommand('');

  const terminalBoxesBeforeCard = await steadyBoxesOf(page, TERMINAL_STEADY_SELECTORS);
  await showTipNotice(page);
  assert.deepEqual(await steadyBoxesOf(page, TERMINAL_STEADY_SELECTORS), terminalBoxesBeforeCard, 'showing the star request moves nothing on the phone Terminal screen');
  await assertElementsDoNotOverlap(page, starNotice, keyStrip, 'the star request stays clear of the phone key strip');
  await assertElementsDoNotOverlap(page, starNotice, '.phone-keys', 'the star request stays clear of the phone keys');

  const moreSheet = page.locator('.phone-key-more-sheet');
  const control = moreSheet.locator('[data-key="ctrl"]');
  await toggleMoreSheet(page, true);
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: true, isLocked: false }, 'one tap holds Ctrl for the next key');
  await page.locator(`${keyStrip} [data-key="esc"]`).click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: false, isLocked: false }, 'sending a key releases a once-held Ctrl');
  await control.click();
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: true, isLocked: true }, 'a double tap locks Ctrl');
  await page.locator(`${keyStrip} [data-key="esc"]`).click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: true, isLocked: true }, 'a locked Ctrl survives a sent key');
  assert.equal(await isMoreKeyLit(page), false, 'the open sheet shows the held Ctrl itself');
  await toggleMoreSheet(page, false);
  assert.equal(await isMoreKeyLit(page), true, 'More is lit while a held Ctrl is out of sight');
  await toggleMoreSheet(page, true);
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: false, isLocked: false }, 'a tap unlocks Ctrl');
  await assertElementsDoNotOverlap(page, starNotice, '.phone-key-more-sheet', 'the star request stays clear of the phone More key sheet');
  await moreSheet.locator('[data-key="alt"]').click();
  assert.equal(await moreSheet.isVisible(), true, 'tapping Alt keeps the More sheet open');
  await moreSheet.locator('[data-key="pipe"]').click();
  await moreSheet.waitFor({ state: 'hidden' });
  assert.deepEqual(await modifierState(page, 'alt'), { isPressed: false, isLocked: false }, 'a sheet key consumes Alt and closes the sheet');
  await page.locator(starNotice).getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.locator(starNotice).waitFor({ state: 'hidden', timeout: CONTEXT_TIMEOUT_MS });
  assert.deepEqual(await steadyBoxesOf(page, TERMINAL_STEADY_SELECTORS), terminalBoxesBeforeCard, 'dismissing the star request moves nothing on the phone Terminal screen');
  const gridBeforeShots = await readShownGrid(page);
  assert.deepEqual([gridBeforeShots.statusRows, gridBeforeShots.termRows], [gridBeforeShots.ptyRows, gridBeforeShots.ptyRows], `the agent's screen is painted at the current grid before the shots (${JSON.stringify(gridBeforeShots)})`);
  await shootHeldControlAndMoreSheet(page, shotPrefix);

  return 'one row for working and ready, without Ctrl, Tab or Shift+Tab; a slide on an arrow sends arrows its way until the finger lifts; a held arrow repeats and stops on release; the star request is a notice that moves nothing; a notice, a tip and both lie over the top of Terminal and move nothing at every phone size; a tip waits unseen with the keyboard open and counts as seen once it closes; Ctrl once, locked and released from the More sheet, with More lit while it is held out of sight; the More sheet keeps Alt and closes on a key';
}

async function shootHeldControlAndMoreSheet(page: Page, shotPrefix: string) {
  const control = page.locator('.phone-key-more-sheet [data-key="ctrl"]');
  await toggleMoreSheet(page, true);
  await control.click();
  await toggleMoreSheet(page, false);
  await shootInEachTheme(page, `${shotPrefix}--ctrl-held`);
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  await toggleMoreSheet(page, true);
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: false, isLocked: false }, 'a second tap after a pause releases a once-held Ctrl');
  await shootInEachTheme(page, `${shotPrefix}--more-sheet`);
  await toggleMoreSheet(page, false);
}

async function shootInEachTheme(page: Page, shotPathPrefix: string) {
  const themeIdBefore = await applyThemeReturningPrevious(page, 'light');
  await page.screenshot({ path: `${shotPathPrefix}-light.png` });
  await applyThemeReturningPrevious(page, 'dark');
  await page.screenshot({ path: `${shotPathPrefix}-dark.png` });
  if (themeIdBefore !== null) await applyThemeReturningPrevious(page, themeIdBefore);
}

async function applyThemeReturningPrevious(page: Page, themeId: string): Promise<string | null> {
  return page.evaluate(async ({ themeModuleUrl, shownThemeId }) => {
    const themeModule = (await import(themeModuleUrl)) as { applyTheme: (themeId: string) => void; currentThemeColors: () => { id: string | null } };
    const previousThemeId = themeModule.currentThemeColors().id;
    themeModule.applyTheme(shownThemeId);
    return previousThemeId;
  }, { themeModuleUrl: '/theme.ts', shownThemeId: themeId });
}

const showTipAndOrdinaryNotice = async (page: Page) => { await showTipNotice(page); await showOrdinaryNotice(page); };
const dismissTipAndOrdinaryNotice = async (page: Page) => { await dismissOrdinaryNotice(page); await dismissTipNotice(page); };

async function assertNoticesMoveNothingOn(page: Page, steadySelectors: readonly string[], place: string) {
  await assertNothingMovesWhile(page, place, 'an ordinary notice', steadySelectors, () => showOrdinaryNotice(page), () => dismissOrdinaryNotice(page));
  await assertNothingMovesWhile(page, place, 'a tip notice', steadySelectors, () => showTipNotice(page), () => dismissTipNotice(page));
  await showTipAndOrdinaryNotice(page);
  const stackTop = await page.locator('.phone-notice-slot').evaluate((slot) => slot.getBoundingClientRect().top);
  assert.equal(stackTop, 0, `the phone notice stack lies over the very top on ${place}`);
  await dismissTipAndOrdinaryNotice(page);
}

async function assertNoticesMoveNothingAtEveryPhoneSize(page: Page, steadySelectors: readonly string[], screenName: string) {
  const originalViewport = page.viewportSize();
  assert.ok(originalViewport, 'the page has a viewport');
  const otherPhoneSizes = VIEWPORTS.filter((viewport) => viewport.isMobile && viewport.width <= PHONE_MAX_WIDTH_PX && viewport.width !== originalViewport.width);
  for (const phone of [{ name: 'this phone', ...originalViewport }, ...otherPhoneSizes, { name: 'landscape', ...PHONE_LANDSCAPE }]) {
    await page.setViewportSize({ width: phone.width, height: phone.height });
    await assertNoticesMoveNothingOn(page, steadySelectors, `${screenName} at ${phone.name}`);
  }
  await page.setViewportSize(originalViewport);
}

async function assertTipWaitsWithKeyboardOpen(page: Page, keyboardHeightPx: number) {
  const viewport = page.viewportSize();
  assert.ok(viewport, 'the page has a viewport');
  const gridBeforeKeyboard = await waitForSettledShownGrid(page);
  const barBeforeKeyboard = await steadyBoxesOf(page, ['.phone-terminal-bar']);
  await focusTerminalTextarea(page);
  await page.setViewportSize({ width: viewport.width, height: heightWithKeyboardUp(viewport.height, keyboardHeightPx) });
  await page.locator('html[data-keyboard="open"]').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.deepEqual(await steadyBoxesOf(page, ['.phone-terminal-bar']), barBeforeKeyboard, 'the phone session top bar stays fixed when the soft keyboard opens');
  assert.equal(await page.locator('.phone-key-keyboard').getAttribute('aria-pressed'), 'true', 'the keyboard button lights up while the soft keyboard is open');
  await showTipNoticeUnseen(page);
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  await assertPtyGridSteady(page, '.phone-card-slot .session-card', gridBeforeKeyboard, 'opening the soft keyboard keeps claimed PTY cols and rows steady');
  assert.equal(await page.locator(TIP_NOTICE).isVisible(), false, 'a tip waits unseen while the keyboard is open');
  assert.equal(await tipSeenCountOf(page), 0, 'a tip behind the keyboard is not counted as seen');
  await page.setViewportSize(viewport);
  await page.locator('html:not([data-keyboard])').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.deepEqual(await steadyBoxesOf(page, ['.phone-terminal-bar']), barBeforeKeyboard, 'the phone session top bar stays fixed when the soft keyboard closes');
  assert.equal(await page.locator('.phone-key-keyboard').getAttribute('aria-pressed'), 'false', 'dismissing the soft keyboard turns off the keyboard button pressed state');
  assert.equal(await page.locator(terminalTextarea).evaluate((element) => element === document.activeElement), false, 'dismissing the soft keyboard blurs the terminal textarea');
  await assertPtyGridSteady(page, '.phone-card-slot .session-card', gridBeforeKeyboard, 'closing the soft keyboard keeps claimed PTY cols and rows steady');
  await page.locator(TIP_NOTICE).waitFor({ state: 'visible', timeout: CONTEXT_TIMEOUT_MS });
  await page.waitForFunction(() => window.harnessTipSeenCount === 1, undefined, { timeout: CONTEXT_TIMEOUT_MS });
  await dismissTipNotice(page);
}

async function verifyPhoneNoticesMoveNothing(page: Page) {
  const viewport = page.viewportSize();
  const keyboardHeightPx = VIEWPORTS.find((phone) => phone.width === viewport?.width && phone.height === viewport?.height)?.keyboardHeight;
  assert.ok(keyboardHeightPx, 'the case runs at a phone size with a keyboard height');
  await assertNoticesMoveNothingAtEveryPhoneSize(page, TERMINAL_STEADY_SELECTORS, 'the phone Terminal screen');
  await assertTipWaitsWithKeyboardOpen(page, keyboardHeightPx);
}

export async function focusTerminalTextarea(page: Page) {
  await page.locator('.phone-card-slot .terminal-wrap').click();
  await page.waitForFunction((selector) => document.activeElement === document.querySelector(selector), terminalTextarea);
}
const keyboardHintsOf = (page: Page) => page.locator(terminalTextarea).evaluate((textarea) => ({ autocorrect: textarea.getAttribute('autocorrect'), autocapitalize: textarea.getAttribute('autocapitalize'), spellcheck: (textarea as HTMLTextAreaElement).spellcheck }));
export const keyboardTextOf = (page: Page) => page.locator(terminalTextarea).evaluate((textarea) => (textarea as HTMLTextAreaElement).value);
async function replaceTypedTextAsAutocorrect(page: Page, correctedText: string) {
  await page.locator(terminalTextarea).evaluate((textarea, nextText) => {
    (textarea as HTMLTextAreaElement).value = nextText;
    textarea.dispatchEvent(new InputEvent('input', { inputType: 'insertReplacementText', bubbles: true }));
  }, correctedText);
}
async function blurAndRefocusTerminal(page: Page) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await focusTerminalTextarea(page);
}

const SECRET_FIELD_SELECTOR = '.phone-card-slot .secret-request-field-input';
const SECRET_HINT_SELECTOR = '.phone-card-slot .secret-request-hint';
const PAST_DOUBLE_TAP_MS = 500;
const SECRET_FIELD_MARKER = 'marker-typed-in-a-card-field';

async function showSecretRequest(page: Page, isShown: boolean) {
  await page.evaluate(async (isCardShown) => {
    const ingestUrl = '/state/ingest.ts';
    const registryUrl = '/session-card/card-registry.ts';
    const { ingestControlMessage } = await import(ingestUrl);
    const { sessionUIs } = await import(registryUrl) as { sessionUIs: Map<string, { card: HTMLElement }> };
    const shown = [...sessionUIs].find(([, ui]) => ui.card.closest('.phone-card-slot') !== null);
    if (!shown) throw new Error('no session is on the phone Terminal screen');
    const card = { names: ['HARNESS_KEY'], reason: null, phase: 'asking', readingName: null, missingNames: ['HARNESS_KEY'], rejectedNames: [], from: 'the age file', failure: null };
    ingestControlMessage({ type: 'session-secret-request', id: shown[0], card: isCardShown ? card : null });
  }, isShown);
}

async function readCardField(page: Page) {
  return {
    value: await page.locator(SECRET_FIELD_SELECTOR).inputValue(),
    sent: (await sentInputs(page)).join(''),
    isFieldFocused: await page.evaluate((selector) => document.activeElement === document.querySelector(selector), SECRET_FIELD_SELECTOR),
  };
}

async function verifyCardFieldKeepsTyping(page: Page) {
  await showSecretRequest(page, true);
  await recordTerminalInputs(page);
  await page.locator(SECRET_FIELD_SELECTOR).tap();
  await page.keyboard.type(SECRET_FIELD_MARKER);
  const typed = await readCardField(page);
  await page.locator(SECRET_HINT_SELECTOR).tap();
  await page.keyboard.type('h');
  const typedAfterHintTap = (await sentInputs(page)).join('');
  await page.locator(SECRET_FIELD_SELECTOR).focus();
  await page.locator('.phone-key-keyboard').tap();
  await page.keyboard.type('k');
  const typedAfterKeyboardKey = await readCardField(page);
  await page.locator(SECRET_FIELD_SELECTOR).focus();
  await recordTerminalInputs(page);
  await toggleMoreSheet(page, true);
  await page.locator('.phone-key-more-sheet [data-key="ctrl"]').tap();
  const isFieldFocusedWithCtrlHeld = (await readCardField(page)).isFieldFocused;
  await page.locator(SECRET_FIELD_SELECTOR).focus();
  await page.keyboard.type('c');
  const chord = await readCardField(page);
  await showSecretRequest(page, false);
  assert.deepEqual({ typed, typedAfterHintTap, typedAfterKeyboardKey, isFieldFocusedWithCtrlHeld, chord }, {
    typed: { value: SECRET_FIELD_MARKER, sent: '', isFieldFocused: true },
    typedAfterHintTap: '',
    typedAfterKeyboardKey: { value: SECRET_FIELD_MARKER, sent: '', isFieldFocused: false },
    isFieldFocusedWithCtrlHeld: true,
    chord: { value: `${SECRET_FIELD_MARKER}c`, sent: '', isFieldFocused: true },
  }, 'what is typed in a card field stays in it, and a tap on the card outside the terminal leaves the terminal unfocused');
  await page.waitForTimeout(PAST_DOUBLE_TAP_MS);
  await page.locator('.phone-key-more-sheet [data-key="ctrl"]').tap();
  await toggleMoreSheet(page, false);
}

async function waitForShownOutcome(page: Page, hasOutcome: boolean): Promise<void> {
  const sessionUis = await page.evaluateHandle(async () => {
    const registryUrl = '/session-card/card-registry.ts';
    const { sessionUIs } = await import(registryUrl) as { sessionUIs: Map<string, { card: HTMLElement; unseenOutcome?: string | null }> };
    return sessionUIs;
  });
  await page.waitForFunction(({ sessionUis, hasOutcome }) => {
    const shown = [...sessionUis.values()].find((ui) => ui.card.closest('.phone-card-slot') !== null);
    return shown !== undefined && Boolean(shown.unseenOutcome) === hasOutcome;
  }, { sessionUis, hasOutcome }, { timeout: CONTEXT_TIMEOUT_MS });
}

async function verifyTypingClearsOutcome(page: Page, typeCommand: (command: string) => Promise<void>): Promise<void> {
  await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }));
  await typeCommand('work');
  await waitForTurn(page, 'working');
  await typeCommand('stop');
  await waitForShownOutcome(page, true);
  await typeCommand('');
  await waitForShownOutcome(page, false);
  await page.evaluate(() => Reflect.deleteProperty(document, 'visibilityState'));
}

export async function verifyTerminalTyping(page: Page, typeCommand: (command: string) => Promise<void>): Promise<string> {
  await typeCommand('stop');
  await waitForTurn(page, 'ready');
  await verifyTypingClearsOutcome(page, typeCommand);
  assert.equal(await page.locator('.phone-compose').count(), 0, 'the phone Terminal screen has no compose bar');
  await page.locator('.phone-key-more').click();
  assert.equal(await page.locator('.phone-key-more-sheet [data-key="raw"]').count(), 0, 'the More sheet has no Raw key');
  await page.locator('.phone-key-more').click();

  await verifyCardFieldKeepsTyping(page);

  await focusTerminalTextarea(page);
  assert.deepEqual(await keyboardHintsOf(page), { autocorrect: 'on', autocapitalize: 'sentences', spellcheck: true }, 'an agent terminal asks the phone keyboard for autocorrect, suggestions and sentence capitals');

  await recordTerminalInputs(page);
  await page.keyboard.type('teh ');
  await replaceTypedTextAsAutocorrect(page, 'the ');
  assert.equal((await sentInputs(page)).join(''), 'teh \x7f\x7f\x7fhe ', 'an accepted correction erases the typed word in the prompt and types the corrected one');

  await recordTerminalInputs(page);
  await page.keyboard.type('u');
  await blurAndRefocusTerminal(page);
  await replaceTypedTextAsAutocorrect(page, 'Universe');
  assert.equal((await sentInputs(page)).join(''), 'u\x7fUniverse', 'a word typed before the keyboard closed is corrected as one word after it reopens');

  await recordTerminalInputs(page);
  await toggleMoreSheet(page, true);
  await page.locator('.phone-key-more-sheet [data-key="ctrl"]').click();
  await toggleMoreSheet(page, false);
  await page.keyboard.type('c');
  assert.deepEqual(await sentInputs(page), ['\x03'], 'a held Ctrl turns a typed character into its control byte');
  assert.equal(await isMoreKeyLit(page), false, 'More goes dark once the chord is sent');

  await recordTerminalInputs(page);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('pasted line'));
  await page.locator('.phone-key-more').click();
  await page.locator('.phone-key-more-sheet [data-key="paste"]').click();
  await page.waitForFunction(() => (window.sentTerminalInputs ?? []).join('').includes('pasted line'));

  await typeCommand('');
  await typeCommand('mouse-history');
  await focusTerminalTextarea(page);
  await recordTerminalInputs(page);
  await page.keyboard.type('hello wor');
  await page.keyboard.press('Backspace');
  assert.equal(await keyboardTextOf(page), 'hello wo', 'a keyboard Backspace deletes inside the keyboard text field instead of emptying it');
  await page.locator('.phone-card-slot .terminal-wrap').click();
  await page.waitForFunction(() => (window.sentTerminalInputs ?? []).some((data) => data.startsWith('\x1b[<')));
  assert.equal(await keyboardTextOf(page), 'hello wo', 'the mouse report a tap sends to a mouse-tracking agent leaves the keyboard text field as typed');
  await page.keyboard.type('rld');
  const typedBytes = (await sentInputs(page)).filter((data) => !data.startsWith('\x1b[<')).join('');
  assert.equal(typedBytes, 'hello wor\x7frld', 'Backspace sends one DEL and typing after a tap continues the same word');
  return 'no compose bar and no Raw key; the terminal asks for autocorrect, suggestions and sentence capitals; an accepted correction rewrites the word in the prompt; a held Ctrl sends its chord; Paste types into the terminal; Backspace and a tap keep the keyboard text field, so the keyboard does not start a new sentence';
}

async function waitForScreenBuffer(page: Page, bufferType: 'normal' | 'alternate') {
  const sessionUis = await page.evaluateHandle(async () => {
    const registryUrl = '/session-card/card-registry.ts';
    const { sessionUIs } = await import(registryUrl) as { sessionUIs: Map<string, { card: HTMLElement; term?: { buffer: { active: { type: string } } } }> };
    return sessionUIs;
  });
  await page.waitForFunction(({ sessionUis, bufferType }) => {
    const shown = [...sessionUis.values()].find((ui) => ui.card.closest('.phone-card-slot') !== null);
    return shown?.term?.buffer.active.type === bufferType;
  }, { sessionUis, bufferType }, { timeout: CONTEXT_TIMEOUT_MS });
}

export async function verifyFullScreenAppRow(page: Page, typeCommand: (command: string) => Promise<void>): Promise<string> {
  await waitForTurn(page, 'ready');
  await focusTerminalTextarea(page);
  assert.deepEqual(await keyboardHintsOf(page), { autocorrect: 'on', autocapitalize: 'off', spellcheck: true }, 'a shell terminal keeps autocorrect and suggestions without sentence capitals');
  await typeCommand("printf '\\033[?1049h'");
  await waitForScreenBuffer(page, 'alternate');
  assert.deepEqual(await rowKeyIds(page), ROW_KEY_IDS, 'a full-screen app shows the same row');
  await recordTerminalInputs(page);
  await toggleMoreSheet(page, true);
  await page.locator('.phone-key-more-sheet [data-key="tab"]').click();
  assert.deepEqual(await sentInputs(page), ['\t'], 'Tab in the More sheet reaches the full-screen app');
  await focusTerminalTextarea(page);
  await page.keyboard.type('teh');
  await recordTerminalInputs(page);
  const scrollTouch = await page.context().newCDPSession(page);
  const terminalCenter = await centerOf(page, '.phone-card-slot .terminal-wrap');
  await scrollTouch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [terminalCenter] });
  for (let step = 1; step <= 10; step += 1) {
    await scrollTouch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: terminalCenter.x, y: terminalCenter.y + step * 15 }] });
  }
  await scrollTouch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(() => (window.sentTerminalInputs ?? []).some((data) => /^\x1b[[O][AB]$/.test(data)));
  assert.equal(await keyboardTextOf(page), '', 'a scroll the full-screen app receives as arrow keys empties the keyboard text field');
  await page.keyboard.press('Control+U');
  await assertRowFitsWithoutScroll(page);
  await typeCommand("printf '\\033[?1049l'");
  await waitForScreenBuffer(page, 'normal');
  return 'a shell terminal gets autocorrect without sentence capitals; a full-screen app gets Tab from the More sheet under a row that fits';
}

const STILL_HOLD_MS = 400;
const SCROLL_DRAG_STEPS = 5;
const SCROLL_DRAG_STEP_PX = 40;
const selectionMirror = '.terminal-select-mirror';
const selectSheet = '.terminal-select-sheet';

interface ScreenPoint { x: number; y: number }

async function copyScreenText(page: Page) {
  await page.evaluate(() => navigator.clipboard.writeText(''));
  await page.locator('.phone-key-more').click();
  await page.locator('.phone-key-more-sheet [data-key="copy-screen"]').click();
  await page.waitForFunction(() => navigator.clipboard.readText().then((text) => text !== ''));
  return page.evaluate(() => navigator.clipboard.readText());
}

async function waitForScreenText(page: Page, expectedText: string) {
  const deadline = Date.now() + CONTEXT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const screenText = await copyScreenText(page);
    if (screenText.includes(expectedText)) return screenText;
  }
  throw new Error(`the terminal never showed ${JSON.stringify(expectedText)}`);
}

async function cellCenter(page: Page, screenText: string, rowNumber: number, column: number): Promise<ScreenPoint> {
  const size = /cols=(\d+) rows=(\d+)/.exec(screenText);
  assert.ok(size, 'the fake agent prints its size');
  const screenBox = await page.locator(':is(.phone-card-slot, .focus-center) .xterm-screen').boundingBox();
  assert.ok(screenBox, 'the terminal screen is on screen');
  const cellWidth = screenBox.width / Number(size[1]);
  const cellHeight = screenBox.height / Number(size[2]);
  return { x: screenBox.x + (column + 0.5) * cellWidth, y: screenBox.y + (rowNumber - 0.5) * cellHeight };
}

async function pressAndHold(page: Page, touch: CDPSession, point: ScreenPoint) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.waitForTimeout(STILL_HOLD_MS);
  await page.locator(selectionMirror).waitFor({ timeout: CONTEXT_TIMEOUT_MS });
}

async function selectMirrorWordAt(page: Page, point: ScreenPoint) {
  await page.evaluate(({ x, y }) => {
    const caret = document.caretRangeFromPoint(x, y);
    const selection = document.getSelection();
    if (!caret || !selection) return;
    selection.removeAllRanges();
    selection.addRange(caret);
    selection.modify('move', 'backward', 'word');
    selection.modify('extend', 'forward', 'word');
  }, point);
}

const releaseTouch = (touch: CDPSession) => touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
const selectedText = (page: Page) => page.evaluate(() => document.getSelection()?.toString() ?? '');
async function clearSelection(page: Page) {
  await page.evaluate(() => document.getSelection()?.removeAllRanges());
  await page.locator(selectionMirror).waitFor({ state: 'detached', timeout: CONTEXT_TIMEOUT_MS });
}
async function openSelectSheetText(page: Page) {
  await page.locator('.phone-key-more').click();
  await page.locator('.phone-key-more-sheet [data-key="select"]').click();
  await page.locator(selectSheet).waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  return page.locator(`${selectSheet} pre`).textContent().then((text) => text ?? '');
}
async function assertSelectionUnderFinger(page: Page, point: ScreenPoint, what: string) {
  const selectedBox = await page.evaluate(() => {
    const box = document.getSelection()?.getRangeAt(0).getBoundingClientRect();
    return box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom } : null;
  });
  const isUnderFinger = !!selectedBox && selectedBox.left <= point.x && selectedBox.right >= point.x && selectedBox.top <= point.y && selectedBox.bottom >= point.y;
  assert.ok(isUnderFinger, `${what} sits under the finger (${JSON.stringify(selectedBox)} around ${JSON.stringify(point)})`);
}

export async function verifyTouchSelectCopy(page: Page, typeCommand: (command: string) => Promise<void>): Promise<string> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  assert.match(await copyScreenText(page), /^0\|0123456789/m, 'Copy screen copies the rows on screen');
  await typeCommand('wide-row');
  const screenText = await waitForScreenText(page, `${WIDE_ROW_LEAD} ${WIDE_ROW_TARGET}`);
  const touch = await page.context().newCDPSession(page);

  const digitsPoint = await cellCenter(page, screenText, 2, 20);
  await pressAndHold(page, touch, digitsPoint);
  assert.equal(await selectedText(page), '', 'a still hold selects nothing itself, so the phone\'s own long-press makes the selection and shows its Copy menu');
  await selectMirrorWordAt(page, digitsPoint);
  assert.match(await selectedText(page), /^\d+$/, `the text layer puts the word under the finger (${JSON.stringify(await selectedText(page))})`);
  await assertSelectionUnderFinger(page, digitsPoint, 'the selected word');
  await releaseTouch(touch);
  assert.equal(await page.locator(selectionMirror).count(), 1, 'a selection made during the hold stays after the finger lifts');
  assert.equal(await page.locator(terminalTextarea).evaluate((element) => element === document.activeElement), false, 'a long-press does not open the keyboard');
  await clearSelection(page);

  const wideRowTargetColumn = WIDE_ROW_LEAD.length * 2 + WIDE_ROW_TARGET.length;
  const wideRowPoint = await cellCenter(page, screenText, WIDE_ROW_NUMBER, wideRowTargetColumn);
  await pressAndHold(page, touch, wideRowPoint);
  await selectMirrorWordAt(page, wideRowPoint);
  await releaseTouch(touch);
  assert.equal(await selectedText(page), WIDE_ROW_TARGET, 'after wide characters the text layer still puts the word under the finger');
  await assertSelectionUnderFinger(page, wideRowPoint, 'a word after wide characters');
  await clearSelection(page);

  await pressAndHold(page, touch, digitsPoint);
  await releaseTouch(touch);
  await page.locator(selectionMirror).waitFor({ state: 'detached', timeout: CONTEXT_TIMEOUT_MS });

  assert.match(await openSelectSheetText(page), /cols=\d+ rows=\d+/, 'Select opens the terminal text in a sheet');
  await page.locator(`${selectSheet} [data-action="close-select"]`).click();

  await typeCommand('history');
  await waitForScreenText(page, 'burst 199');
  const historyPoint = await cellCenter(page, screenText, 2, 1);
  const screenBeforeDrag = await copyScreenText(page);
  await pressAndHold(page, touch, historyPoint);
  for (let step = 1; step <= SCROLL_DRAG_STEPS; step++) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: historyPoint.x, y: historyPoint.y + step * SCROLL_DRAG_STEP_PX }] });
  }
  await releaseTouch(touch);
  assert.equal(await page.locator(selectionMirror).count(), 0, 'a finger that rests and then drags leaves no text layer behind');
  assert.notEqual(await copyScreenText(page), screenBeforeDrag, 'a finger that rests and then drags still scrolls');
  return 'Copy screen copies the rows; a still hold lays the text under the finger for a native selection, also after wide characters, a hold lifted with nothing selected leaves no layer, and a rest then drag still scrolls';
}

async function typeOnSoftKeyboard(page: Page, character: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const processingKey = { key: 'Unidentified', windowsVirtualKeyCode: 229 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...processingKey });
  await cdp.send('Input.insertText', { text: character });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...processingKey });
  await cdp.detach();
}

async function verifyTouchDesktopKeyboardSteadiness(page: Page, shotPrefix: string): Promise<void> {
  const focusCardSelector = '.focus-center .session-card';
  const chromeBefore = await steadyBoxesOf(page, ['.rail', '.pane-header']);
  const gridBefore = await waitForSettledShownGrid(page, focusCardSelector);
  const visibleHeightPx = await page.evaluate(() => {
    const visibleHeight = window.innerHeight - 300;
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => visibleHeight });
    window.visualViewport?.dispatchEvent(new Event('resize'));
    return visibleHeight;
  });
  await page.locator('html[data-keyboard="open"]').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await page.waitForFunction((limitPx) => ['.focus-center > .phone-key-block', '.focus-center .terminal-wrap'].every((selector) => {
    const box = document.querySelector(selector)?.getBoundingClientRect();
    return box !== undefined && box.height > 0 && box.bottom <= limitPx;
  }), visibleHeightPx, { timeout: CONTEXT_TIMEOUT_MS });
  const chromeWithKeyboard = await steadyBoxesOf(page, ['.rail', '.pane-header']);
  assert.deepEqual({ x: chromeWithKeyboard['.rail']?.x, width: chromeWithKeyboard['.rail']?.width }, { x: chromeBefore['.rail']?.x, width: chromeBefore['.rail']?.width }, 'the Focus rail stays steady in width when the soft keyboard opens on a touch tablet');
  assert.deepEqual(chromeWithKeyboard['.pane-header'], chromeBefore['.pane-header'], 'the Focus session header stays fixed when the soft keyboard opens on a touch tablet');
  await assertPtyGridSteady(page, focusCardSelector, gridBefore, 'touch tablet keeps claimed PTY cols and rows steady when the soft keyboard opens');
  await page.screenshot({ path: `${shotPrefix}--keyboard-up.png` });
  await page.evaluate(() => {
    if (window.visualViewport) Reflect.deleteProperty(window.visualViewport, 'height');
    window.visualViewport?.dispatchEvent(new Event('resize'));
  });
  await page.waitForFunction(() => ['#app-body', '.rail'].every((selector) => Math.abs((document.querySelector(selector)?.getBoundingClientRect().height ?? 0) - window.innerHeight) <= 2) && (document.querySelector('.focus-center .terminal-wrap')?.getBoundingClientRect().height ?? 0) > 100, undefined, { timeout: CONTEXT_TIMEOUT_MS });
  await assertPtyGridSteady(page, focusCardSelector, gridBefore, 'touch tablet keeps claimed PTY cols and rows steady after dismissing the soft keyboard');
}

export async function verifyTouchDesktopKeyBar(page: Page, shotPrefix: string): Promise<string> {
  const focusKeyBar = page.locator('.focus-center > .phone-key-block');
  await focusKeyBar.waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await recordTerminalInputs(page);
  await focusKeyBar.locator('[data-key="right"]').tap();
  await focusKeyBar.locator('.phone-key-more').tap();
  await focusKeyBar.locator('[data-key="ctrl"]').tap();
  await focusKeyBar.locator('.phone-key-more').tap();
  await page.locator('.focus-center .xterm-helper-textarea').first().focus();
  await page.keyboard.type('a');
  await focusKeyBar.locator('.phone-key-more').tap();
  await focusKeyBar.locator('[data-key="ctrl"]').tap();
  await focusKeyBar.locator('.phone-key-more').tap();
  await typeOnSoftKeyboard(page, 'b');
  await typeOnSoftKeyboard(page, 'd');
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  assert.deepEqual(await sentInputs(page), [ARROW_RIGHT_BYTES, '\x01', '\x02', 'd'], 'a tapped arrow and a held Ctrl reach the shown session, and a soft keyboard letter under Ctrl is not typed as well');
  const barBox = await focusKeyBar.locator('.phone-key-strip').boundingBox();
  assert.ok(barBox && barBox.height <= 42, `the key bar is one thin row (${barBox?.height}px)`);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const touch = await page.context().newCDPSession(page);
  const screenText = await waitForScreenText(page, 'cols=');
  const digitsPoint = await cellCenter(page, screenText, 2, 20);
  await pressAndHold(page, touch, digitsPoint);
  await selectMirrorWordAt(page, digitsPoint);
  await assertSelectionUnderFinger(page, digitsPoint, 'a long-pressed word in the desktop layout');
  await releaseTouch(touch);
  await clearSelection(page);
  await recordTerminalInputs(page);
  for (let tap = 0; tap < 2; tap++) await page.touchscreen.tap(digitsPoint.x, digitsPoint.y);
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  await page.touchscreen.tap(digitsPoint.x, digitsPoint.y);
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  assert.deepEqual(await sentInputs(page), ['\t'], 'two quick taps send one Tab and a single tap sends nothing');
  await verifyTouchDesktopKeyboardSteadiness(page, shotPrefix);
  return 'keys under Focus reach the session, sticky Ctrl included, in one thin row, a long press selects the word under the finger, two quick taps send Tab, and the rail, header, bar, and terminal PTY stay steady across soft keyboard open and dismiss';
}
