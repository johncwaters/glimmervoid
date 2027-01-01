import assert from 'node:assert/strict';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';
import { AgentDisplayRequest } from '../../shared/contracts/session-displays.ts';
import { BOARD_PAGE_INLINE_BUDGET_BYTES } from '../../server/whiteboard/page-bundle.ts';
import { DISPLAY_REQUEST_BY_COMMAND } from './fake-agent-display-requests.ts';

const VIEW_TIMEOUT_MS = 5000;
const REFUSAL_SETTLE_MS = 800;
export const PICTURE_REQUESTS = '**/whiteboards/assets/**';
const RUNNING_SESSION_ROW = 'button.session-row[data-state="RUNNING"]';

interface StructuredElementsOptions {
  page: Page;
  displaySelector: string;
  projectDirectory: string;
  shotPrefix: string;
  showFromAgent: (command: string) => Promise<void>;
}

export async function writePictures(projectDirectory: string): Promise<void> {
  const sharp = (await import('sharp')).default;
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#f84d4c' } }).png().toFile(path.join(projectDirectory, 'display-before.png'));
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#3fb950' } }).png().toFile(path.join(projectDirectory, 'display-after.png'));
  await sharp({ create: { width: 390, height: 844, channels: 3, background: '#4a78c2' } }).png().toFile(path.join(projectDirectory, 'display-tall.png'));
  await sharp({ create: { width: 90, height: 60, channels: 3, background: '#c28f4a' } }).png().toFile(path.join(projectDirectory, 'display-small.png'));
  await sharp({ create: { width: 1600, height: 400, channels: 3, background: '#7a4ac2' } }).png().toFile(path.join(projectDirectory, 'display-wide.png'));
}

type PictureSize = readonly [number, number];

function isWithinOnePixel(size: PictureSize, expected: PictureSize): boolean {
  return Math.abs(size[0] - expected[0]) <= 1 && Math.abs(size[1] - expected[1]) <= 1;
}

function aspectOf(size: PictureSize): number {
  return size[0] / size[1];
}

export async function holdRequests(page: Page, urlPattern: string): Promise<() => Promise<void>> {
  let release = (): void => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const continued: Promise<void>[] = [];
  await page.route(urlPattern, (route) => {
    const sent = released.then(() => route.continue());
    continued.push(sent);
    return sent;
  });
  return async () => {
    release();
    await Promise.all(continued);
    await page.unroute(urlPattern);
  };
}

export async function verifyGrowsWhileScriptHangs(page: Page, frame: Locator, script: string, savePage: () => void): Promise<void> {
  const releaseScript = await holdRequests(page, script);
  savePage();
  await pollFor('a page taller than its frame is fitted while its script hangs', VIEW_TIMEOUT_MS, async () => ((await frame.boundingBox())?.height ?? 0) >= 600 || null);
  await releaseScript();
}

export function scriptTooBigToInline(draft: string): string {
  return `document.getElementById('draft').textContent = '${draft}';`.padEnd(BOARD_PAGE_INLINE_BUDGET_BYTES + 1);
}

export function sizesOf(elements: Locator): Promise<PictureSize[]> {
  return elements.evaluateAll((drawn) => drawn.map((element) => [Math.round(element.getBoundingClientRect().width), Math.round(element.getBoundingClientRect().height)] as const));
}

async function verifyPictureSizes(view: Locator, releasePictures: () => Promise<void>): Promise<void> {
  const pictures = view.locator('.display-image-picture');
  const frames = view.locator('.display-image');
  const reservedSizes = await sizesOf(pictures);
  const reservedFrames = await sizesOf(frames);
  await releasePictures();
  await pollFor('every picture loads', VIEW_TIMEOUT_MS, async () => ((await pictures.evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0))) ? true : null));
  const loadedSizes = await sizesOf(pictures);
  const loadedFrames = await sizesOf(frames);
  assert.ok(loadedFrames.every((size, frameIndex) => isWithinOnePixel(size, reservedFrames[frameIndex] as PictureSize)), `no frame changes size when its picture arrives: reserved ${JSON.stringify(reservedFrames)}, loaded ${JSON.stringify(loadedFrames)}`);
  assert.equal(loadedSizes.length, 5, 'the view draws its five pictures');
  assert.ok(loadedSizes.every((size, pictureIndex) => isWithinOnePixel(size, reservedSizes[pictureIndex] as PictureSize)), `each picture reserves its size before it loads: reserved ${JSON.stringify(reservedSizes)}, loaded ${JSON.stringify(loadedSizes)}`);
  const [galleryTall, galleryWide, tall, small, wide] = loadedSizes as [PictureSize, PictureSize, PictureSize, PictureSize, PictureSize];
  assert.ok(isWithinOnePixel(galleryTall, [111, 240]), 'a tall gallery picture is drawn at the gallery height');
  assert.ok(galleryWide[0] <= 320 && Math.abs(aspectOf(galleryWide) - 16 / 9) < 0.05, 'a gallery picture under the gallery height is never drawn larger than its own size');
  assert.ok(isWithinOnePixel(tall, [259, 560]), 'a tall picture stops at the height cap');
  assert.deepEqual(small, [90, 60], 'a small picture is not stretched');
  const viewBox = await view.boundingBox();
  assert.ok(viewBox !== null && wide[0] <= viewBox.width, 'a wide picture stays inside the view');
  assert.ok(Math.abs(aspectOf(wide) - 4) < 0.1, 'a wide picture keeps its aspect');
}

