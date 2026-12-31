import assert from 'node:assert/strict';
import type { Locator, Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const PANE_TIMEOUT_MS = 5000;
const REFUSAL_SETTLE_MS = 800;

interface ExplainOptions {
  page: Page;
  displaySelector: string;
  shotPrefix: string;
  showFromAgent: (command: string) => Promise<void>;
}

async function verifyCodeCopy(page: Page, view: Locator): Promise<void> {
  const isChromium = page.context().browser()?.browserType().name() === 'chromium';
  if (isChromium) await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copyButton = view.locator('.display-code-head').getByRole('button', { name: 'Copy code' });
  const buttonBoxBefore = await copyButton.boundingBox();
  await copyButton.click();
  await view.locator('.display-code-head .ui-copy-status', { hasText: /Copied|Copy failed/ }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await copyButton.boundingBox(), buttonBoxBefore, 'the copy status appears without moving the Copy button');
  if (!isChromium) return;
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'function placeBoardTitle(slot) {\n  if (!slot) {\n    return;\n  }\n}', 'Copy puts the code without line numbers on the clipboard');
}

async function verifyDiffs({ page, shotPrefix, showFromAgent }: ExplainOptions, view: Locator): Promise<void> {
  const changedLines = (lineType: string) => view.locator(`.review-diff-body [data-line][data-line-type="${lineType}"]`);
  await view.getByRole('tab', { name: 'Diff', exact: true }).click();
  await changedLines('change-addition').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal((await changedLines('change-addition').textContent())?.trimEnd(), '  const tax = subtotal * rate;', 'the diff draws its added line');
  assert.equal((await view.locator('.review-diff-body [data-line="45"]').textContent())?.trim(), 'return roundCents(subtotal + tax);', 'an empty context line keeps its line number');
  assert.equal(await view.locator('.display-diff-head').textContent(), 'src/invoice.js+1-1', 'the header reads its path and counts from the patch');
  await page.screenshot({ path: `${shotPrefix}--explain-diff.png` });
  await view.getByRole('tab', { name: 'Second fix' }).click();
  await view.locator('.display-diff-head', { hasText: 'src/tax.js+2-1' }).waitFor({ timeout: PANE_TIMEOUT_MS });
  await pollFor('a tab holding another diff draws that diff', PANE_TIMEOUT_MS, async () => ((await changedLines('change-addition').count()) === 2 ? true : null));
  await showFromAgent('display-diff-malformed');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await view.count(), 1, 'a diff with no file header is refused and the shown view stays');
}

async function textEdgesOf(items: Locator): Promise<number[]> {
  const edges = await items.evaluateAll((elements) => elements.filter((element) => element.checkVisibility()).map((element) => {
    const text = document.createRange();
    text.selectNodeContents(element);
    return Math.round(text.getClientRects()[0]?.left ?? -1);
  }));
  return [...new Set(edges)];
}

async function verifyTree({ page, shotPrefix }: ExplainOptions, view: Locator): Promise<void> {
  await view.getByRole('tab', { name: 'Tree' }).click();
  await view.locator('.display-tree').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await view.locator('.display-tree > .display-tree-item').count(), 2, 'the tree has its two roots');
  assert.equal(await view.locator('.display-tree-children .display-tree-children .display-tree-label').textContent(), 'session-displays.ts', 'depth nests the file two levels down');
  const treeDetail = view.locator('.display-tree .display-detail-text');
  assert.equal(await treeDetail.isVisible(), false, 'a tree detail stays hidden until opened');
  await view.locator('.display-tree .ui-disclosure-summary').click();
  await treeDetail.waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.equal(await treeDetail.locator('a.display-link[target="_blank"]').getAttribute('href'), 'https://zod.dev/api', 'an address in a detail opens as a link, its closing full stop left out');
  assert.equal((await textEdgesOf(view.locator('.display-tree > .display-tree-item > .display-tree-node > .display-tree-label'))).length, 1, 'a root with children and a root without start on one edge');
  assert.equal((await textEdgesOf(view.locator('.display-tree-item:has(> .display-detail) :is(.display-tree-label, .display-detail-text)'))).length, 1, 'a tree detail opens on the edge of its label');
  await page.screenshot({ path: `${shotPrefix}--explain-tree.png` });
}

async function verifyTimeline({ page, shotPrefix }: ExplainOptions, view: Locator): Promise<void> {
  await view.getByRole('tab', { name: 'Timeline' }).click();
  await view.locator('.display-timeline').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await view.locator('.display-timeline-event').evaluateAll((events) => events.map((event) => event.getAttribute('data-tone'))), ['neutral', 'bad', 'good'], 'each event keeps its tone');
  assert.equal(await view.locator('.display-timeline .display-detail-text').isVisible(), false, 'an event detail stays hidden until opened');
  await view.locator('.display-timeline .ui-disclosure-summary').click();
  await view.locator('.display-timeline .display-detail-text').waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.equal((await textEdgesOf(view.locator('.display-timeline :is(.display-timeline-label, .display-detail-text)'))).length, 1, 'every event label and the open detail start on one edge');
  await page.screenshot({ path: `${shotPrefix}--explain-timeline.png` });
}

export async function verifyExplainElements(options: ExplainOptions): Promise<void> {
  const { page, displaySelector, shotPrefix, showFromAgent } = options;
  await showFromAgent('display-explain');
  const view = page.locator(`${displaySelector} .display-view[aria-label="Explain kit"]`);
  await view.waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await view.locator('.display-flow-node').count(), 6, 'the flow draws every box');
  assert.equal(await view.locator('.display-flow-edge').count(), 5, 'the flow draws every arrow');
  const nodeTops = await view.locator('.display-flow-node').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)));
  assert.equal(new Set(nodeTops).size, 3, 'the flow lays its boxes out in three rows');
  const flowDetail = view.locator('.display-flow-detail');
  assert.equal(await flowDetail.isVisible(), false, 'a flow detail stays hidden until its box is clicked');
  await view.getByRole('button', { name: 'Server maps status' }).click();
  await flowDetail.waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.equal(await view.getByRole('button', { name: 'Server maps status' }).getAttribute('aria-expanded'), 'true', 'the clicked box reads as open');
  await page.screenshot({ path: `${shotPrefix}--explain-flow.png` });
  await view.getByRole('button', { name: 'Server maps status' }).click();
  await flowDetail.waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await view.getByRole('tab', { name: 'Compare' }).click();
  await view.locator('.display-compare').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await view.locator('.display-compare-side').evaluateAll((sides) => sides.map((side) => side.getAttribute('data-tone'))), ['bad', 'good'], 'compare shows two toned sides');
  assert.equal(await view.locator('.display-callout[data-tone="good"] .display-callout-title').textContent(), 'Tools stay on keys', 'a callout sits inside the after side');
  await page.screenshot({ path: `${shotPrefix}--explain-compare.png` });
  await view.getByRole('tab', { name: 'Code' }).click();
  const markedRow = view.locator('.display-code-row[data-marked]');
  await markedRow.waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await markedRow.locator('.display-code-number').textContent(), '413', 'the marked line keeps its file line number');
  assert.equal(await view.locator('.display-code-note').textContent(), '1Boards screen: the island floats', 'the note carries the pin of its mark');
  await verifyCodeCopy(page, view);
  await page.screenshot({ path: `${shotPrefix}--explain-code.png` });
  await verifyDiffs(options, view);
  await verifyTree(options, view);
  await verifyTimeline(options, view);
}
