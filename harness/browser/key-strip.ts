import assert from 'node:assert/strict';
import type { CDPSession, Page } from 'playwright-core';
import { STAR_HINT_PROMPT_THRESHOLD } from '../../shared/contracts/star-hint.ts';
import { WIDE_ROW_LEAD, WIDE_ROW_NUMBER, WIDE_ROW_TARGET } from './frame-core.ts';
import { controlsUnderHintCard, dismissHintCard, dismissOrdinaryNotice, showHintCardWithoutWaitingForRoom, showOrdinaryNotice, steadyBoxesOf } from './board-session.ts';
import { heightWithKeyboardUp, VIEWPORTS } from './cases-core.ts';
import { PHONE_MAX_WIDTH_PX } from '../../public/form-factor-core.ts';

const CONTEXT_TIMEOUT_MS = 10_000;

const keyStrip = '.phone-key-strip';
const starHintCard = 'aside.feature-hint[aria-label="Star Glimmervoid on GitHub"]';
const PRIOR_WORK_PROMPTS_IN_KEY_STRIP_CASE = 2;
const ARROW_RIGHT_BYTES = '\x1b[C';
const ARROW_UP_BYTES = '\x1b[A';
const HOLD_LONG_ENOUGH_TO_REPEAT_MS = 700;
const QUIET_AFTER_RELEASE_MS = 1000;
const AGENT_ALTERNATE_SCREEN_GRACE_MS = 1000;
const TERMINAL_STEADY_SELECTORS = ['.phone-terminal-bar', '.phone-card-slot', keyStrip, '.phone-nav'];
const CHAT_STEADY_SELECTORS = ['.phone-terminal-bar', '.session-chat .chat-scroller', '.session-chat .chat-composer', '.phone-nav'];
const PHONE_LANDSCAPE = { width: 740, height: 360 };

declare global {
  interface Window { sentTerminalInputs?: string[]; terminalDataSocket?: WebSocket }
}

export const terminalTextarea = '.phone-card-slot .xterm-helper-textarea';