async function verifyConfirmButtons(page: Page, view: Locator): Promise<void> {
  const narrowConfirm = await page.addStyleTag({ content: '.display-confirm { max-width: 260px; }' });
  assert.ok(await view.locator('.display-confirm-actions').evaluate((row) => {
    const room = row.parentElement?.getBoundingClientRect();
    return room !== undefined && row.scrollWidth <= row.clientWidth && [...row.querySelectorAll('button')].every((button) => {
      const box = button.getBoundingClientRect();
      return box.left >= room.left - 0.5 && box.right <= room.right + 0.5;
    });
  }), 'confirmation buttons wrap within the card padding');
  await narrowConfirm.evaluate((style) => style.parentNode?.removeChild(style));
}

async function verifyChecklist(view: Locator, showFromAgent: StructuredElementsOptions['showFromAgent']): Promise<void> {
  const checklist = view.locator('.display-checklist');
  assert.equal(await checklist.getByRole('checkbox', { name: 'Run tests' }).count(), 1);
  const readingSizes = await checklist.locator('.display-checklist-label, .display-checklist-detail').evaluateAll((items) =>
    items.map((item) => ({ size: getComputedStyle(item).fontSize, left: Math.round(item.getBoundingClientRect().left) })),
  );
  const bodySize = await view.evaluate((element) => getComputedStyle(element).getPropertyValue('--type-body').trim());
  assert.deepEqual(readingSizes.map((item) => item.size), [bodySize, bodySize], 'interactive checklist instructions and details use body size');
  assert.equal(readingSizes[0]?.left, readingSizes[1]?.left, 'a checklist detail starts on the edge of its label');
  await checklist.locator('.display-checklist-detail').click();
  assert.equal(await checklist.getByRole('checkbox', { name: 'Run tests' }).isChecked(), false, 'a click on the detail ticks nothing');
  await checklist.getByRole('checkbox', { name: 'Run tests' }).click();
  await checklist.locator('.display-checklist-count', { hasText: '1/1 done' }).waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.equal(await checklist.getByRole('checkbox', { name: 'Run tests' }).evaluate((box) => box === document.activeElement), true, 'a tick keeps the keyboard focus on its box');
  const tickedList = await checklist.elementHandle();
  await showFromAgent('display-structured');
  await pollFor('the agent shows the view again', VIEW_TIMEOUT_MS, async () => ((await tickedList?.evaluate((list) => list.isConnected)) === false ? true : null));
  assert.equal(await checklist.getByRole('checkbox', { name: 'Run tests' }).isChecked(), true, 'a tick survives the agent showing the view again with the step still to do');
}