export async function recordTerminalInputs(page: Page) {
  await page.evaluate(() => {
    const isAlreadyRecording = window.sentTerminalInputs !== undefined;
    window.sentTerminalInputs = [];
    if (isAlreadyRecording) return;
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function recordInput(this: WebSocket, frame) {
      if (typeof frame === 'string' && frame.includes('"type":"input"')) {
        window.terminalDataSocket = this;
        window.sentTerminalInputs?.push(JSON.parse(frame).data);
      }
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

async function waitForContext(page: Page, context: string) {
  await page.locator(`${keyStrip}[data-context="${context}"]`).waitFor({ timeout: CONTEXT_TIMEOUT_MS });
}

async function rowKeyIds(page: Page) {
  return page.locator(`${keyStrip} > [data-key]`).evaluateAll((keys) => keys.map((key) => (key as HTMLElement).dataset.key));
}

async function assertRowFitsWithoutScroll(page: Page) {
  const overflowPx = await page.locator(keyStrip).evaluate((row) => row.scrollWidth - row.clientWidth);
  assert.equal(overflowPx, 0, 'the key strip fits its row without scrolling');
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

export async function modifierState(page: Page, slotId: string) {
  const modifier = page.locator(`[data-key="${slotId}"]`).first();
  return { isPressed: await modifier.getAttribute('aria-pressed') === 'true', isLocked: await modifier.getAttribute('data-locked') !== null };
}

export async function verifyKeyStripContexts(page: Page, typeCommand: (command: string) => Promise<void>): Promise<string> {
  await assertHintCardLeavesTheNewestChatCardAnswerable(page);
  await typeCommand('work');
  await waitForContext(page, 'working');
  assert.deepEqual(await rowKeyIds(page), ['esc', 'ctrl', 'shift-tab', 'left', 'up', 'down', 'right', 'enter'], 'a working agent leads with Esc, Ctrl and Shift+Tab');
  await assertRowFitsWithoutScroll(page);

  await typeCommand('stop');
  await waitForContext(page, 'ready');
  assert.deepEqual(await rowKeyIds(page), ['esc', 'ctrl', 'shift-tab', 'left', 'up', 'down', 'right', 'enter'], 'a ready agent leaves / and @ to the keyboard');
  await assertRowFitsWithoutScroll(page);

  await typeCommand('fullscreen');
  await page.waitForTimeout(AGENT_ALTERNATE_SCREEN_GRACE_MS);
  await waitForContext(page, 'ready');
  await typeCommand('leave-fullscreen');

  await recordTerminalInputs(page);
  await typeCommand('');
  const touch = await page.context().newCDPSession(page);
  const rightArrow = await centerOf(page, `${keyStrip} [data-key="right"]`);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [rightArrow] });
  for (let step = 1; step <= 10; step += 1) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: rightArrow.x - step * 20, y: rightArrow.y }] });
  }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.equal((await sentInputs(page)).filter((input) => input === ARROW_RIGHT_BYTES).length, 0, 'a swipe that starts on an arrow types no arrow');

  const upArrow = await centerOf(page, `${keyStrip} [data-key="up"]`);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [upArrow] });
  await page.waitForTimeout(HOLD_LONG_ENOUGH_TO_REPEAT_MS);
  await page.evaluate(() => window.terminalDataSocket?.send(JSON.stringify({ type: 'input', data: '\rwork\r' })));
  await waitForContext(page, 'working');
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const upArrowsAtRelease = (await sentInputs(page)).filter((input) => input === ARROW_UP_BYTES).length;
  assert.ok(upArrowsAtRelease > 1, 'holding an arrow repeats it');
  await page.waitForTimeout(QUIET_AFTER_RELEASE_MS);
  const upArrowsAfterRelease = (await sentInputs(page)).filter((input) => input === ARROW_UP_BYTES).length;
  assert.ok(upArrowsAfterRelease <= upArrowsAtRelease, `the repeat stops when the row rebuilds under a held arrow (${upArrowsAtRelease} at release, ${upArrowsAfterRelease} a second later)`);
  await typeCommand('');
  await typeCommand('stop');
  await waitForContext(page, 'ready');

  const terminalBoxesBeforeCard = await steadyBoxesOf(page, TERMINAL_STEADY_SELECTORS);
  for (let promptIndex = PRIOR_WORK_PROMPTS_IN_KEY_STRIP_CASE; promptIndex < STAR_HINT_PROMPT_THRESHOLD; promptIndex += 1) {
    await typeCommand('work');
  }
  await typeCommand('stop');
  await waitForContext(page, 'ready');
  await page.locator(starHintCard).waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.deepEqual(await steadyBoxesOf(page, TERMINAL_STEADY_SELECTORS), terminalBoxesBeforeCard, 'showing the star card moves nothing on the phone Terminal screen');
  assert.deepEqual(await controlsUnderHintCard(page), [], 'the star card covers no control on the phone Terminal screen');
  await assertElementsDoNotOverlap(page, starHintCard, '.phone-terminal-bar', 'the feature hint stays clear of the phone top bar');
  await assertElementsDoNotOverlap(page, starHintCard, keyStrip, 'the feature hint stays clear of the phone key strip');
  await assertElementsDoNotOverlap(page, starHintCard, '.phone-nav', 'the feature hint stays clear of the phone bottom nav');

  const control = page.locator(`${keyStrip} [data-key="ctrl"]`);
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: true, isLocked: false }, 'one tap holds Ctrl for the next key');
  await page.locator(`${keyStrip} [data-key="esc"]`).click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: false, isLocked: false }, 'sending a key releases a once-held Ctrl');
  await control.click();
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: true, isLocked: true }, 'a double tap locks Ctrl');
  await page.locator(`${keyStrip} [data-key="esc"]`).click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: true, isLocked: true }, 'a locked Ctrl survives a sent key');
  await control.click();
  assert.deepEqual(await modifierState(page, 'ctrl'), { isPressed: false, isLocked: false }, 'a tap unlocks Ctrl');

  const moreSheet = page.locator('.phone-key-more-sheet');
  await page.locator('.phone-key-more').click();
  await moreSheet.waitFor();
  await assertElementsDoNotOverlap(page, starHintCard, '.phone-key-more-sheet', 'the feature hint stays clear of the phone More key sheet');
  await moreSheet.locator('[data-key="alt"]').click();
  assert.equal(await moreSheet.isVisible(), true, 'tapping Alt keeps the More sheet open');
  await moreSheet.locator('[data-key="pipe"]').click();
  await moreSheet.waitFor({ state: 'hidden' });
  assert.deepEqual(await modifierState(page, 'alt'), { isPressed: false, isLocked: false }, 'a sheet key consumes Alt and closes the sheet');
  await dismissHintCard(page);
  assert.deepEqual(await steadyBoxesOf(page, TERMINAL_STEADY_SELECTORS), terminalBoxesBeforeCard, 'dismissing the star card moves nothing on the phone Terminal screen');

  await verifyPhoneHintCardPlacement(page);
  return 'working and ready rows; an agent drawing its own alternate screen keeps the ready row; a swipe types no arrow; a held arrow repeats and stops after a rebuild; a hint card floats over content, moves nothing, covers no control on Terminal and Chat at every phone size, and waits unseen with the keyboard open or where nothing holds it; Ctrl once, locked and released; the More sheet keeps Alt and closes on a key';
}

async function dismissOrRemoveHintCard(page: Page, isShown: boolean) {
  if (isShown) return dismissHintCard(page);
  await page.evaluate(() => { for (const waitingCard of document.querySelectorAll('aside.feature-hint')) waitingCard.remove(); });
}

async function assertHintCardFloatsOver(page: Page, steadySelectors: readonly string[], place: string) {
  const before = await steadyBoxesOf(page, steadySelectors);
  await showHintCardWithoutWaitingForRoom(page);
  assert.deepEqual(await steadyBoxesOf(page, steadySelectors), before, `a hint card moves nothing on ${place}`);
  assert.deepEqual(await controlsUnderHintCard(page), [], `a hint card covers no control on ${place}`);
  const isShown = await page.locator('aside.feature-hint').isVisible();
  await dismissOrRemoveHintCard(page, isShown);
  assert.deepEqual(await steadyBoxesOf(page, steadySelectors), before, `dismissing a hint card moves nothing on ${place}`);
  return isShown;
}

async function assertHintCardWaitsWithKeyboardOpen(page: Page, keyboardHeightPx: number) {
  const viewport = page.viewportSize();
  assert.ok(viewport, 'the page has a viewport');
  await showHintCardWithoutWaitingForRoom(page);
  await page.locator('aside.feature-hint').waitFor({ state: 'visible', timeout: CONTEXT_TIMEOUT_MS });
  await page.setViewportSize({ width: viewport.width, height: heightWithKeyboardUp(viewport.height, keyboardHeightPx) });
  await page.locator('#phone-shell[data-keyboard="open"]').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await page.locator('aside.feature-hint').waitFor({ state: 'hidden', timeout: CONTEXT_TIMEOUT_MS });
  assert.equal(await page.locator('aside.feature-hint').evaluate((card) => card.contains(document.activeElement)), false, 'a hint card waiting behind the keyboard takes no focus');
  await page.setViewportSize(viewport);
  await page.locator('#phone-shell:not([data-keyboard])').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await page.locator('aside.feature-hint').waitFor({ state: 'visible', timeout: CONTEXT_TIMEOUT_MS });
  assert.deepEqual(await controlsUnderHintCard(page), [], 'a hint card covers no control once the keyboard closes');
  await dismissHintCard(page);
}

async function assertHintCardFloatsOverAtEveryPhoneSize(page: Page, steadySelectors: readonly string[], screenName: string) {
  const originalViewport = page.viewportSize();
  assert.ok(originalViewport, 'the page has a viewport');
  const otherPhoneSizes = VIEWPORTS.filter((viewport) => viewport.isMobile && viewport.width <= PHONE_MAX_WIDTH_PX && viewport.width !== originalViewport.width);
  for (const phone of [...otherPhoneSizes, { name: 'landscape', ...PHONE_LANDSCAPE }]) {
    await page.setViewportSize({ width: phone.width, height: phone.height });
    await assertHintCardFloatsOver(page, steadySelectors, `${screenName} at ${phone.name}`);
  }
  await page.setViewportSize(originalViewport);
}