export async function verifyStructuredElements({ page, displaySelector, projectDirectory, shotPrefix, showFromAgent }: StructuredElementsOptions): Promise<void> {
  await writePictures(projectDirectory);
  const releasePictures = await holdRequests(page, PICTURE_REQUESTS);
  await showFromAgent('display-structured');
  const view = page.locator(`${displaySelector} .display-view[aria-label="Structured kit"]`);
  await view.waitFor({ timeout: VIEW_TIMEOUT_MS });
  await verifyPictureSizes(view, releasePictures);
  await verifyConfirmButtons(page, view);
  await verifyChecklist(view, showFromAgent);
  const labels = view.locator('.display-bar-label, .display-flow-node-label');
  assert.equal(await labels.count(), 6, 'the chart and flow show every platform');
  await pollFor('chart and flow labels fit without clipping their distinguishing suffixes', VIEW_TIMEOUT_MS, async () => {
    const fit = await labels.evaluateAll((items) => items.every((item) => {
      const box = item.getBoundingClientRect();
      const row = item.parentElement?.getBoundingClientRect();
      return row && box.width > 0 && item.scrollWidth <= item.clientWidth && item.scrollHeight <= item.clientHeight
        && box.top >= row.top && box.bottom <= row.bottom;
    }));
    return fit ? true : null;
  });
  const trackWidths = await view.locator('.display-bar .ui-meter').evaluateAll((meters) => meters.map((meter) => meter.clientWidth));
  assert.ok(trackWidths.length === 2 && trackWidths[0] === trackWidths[1] && trackWidths[0] > 0, 'bar tracks share one scale');
  assert.equal(await view.locator('.display-table th[data-numeric]').textContent(), 'Covered', 'numeric headers align over their values');
  assert.equal(await view.locator('.display-line-zero').count(), 1, 'a series that crosses zero draws its baseline');
  assert.deepEqual(await view.locator('.display-line-axis strong').allTextContents(), ['-12', '1.876B']);
  const values = view.locator('.display-chart details');
  await values.locator('summary').click();
  assert.equal(await values.locator('dd').last().textContent(), '1,876,000,000', 'the compact endpoint opens to the complete value');
  await values.locator('summary').click();
  const codeBox = await view.locator('.display-qr .ui-qr').boundingBox();
  assert.deepEqual([codeBox?.width, codeBox?.height], [176, 176], 'a QR code keeps one size');
  assert.equal(await view.locator('.display-qr a.display-link').getAttribute('href'), 'https://example.com/pair', 'the address in the code opens as a link under it');
  assert.equal(await view.locator('.display-choice[data-recommended] .ui-tag').textContent(), 'Recommended', 'the recommended choice says so');
  assert.equal(await view.locator('.display-choice[data-recommended] .display-choice-label').textContent(), 'Keep one storeRecommended', 'a label that ends with the mark does not repeat it');
  assert.equal(await view.locator('.display-table th').first().textContent(), '', 'a table header may be blank');
  assert.deepEqual(await view.locator('.display-table td[data-tone]').evaluateAll((cells) => cells.map((cell) => cell.getAttribute('data-tone'))), ['good', 'bad', 'bad'], 'table cells carry their tone');
  assert.equal(await view.locator('.display-table td .ui-meter').count(), 2, 'a cell with a bar draws it');
  await view.screenshot({ path: `${shotPrefix}--structured.png` });
  await showFromAgent('display-qr-too-long');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await view.count(), 1, 'a QR text over the byte limit is refused and the shown view stays');
}

async function verifyLongQuote(card: Locator): Promise<void> {
  const fold = card.locator('.display-comment-fold');
  assert.equal(await fold.locator('.display-comment-excerpt').textContent(), 'The retry hides a dead host for a full minute medium reliability (confidence 4/5)', 'a long review comment shows its gist without its markup');
  assert.ok(await fold.evaluate((block) => block.getBoundingClientRect().height <= 80), 'a folded comment stays shorter than its reply area');
  await fold.locator('summary').first().click();
  assert.equal(await fold.locator('.display-comment-body details').count(), 1, 'the opened comment keeps its own fold');
  assert.equal(await fold.locator('.display-comment-body .plan-paragraph').first().textContent(), 'medium reliability (confidence 4/5)', 'hidden notes and image marks are not drawn');
  assert.equal(await fold.locator('.display-comment-body a').first().getAttribute('href'), 'https://bot.example.com/run', 'a badge keeps its own link');
  assert.match(await card.locator('.display-comment-reply').textContent() ?? '', /<!-- agent note -->/, 'a hidden note in a drafted reply shows before approval');
  await fold.locator('summary').first().click();
}

async function typeDraft(page: Page, editor: Locator, text: string): Promise<void> {
  await editor.and(page.locator(':focus')).waitFor({ timeout: VIEW_TIMEOUT_MS });
  await editor.fill(text);
}