async function assertHintCardLeavesTheNewestChatCardAnswerable(page: Page) {
  await page.locator('.phone-terminal-bar button[data-action="show-chat"]').click();
  const composerInput = page.locator('.session-chat').getByRole('textbox', { name: 'Message the agent' });
  await composerInput.fill('ask-chat');
  await composerInput.press('Enter');
  const openCard = page.locator('.session-chat .chat-card[data-card-type="permission"][data-resolved="false"]');
  await openCard.waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await showHintCardWithoutWaitingForRoom(page);
  await page.locator('aside.feature-hint').waitFor({ state: 'visible', timeout: CONTEXT_TIMEOUT_MS });
  const answersUnderCard = await openCard.locator('button').evaluateAll((answers) => answers.filter((answer) => {
    const { left, top, width, height } = answer.getBoundingClientRect();
    return !answer.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }).map((answer) => answer.textContent));
  assert.deepEqual(answersUnderCard, [], 'a hint card leaves the newest chat card\'s answers uncovered on a phone');
  await openCard.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.locator('.session-chat .chat-card[data-card-type="permission"][data-resolved="true"]').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await dismissHintCard(page);
  await page.locator('.phone-terminal-bar button[data-action="show-terminal"]').click();
  await page.locator('.phone-card-slot .terminal-wrap').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
}

async function verifyPhoneHintCardPlacement(page: Page) {
  const viewport = page.viewportSize();
  const keyboardHeightPx = VIEWPORTS.find((phone) => phone.width === viewport?.width && phone.height === viewport?.height)?.keyboardHeight;
  assert.ok(keyboardHeightPx, 'the case runs at a phone size with a keyboard height');
  assert.equal(await assertHintCardFloatsOver(page, TERMINAL_STEADY_SELECTORS, 'the phone Terminal screen'), true, 'a hint card shows over the phone terminal');
  await assertHintCardWaitsWithKeyboardOpen(page, keyboardHeightPx);

  await page.locator('.phone-terminal-bar button[data-action="show-chat"]').click();
  await page.locator('.session-chat .chat-composer').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.equal(await assertHintCardFloatsOver(page, CHAT_STEADY_SELECTORS, 'the phone Chat screen'), true, 'a hint card shows over the phone chat feed');

  await assertHintCardFloatsOverAtEveryPhoneSize(page, CHAT_STEADY_SELECTORS, 'the phone Chat screen');

  await page.locator('.phone-nav > .phone-nav-item[data-screen="board"]').click();
  await page.locator('.phone-board-list').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.equal(await assertHintCardFloatsOver(page, ['.phone-topbar', '.phone-board-list', '.phone-nav'], 'the phone Board screen'), false, 'a hint card waits unseen on the Board list, where every row is a control');

  await page.locator('.phone-nav > .phone-nav-item[aria-expanded]').click();
  await page.locator('button.phone-nav-menu-item[data-screen="settings"]').click();
  await page.locator('.phone-settings .settings-view').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.equal(await assertHintCardFloatsOver(page, ['.phone-settings .settings-view', '.phone-nav'], 'the phone Settings screen'), false, 'a hint card waits unseen on Settings, where every row is a control');

  await page.locator('.phone-nav > .phone-nav-item[data-screen="terminal"]').click();
  await page.locator('.phone-terminal-bar').getByRole('button', { name: 'Changes', exact: true }).click();
  await page.locator('.phone-page-changes .review-reader').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  assert.equal(await assertHintCardFloatsOver(page, ['.phone-terminal-bar', '.phone-page-changes', '.phone-nav'], 'the phone Changes screen'), false, 'a hint card waits unseen on Changes, where no feed holds it');

  await page.locator('.phone-terminal-bar button[data-action="show-terminal"]').click();
  await page.locator('.phone-card-slot .terminal-wrap').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  await showOrdinaryNotice(page);
  assert.equal(await assertHintCardFloatsOver(page, TERMINAL_STEADY_SELECTORS, 'the phone Terminal screen with a notice showing'), true, 'a hint card shows beside a notice on the phone terminal');
  await dismissOrdinaryNotice(page);

  await showHintCardWithoutWaitingForRoom(page);
  await page.locator('aside.feature-hint').waitFor({ state: 'visible', timeout: CONTEXT_TIMEOUT_MS });
  await page.locator('.phone-nav > .phone-nav-item[aria-expanded]').click();
  await page.locator('.phone-nav-more-menu').waitFor({ timeout: CONTEXT_TIMEOUT_MS });
  const menuItemsUnderCard = await page.locator('.phone-nav-more-menu .phone-nav-menu-item').evaluateAll((menuItems) => menuItems.filter((menuItem) => {
    const { left, top, width, height } = menuItem.getBoundingClientRect();
    const topmost = document.elementFromPoint(left + width / 2, top + height / 2);
    return topmost !== null && topmost.closest('aside.feature-hint') !== null;
  }).map((menuItem) => menuItem.textContent));
  assert.deepEqual(menuItemsUnderCard, [], 'the open phone More menu lies over a hint card, never under it');
  await page.locator('.phone-nav > .phone-nav-item[aria-expanded]').click();
  await page.locator('.phone-nav-more-menu').waitFor({ state: 'hidden', timeout: CONTEXT_TIMEOUT_MS });
  await dismissHintCard(page);

  await assertHintCardFloatsOverAtEveryPhoneSize(page, TERMINAL_STEADY_SELECTORS, 'the phone Terminal screen');
}

export async function focusTerminalTextarea(page: Page) {
  await page.locator('.phone-card-slot .terminal-wrap').click();
  await page.waitForFunction((selector) => document.activeElement === document.querySelector(selector), terminalTextarea);
}

async function keyboardHintsOf(page: Page) {
  return page.locator(terminalTextarea).evaluate((textarea) => ({
    autocorrect: textarea.getAttribute('autocorrect'),
    autocapitalize: textarea.getAttribute('autocapitalize'),
    spellcheck: (textarea as HTMLTextAreaElement).spellcheck,
  }));
}

export async function keyboardTextOf(page: Page) {
  return page.locator(terminalTextarea).evaluate((textarea) => (textarea as HTMLTextAreaElement).value);
}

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

export async function verifyTerminalTyping(page: Page, typeCommand: (command: string) => Promise<void>): Promise<string> {
  await typeCommand('stop');
  await waitForContext(page, 'ready');
  assert.equal(await page.locator('.phone-compose').count(), 0, 'the phone Terminal screen has no compose bar');
  await page.locator('.phone-key-more').click();
  assert.equal(await page.locator('.phone-key-more-sheet [data-key="raw"]').count(), 0, 'the More sheet has no Raw key');
  await page.locator('.phone-key-more').click();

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
  await page.locator(`${keyStrip} [data-key="ctrl"]`).click();
  await page.keyboard.type('c');
  assert.deepEqual(await sentInputs(page), ['\x03'], 'a held Ctrl turns a typed character into its control byte');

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

export async function verifyFullScreenAppRow(page: Page, typeCommand: (command: string) => Promise<void>): Promise<string> {
  await waitForContext(page, 'ready');
  await focusTerminalTextarea(page);
  assert.deepEqual(await keyboardHintsOf(page), { autocorrect: 'on', autocapitalize: 'off', spellcheck: true }, 'a shell terminal keeps autocorrect and suggestions without sentence capitals');
  await typeCommand("printf '\\033[?1049h'");
  await waitForContext(page, 'fullscreen');
  assert.deepEqual(await rowKeyIds(page), ['esc', 'ctrl', 'tab', 'left', 'up', 'down', 'right', 'enter'], 'a full-screen app gets Tab');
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
  await waitForContext(page, 'ready');
  return 'a shell terminal gets autocorrect without sentence capitals; a full-screen app gets Tab on a row that fits';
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
  const screenBox = await page.locator('.phone-card-slot .xterm-screen').boundingBox();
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

async function releaseTouch(touch: CDPSession) {
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function assertSelectionUnderFinger(page: Page, point: ScreenPoint, what: string) {
  const selectedBox = await page.evaluate(() => {
    const box = document.getSelection()?.getRangeAt(0).getBoundingClientRect();
    return box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom } : null;
  });
  const isUnderFinger = !!selectedBox && selectedBox.left <= point.x && selectedBox.right >= point.x && selectedBox.top <= point.y && selectedBox.bottom >= point.y;
  assert.ok(isUnderFinger, `${what} sits under the finger (${JSON.stringify(selectedBox)} around ${JSON.stringify(point)})`);
}

async function selectedText(page: Page) {
  return page.evaluate(() => document.getSelection()?.toString() ?? '');
}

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