async function verifyCommentDrafts({ page, displaySelector, shotPrefix, showFromAgent, endAgentTurn }: Omit<StructuredElementsOptions, 'projectDirectory'> & { endAgentTurn: () => Promise<void> }): Promise<void> {
  await endAgentTurn();
  await page.locator(RUNNING_SESSION_ROW).waitFor({ state: 'detached', timeout: VIEW_TIMEOUT_MS });
  await showFromAgent('display-comments');
  const view = page.locator(`${displaySelector} .display-view[aria-label="Replies to approve"]`);
  await view.waitFor({ timeout: VIEW_TIMEOUT_MS });
  const cards = view.locator('.display-comment');
  assert.equal(await cards.count(), 2, 'each draft gets its own card');
  assert.equal(await cards.first().locator('.display-comment-quote strong').textContent(), '40 seconds', 'the quoted comment draws its Markdown');
  assert.equal(await cards.first().locator('.display-comment-reply details').evaluate((details) => (details as HTMLDetailsElement).open), false, 'collapsed details stay collapsed');
  await page.screenshot({ path: `${shotPrefix}--comments.png` });
  await verifyLongQuote(cards.nth(1));
  const startEdges = () => cards.evaluateAll((items) => items.flatMap((item) => [...item.querySelectorAll('.display-comment-heading, .display-comment-excerpt, .plan-paragraph, .display-comment-editor')]
    .filter((line) => (line as HTMLElement).offsetParent !== null && line.closest('details, li li') === null)
    .map((line) => Math.round(line.getBoundingClientRect().left + parseFloat(getComputedStyle(line).paddingLeft) + parseFloat(getComputedStyle(line).borderLeftWidth)))));
  assert.equal(new Set(await startEdges()).size, 1, 'the heading, quote and reply of every draft start at one edge');
  assert.equal(await cards.first().getByRole('link', { name: 'Reply to @sam, open thread' }).getAttribute('href'), 'https://github.com/acme/app/pull/7#discussion_r1');
  await cards.first().locator('.display-comment-reply summary').click();
  assert.equal(await cards.first().getByRole('textbox').count(), 0, 'opening folded details does not open the editor');
  await cards.first().getByRole('button', { name: 'Edit Reply to @sam, 1 of 2' }).click({ position: { x: 20, y: 12 } });
  assert.equal(new Set(await startEdges()).size, 1, 'the words stay on that edge while editing');
  const editor = cards.first().getByRole('textbox');
  await typeDraft(page, editor, `\`\`\`\nnpm run check -- ${'--flag '.repeat(40)}\n\`\`\``);
  await editor.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
  assert.equal(await editor.count(), 1, 'Escape that cancels an input method composition keeps the editor open');
  await editor.press('Escape');
  assert.ok(await cards.first().locator('.plan-code').evaluate((block) => block.scrollWidth <= block.clientWidth), 'a long code line wraps so all of it shows before approval');
  await cards.first().locator('.plan-code').click({ force: true });
  await typeDraft(page, editor, 'Only when `docs/` changes.');
  await page.screenshot({ path: `${shotPrefix}--comments-editing.png` });
  await editor.press('Escape');
  assert.equal((await cards.first().locator('.display-comment-reply .display-comment-body').textContent())?.trim(), 'Only when docs/ changes.', 'the card shows the edited text');
  await cards.nth(1).getByRole('checkbox').click();
  await cards.nth(1).getByRole('button', { name: 'Edit Reply to @sam, 2 of 2' }).click();
  await typeDraft(page, cards.nth(1).getByRole('textbox'), '');
  await cards.nth(1).getByRole('textbox').press('Escape');
  assert.equal(await cards.nth(1).getByRole('checkbox').isChecked(), false, 'clearing a skipped draft and closing it leaves it skipped');
  await view.getByRole('tab', { name: 'Notes' }).click();
  await cards.first().waitFor({ state: 'detached', timeout: VIEW_TIMEOUT_MS });
  await view.getByRole('tab', { name: 'Replies' }).click();
  assert.equal((await cards.first().locator('.display-comment-reply .display-comment-body').textContent())?.trim(), 'Only when docs/ changes.', 'an edit survives leaving the tab');
  assert.equal(await cards.nth(1).getByRole('checkbox').isChecked(), false, 'a skipped draft stays skipped after leaving the tab');
  const narrowCard = await page.addStyleTag({ content: '.display-comment { max-width: 280px; }' });
  const cardHeights = () => cards.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
  const draftHeights = await cardHeights();
  await view.getByRole('button', { name: 'Send to agent' }).click();
  await view.locator('.ui-tag', { hasText: 'Sent to agent' }).waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.deepEqual(await cards.locator('.display-comment-head .ui-tag').allTextContents(), ['Edited', 'Skipped']);
  assert.deepEqual(await cardHeights(), draftHeights, 'sending leaves every draft in place in a narrow pane');
  await narrowCard.evaluate((style) => style.parentNode?.removeChild(style));
  assert.equal(await view.getByRole('checkbox').count(), 0, 'a sent set can no longer be changed');
  await page.screenshot({ path: `${shotPrefix}--comments-sent.png` });
  await page.locator(RUNNING_SESSION_ROW).waitFor({ state: 'attached', timeout: VIEW_TIMEOUT_MS });
  await endAgentTurn();
  await page.locator(RUNNING_SESSION_ROW).waitFor({ state: 'detached', timeout: VIEW_TIMEOUT_MS });
}

async function visibleTexts(locator: Locator): Promise<string[]> {
  return locator.evaluateAll((items) => items.filter((item) => (item as HTMLElement).offsetParent !== null).map((item) => item.textContent?.trim() ?? ''));
}

export async function verifyZonedReport({ page, displaySelector, shotPrefix, showFromAgent, endAgentTurn }: Omit<StructuredElementsOptions, 'projectDirectory'> & { endAgentTurn: () => Promise<void> }): Promise<void> {
  await endAgentTurn();
  await page.locator(RUNNING_SESSION_ROW).waitFor({ state: 'detached', timeout: VIEW_TIMEOUT_MS });
  await showFromAgent('display-questions');
  const loose = page.locator(`${displaySelector} .display-view[aria-label="Two questions"]`);
  await loose.waitFor({ timeout: VIEW_TIMEOUT_MS });
  assert.deepEqual(await visibleTexts(loose.locator('.display-choice-prompt')), ['First question?'], 'questions outside a section queue too');
  assert.deepEqual(await visibleTexts(loose.locator('.display-queue-position')), ['Question 1 of 2']);
  await showFromAgent('display-zones');
  const view = page.locator(`${displaySelector} .display-view[aria-label="Zoned report"]`);
  await view.waitFor({ timeout: VIEW_TIMEOUT_MS });
  const zones = await view.locator('[data-zone]').evaluateAll((items) => items.map((item) => item.getAttribute('data-zone')));
  assert.deepEqual(zones, ['summary', 'needs', 'status', 'detail'], 'sections draw in zone order whatever order root lists them');
  assert.equal(await view.locator('.display-stack > .display-text').last().textContent(), 'Next pass at 09:22.', 'a root child that is not a section follows the sections');
  assert.equal(await view.locator('details[data-zone="detail"]').evaluate((details) => (details as HTMLDetailsElement).open), false, 'the detail zone starts collapsed');
  const needs = view.locator('[data-zone="needs"]');
  assert.equal((await needs.locator('.display-section-title .ui-tag').textContent())?.trim(), '2', 'the needs zone counts the open questions');
  assert.deepEqual(await visibleTexts(needs.locator('.display-queue-position')), ['Question 1 of 2'], 'one question shows at a time');
  assert.deepEqual(await visibleTexts(needs.locator('.display-choice-prompt')), ['Where does the credential filter go?']);
  assert.deepEqual(await visibleTexts(needs.locator('.display-choice-detail')), ['Opened after the fix merges.'], 'only the recommended option shows its detail before a pick');
  await needs.getByRole('radio', { name: /Drop it/ }).click();
  assert.deepEqual(await visibleTexts(needs.locator('.display-choice-detail')), ['Failure logs keep credentials.'], 'the picked option shows its detail instead');
  await page.screenshot({ path: `${shotPrefix}--zones.png` });
  await needs.getByRole('button', { name: 'Send to agent' }).click();
  await page.locator(RUNNING_SESSION_ROW).waitFor({ state: 'attached', timeout: VIEW_TIMEOUT_MS });
  await pollFor('the next question shows once the first is answered', VIEW_TIMEOUT_MS, async () => ((await visibleTexts(needs.locator('.display-queue-position'))).join() === 'Question 2 of 2' ? true : null));
  assert.deepEqual(await visibleTexts(needs.locator('.display-choice-prompt')), ['Where does the credential filter go?', 'Delete the failure log?'], 'the answered question stays as a one-line summary above the next');
  assert.equal(await needs.locator('.display-choices-block[data-compact] .display-choice').count(), 0, 'the answered question drops its options');
  const status = view.locator('[data-zone="status"]');
  assert.equal(await status.locator('.display-table-detail').count(), 0, 'row detail starts closed');
  await status.getByRole('button', { name: '#6947' }).click();
  assert.equal(await status.locator('.display-table-detail').textContent(), 'Waits on a re-review and the code owner.', 'a row with detail opens it under the row');
  await page.screenshot({ path: `${shotPrefix}--zones-answered.png` });
  await endAgentTurn();
  await page.locator(RUNNING_SESSION_ROW).waitFor({ state: 'detached', timeout: VIEW_TIMEOUT_MS });
  assert.equal(AgentDisplayRequest.safeParse(DISPLAY_REQUEST_BY_COMMAND.get('display-zones-repeated')).success, false, 'a view repeating a zone is refused');
  await verifyCommentDrafts({ page, displaySelector, shotPrefix, showFromAgent, endAgentTurn });
}
