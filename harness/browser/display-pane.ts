import '../support/disable-telemetry.ts';
import '../support/git-local-env.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { createServer } from 'vite';
import { controlReplyOf } from './boards.ts';
import { readRefusedPreviewBasePath, verifyFilePageElementPicker, verifyPortPageElementPicker } from './display-element-picker.ts';
import { CARD_REGISTRY_URL, readGrid } from './probe.ts';
import { pollFor } from './review-changes.ts';
import { LINK_ROW_NUMBER } from './frame-core.ts';
const PANE_TIMEOUT_MS = 5000;
const REFUSAL_SETTLE_MS = 800;
const DISPLAY_PANE = '#focus-pane-display';
const TERMINAL_INPUT = '#focus-pane-terminal textarea';
const EDITED_PAGE = '<!doctype html><div style="height:300px"><p id="draft"></p></div><script type="module" src="./edited.js"></script>';
const LINE_END_KEY = process.platform === 'darwin' ? 'Meta+ArrowRight' : 'End';
interface DisplayPaneOptions {
  page: Page;
  sessionId: string;
  projectDirectory: string;
  shotPrefix: string;
}
async function sendAgentCommand(page: Page, command: string): Promise<void> {
  await page.locator(TERMINAL_INPUT).focus();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

async function isTerminalFocused(page: Page): Promise<boolean> {
  return page.evaluate((terminalInput) => document.activeElement === document.querySelector(terminalInput), TERMINAL_INPUT);
}

async function statValues(page: Page): Promise<string[]> {
  return page.locator(`${DISPLAY_PANE} .display-stat-value`).allTextContents();
}

async function viewOffsetFromPaneTop(page: Page): Promise<number> {
  const paneBox = await page.locator(DISPLAY_PANE).boundingBox();
  const viewBox = await page.locator(`${DISPLAY_PANE} .display-view`).boundingBox();
  assert.ok(paneBox && viewBox, 'the pane and its view have boxes');
  return viewBox.y - paneBox.y;
}

async function verifyComposedView(page: Page): Promise<void> {
  const view = page.locator(`${DISPLAY_PANE} .display-view`);
  await view.waitFor();
  assert.ok(await viewOffsetFromPaneTop(page) < 40, 'the view starts at the top of the pane, not pinned to its bottom');
  assert.deepEqual(await statValues(page), ['4,812'], 'the metric shows the posted value');
  assert.equal(await view.locator('.display-grid .display-card[aria-label="Launch"] .ui-tag').textContent(), 'deploy ok', 'a card in a grid holds its badge');
  assert.equal(await view.locator('.display-progress .ui-meter').getAttribute('aria-valuenow'), '70', 'the progress meter shows its share');
  assert.equal(await view.locator('.display-stack[data-direction="row"] .display-line-stroke').count(), 1, 'a row stack holds the line chart');
  assert.equal(await view.locator('.display-table tbody tr').count(), 2, 'the table shows its rows');
  assert.equal(await view.locator('.display-bar').count(), 2, 'the first tab shows the bar chart');
  assert.deepEqual(await view.locator('.display-chart-title').allTextContents(), ['Signups per day', 'Signups by channel, %'], 'each chart shows what it measures above its plot');
  await view.getByRole('tab', { name: 'Notes' }).click();
  await view.locator('.display-text', { hasText: 'Paid signups dipped' }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await view.locator('.display-bar').count(), 0, 'switching tabs swaps the panel');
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

async function verifyDiffs(page: Page, view: Locator, shotPrefix: string): Promise<void> {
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
  await sendAgentCommand(page, 'display-diff-malformed');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await view.count(), 1, 'a diff with no file header is refused and the shown view stays');
}

async function verifyExplainElements(page: Page, shotPrefix: string): Promise<void> {
  await sendAgentCommand(page, 'display-explain');
  const view = page.locator(`${DISPLAY_PANE} .display-view[aria-label="Explain kit"]`);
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
  await verifyDiffs(page, view, shotPrefix);
  await view.getByRole('tab', { name: 'Tree' }).click();
  await view.locator('.display-tree').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await view.locator('.display-tree > .display-tree-item').count(), 2, 'the tree has its two roots');
  assert.equal(await view.locator('.display-tree-children .display-tree-children .display-tree-label').textContent(), 'session-displays.ts', 'depth nests the file two levels down');
  const treeDetail = view.locator('.display-tree .display-detail-text');
  assert.equal(await treeDetail.isVisible(), false, 'a tree detail stays hidden until opened');
  await view.locator('.display-tree .display-detail-summary').click();
  await treeDetail.waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.equal(await treeDetail.locator('a.display-link[target="_blank"]').getAttribute('href'), 'https://zod.dev/api', 'an address in a detail opens as a link, its closing full stop left out');
  await page.screenshot({ path: `${shotPrefix}--explain-tree.png` });
  await view.getByRole('tab', { name: 'Timeline' }).click();
  await view.locator('.display-timeline').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await view.locator('.display-timeline-event').evaluateAll((events) => events.map((event) => event.getAttribute('data-tone'))), ['neutral', 'bad', 'good'], 'each event keeps its tone');
  assert.equal(await view.locator('.display-timeline .display-detail-text').isVisible(), false, 'an event detail stays hidden until opened');
  await page.screenshot({ path: `${shotPrefix}--explain-timeline.png` });
}

async function writePictures(projectDirectory: string): Promise<void> {
  const sharp = (await import('sharp')).default;
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#f84d4c' } }).png().toFile(path.join(projectDirectory, 'display-before.png'));
  await sharp({ create: { width: 320, height: 180, channels: 3, background: '#3fb950' } }).png().toFile(path.join(projectDirectory, 'display-after.png'));
}

async function verifyImages(page: Page, projectDirectory: string, shotPrefix: string): Promise<void> {
  await writePictures(projectDirectory);
  await sendAgentCommand(page, 'display-image');
  const view = page.locator(`${DISPLAY_PANE} .display-view[aria-label="Pictures"]`);
  await view.waitFor({ timeout: PANE_TIMEOUT_MS });
  const pictures = view.locator('.display-compare .display-image-picture');
  assert.equal(await pictures.count(), 2, 'the compare holds both pictures');
  const reservedHeights = await pictures.evaluateAll((images) => images.map((image) => Math.round(image.getBoundingClientRect().height)));
  await pollFor('both pictures load from the asset route', PANE_TIMEOUT_MS, async () => ((await pictures.evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth === 320))) ? true : null));
  const loadedHeights = await pictures.evaluateAll((images) => images.map((image) => Math.round(image.getBoundingClientRect().height)));
  assert.deepEqual(loadedHeights, reservedHeights, 'each picture reserves its height before it loads');
  const firstBox = await pictures.first().boundingBox();
  assert.ok(firstBox && Math.abs(firstBox.width / firstBox.height - 320 / 180) < 0.05, 'a picture keeps its aspect ratio');
  assert.equal(await pictures.first().getAttribute('alt'), 'Before picture', 'a picture carries its alt');
  await page.screenshot({ path: `${shotPrefix}--images.png` });
  await sendAgentCommand(page, 'display-image-missing');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await view.count(), 1, 'a missing picture is refused and the shown view stays');
  await verifyPictureRecovery({ page, displaySelector: DISPLAY_PANE, shotPrefix, showPictures: () => sendAgentCommand(page, 'display-image') });
}

interface PictureRecoveryOptions {
  page: Page;
  displaySelector: string;
  shotPrefix: string;
  showPictures: () => Promise<void>;
}

const PICTURE_REQUESTS = '**/whiteboards/assets/**';
const UPLOAD_REQUESTS = '**/upload/**';
const SLOW_PICTURE_MS = 2000;
const PICTURE_AFTER_WAKE_MS = 5000;

type TransferFate = 'pass' | 'hang' | 'close';

interface TransferControls {
  setFate: (fate: TransferFate) => Promise<void>;
  serverFrames: () => Promise<string[]>;
  release: () => Promise<void>;
}

type TransferControlledWindow = Window & typeof globalThis & { transferFate: TransferFate; transferFrames: string[]; OriginalWebSocket: typeof WebSocket };

async function controlTransfers(page: Page): Promise<TransferControls> {
  const silentServer = net.createServer((connection) => { connection.on('error', () => {}); });
  await new Promise<void>((resolve) => { silentServer.listen(0, '127.0.0.1', resolve); });
  const silentPort = (silentServer.address() as AddressInfo).port;
  const closedPort = await freePort();
  await page.evaluate((portByFate) => {
    const controlled = window as TransferControlledWindow;
    controlled.transferFate = 'pass';
    controlled.transferFrames = [];
    controlled.OriginalWebSocket = window.WebSocket;
    window.WebSocket = class extends controlled.OriginalWebSocket {
      constructor(address: string | URL) {
        const url = new URL(address);
        const isTransfer = url.pathname === '/transfer';
        if (isTransfer && controlled.transferFate !== 'pass') url.port = String(portByFate[controlled.transferFate]);
        super(url);
        if (isTransfer) this.addEventListener('message', (event) => { controlled.transferFrames.push(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data)); });
      }
    };
  }, { hang: silentPort, close: closedPort });
  return {
    setFate: (fate) => page.evaluate((nextFate) => { (window as TransferControlledWindow).transferFate = nextFate; }, fate),
    serverFrames: () => page.evaluate(() => (window as TransferControlledWindow).transferFrames),
    release: async () => {
      await page.evaluate(() => { window.WebSocket = (window as TransferControlledWindow).OriginalWebSocket; });
      silentServer.close();
    },
  };
}

async function arePicturesDrawn(pictures: Locator): Promise<true | null> {
  const isEveryPictureDrawn = await pictures.evaluateAll((images) => images.length === 2 && images.every((image) => (image as HTMLImageElement).naturalWidth === 320));
  return isEveryPictureDrawn ? true : null;
}

async function verifyPictureRecovery({ page, displaySelector, shotPrefix, showPictures }: PictureRecoveryOptions): Promise<void> {
  const view = page.locator(`${displaySelector} .display-view[aria-label="Pictures"]`);
  const pictures = view.locator('.display-image-picture');
  const statuses = view.locator('.display-image-status');
  const waitForStatus = (text: string) => pollFor(`both frames read ${text}`, PANE_TIMEOUT_MS, async () => ((await statuses.filter({ visible: true }).allTextContents()).join('|') === `${text}|${text}` ? true : null));

  const returnToPage = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const transfers = await controlTransfers(page);

  await page.route(PICTURE_REQUESTS, () => {});
  await transfers.setFate('hang');
  await showPictures();
  await view.waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--pictures-hanging.png` });
  await waitForStatus('Loading picture');
  await transfers.setFate('pass');
  await returnToPage();
  await pollFor('pictures whose requests hung draw on return to the page', PANE_TIMEOUT_MS, () => arePicturesDrawn(pictures));
  assert.equal(await statuses.filter({ visible: true }).count(), 0, 'a drawn picture has no status');

  await showPictures();
  await waitForStatus('Loading picture');
  await pollFor('pictures draw by themselves while every ordinary request hangs', PICTURE_AFTER_WAKE_MS, () => arePicturesDrawn(pictures));
  const drawnOverSocket = await pictures.evaluateAll((images) => images.map((image) => (image as HTMLImageElement).src.startsWith('blob:')));
  assert.deepEqual(drawnOverSocket, [true, true], 'both pictures arrived over their own socket');
  await page.unroute(PICTURE_REQUESTS);

  await transfers.setFate('hang');
  await page.route(PICTURE_REQUESTS, async (route) => {
    await new Promise((resolve) => { setTimeout(resolve, SLOW_PICTURE_MS); });
    await route.continue().catch(() => {});
  });
  await showPictures();
  await waitForStatus('Loading picture');
  await returnToPage();
  await pollFor('a slow picture still draws when the operator returns while it downloads', PANE_TIMEOUT_MS, () => arePicturesDrawn(pictures));
  await page.unroute(PICTURE_REQUESTS);
  const frameHeights = () => view.locator('.display-image').evaluateAll((frames) => frames.map((frame) => Math.round(frame.getBoundingClientRect().height)));
  const drawnHeights = await frameHeights();

  await transfers.setFate('close');
  await page.route(PICTURE_REQUESTS, (route) => route.abort());
  await showPictures();
  await waitForStatus('Picture did not load. Trying again.');
  assert.deepEqual(await frameHeights(), drawnHeights, 'a frame keeps the size of its picture after a failed request');
  await page.screenshot({ path: `${shotPrefix}--pictures-failed.png` });
  await transfers.setFate('pass');
  await pollFor('pictures whose requests failed draw by themselves', PANE_TIMEOUT_MS, () => arePicturesDrawn(pictures));
  await page.unroute(PICTURE_REQUESTS);
  await page.screenshot({ path: `${shotPrefix}--pictures-recovered.png` });
  await transfers.release();
}

async function verifyPhoneUpload(page: Page): Promise<void> {
  const transfers = await controlTransfers(page);
  await page.route(UPLOAD_REQUESTS, () => {});
  await page.locator('.phone-file-picker').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.alloc(300_000, 0x41) });
  const [reply, body] = await pollFor('the server confirms the file while every ordinary upload hangs', PICTURE_AFTER_WAKE_MS, async () => {
    const frames = await transfers.serverFrames();
    return frames.length >= 2 ? frames : null;
  });
  assert.equal(JSON.parse(reply ?? '').status, 200);
  assert.equal(JSON.parse(body ?? '').ok, true);
  await transfers.release();
  await page.unroute(UPLOAD_REQUESTS);
}

interface LivePageOptions extends DisplayPaneOptions {
  displaySelector: string;
  showFromAgent: (command: string) => Promise<void>;
}

async function freePort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve) => { listener.listen(0, '127.0.0.1', resolve); });
  const { port } = listener.address() as AddressInfo;
  await new Promise((resolve) => { listener.close(resolve); });
  return port;
}

async function verifyRunningApp({ page, sessionId, displaySelector, showFromAgent, projectDirectory, shotPrefix }: LivePageOptions): Promise<void> {
  const appDirectory = path.join(projectDirectory, 'display-app');
  const labelPath = path.join(appDirectory, 'label.js');
  fs.mkdirSync(appDirectory, { recursive: true });
  fs.writeFileSync(path.join(appDirectory, 'index.html'), '<!doctype html><body><input aria-label="Draft"><p id="label"></p><script type="module" src="./main.js"></script>');
  fs.writeFileSync(path.join(appDirectory, 'main.js'), "import { label } from './label.js';\nconst show = (text) => { document.getElementById('label').textContent = text; };\nshow(label);\nimport.meta.hot.accept('./label.js', (updated) => show(updated.label));\n");
  fs.writeFileSync(labelPath, "export const label = 'app running';\n");
  const port = await freePort();
  const updateAddresses: string[] = [];
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => { if (String(payload).includes('"type":"update"')) updateAddresses.push(socket.url()); });
  });
  await showFromAgent(`display-port-${port}`);
  const appFrame = page.locator(`${displaySelector} .display-view[aria-label="Live app"] .display-page-frame`);
  const basePath = await readRefusedPreviewBasePath(page, sessionId, port);
  const app = await createServer({ configFile: false, root: appDirectory, base: basePath, cacheDir: path.join(appDirectory, '.vite'), logLevel: 'error', server: { host: '127.0.0.1', port, strictPort: true } });
  await app.listen();
  try {
    await showFromAgent(`display-port-${port}`);
    const runningApp = page.locator(`${displaySelector} .display-view[aria-label="Live app"]`).frameLocator('.display-page-frame');
    await runningApp.getByText('app running').waitFor({ timeout: PANE_TIMEOUT_MS });
    await runningApp.getByRole('textbox', { name: 'Draft' }).fill('kept while editing');
    await pollFor('the app opens its hot reload socket', PANE_TIMEOUT_MS, async () => (app.ws.clients.size > 0 ? true : null));
    fs.writeFileSync(labelPath, "export const label = 'app edited';\n");
    await runningApp.getByText('app edited').waitFor({ timeout: PANE_TIMEOUT_MS });
    assert.equal(await runningApp.getByRole('textbox', { name: 'Draft' }).inputValue(), 'kept while editing', 'a hot update keeps what the operator typed');
    assert.deepEqual(updateAddresses.map((address) => new URL(address).host), [new URL(page.url()).host], "the update arrives through the dashboard's own address");
    await verifyPortPageElementPicker(page, sessionId, displaySelector, runningApp, `${shotPrefix}--element-picker-bar.png`);
    await page.screenshot({ path: `${shotPrefix}--live-app.png` });
    await showFromAgent('display-page');
    await appFrame.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
    await pollFor('the hot reload socket ends with its display', PANE_TIMEOUT_MS, async () => (app.ws.clients.size === 0 ? true : null));
  } finally {
    await app.close();
  }
}

async function verifySavedPageReloads(page: Page, variants: Locator, pageDirectory: string): Promise<void> {
  await variants.getByRole('tab', { name: 'Side by side' }).click();
  const editedPage = variants.frameLocator('.display-page-frame[title="Page being edited"]');
  const siblingPage = variants.frameLocator('.display-page-frame[title="Page left alone"]');
  const editedFrame = variants.locator('.display-page-frame[title="Page being edited"]');
  await editedPage.getByText('first draft').waitFor({ timeout: PANE_TIMEOUT_MS });
  await siblingPage.getByRole('textbox', { name: 'Note' }).fill('typed in the sibling');
  const fittedHeight = await pollFor('the edited page is fitted', PANE_TIMEOUT_MS, async () => {
    const height = (await editedFrame.boundingBox())?.height ?? 0;
    return height >= 300 ? height : null;
  });
  const watchedHeights = page.evaluate((frameSelector) => new Promise<number[]>((resolve) => {
    const heights: number[] = [];
    const startedAt = performance.now();
    const sample = (): void => {
      heights.push(...[...document.querySelectorAll(frameSelector)].map((frame) => frame.getBoundingClientRect().height).filter((height) => height > 0));
      if (performance.now() - startedAt > 2500) {
        resolve([...new Set(heights)]);
        return;
      }
      requestAnimationFrame(sample);
    };
    sample();
  }), '.display-page-frame[title="Page being edited"]');
  fs.writeFileSync(path.join(pageDirectory, 'edited.js'), "document.getElementById('draft').textContent = 'second draft';");
  await editedPage.getByText('second draft').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await watchedHeights, [fittedHeight], 'the saved page reloads without its frame changing height');
  fs.writeFileSync(path.join(pageDirectory, 'edited.html'), EDITED_PAGE.replace('</p>', '</p><b>saved markup</b>'));
  await editedPage.getByText('saved markup').waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await siblingPage.getByRole('textbox', { name: 'Note' }).inputValue(), 'typed in the sibling', 'the page beside it is left alone');
  assert.equal(await variants.getByRole('tab', { name: 'Side by side' }).getAttribute('aria-selected'), 'true', 'the chosen tab stays chosen');
}

async function verifyLivePages(options: LivePageOptions): Promise<void> {
  const { page, displaySelector, showFromAgent, projectDirectory, shotPrefix } = options;
  const pageDirectory = path.join(projectDirectory, 'display-page');
  fs.mkdirSync(pageDirectory, { recursive: true });
  fs.writeFileSync(path.join(pageDirectory, 'index.html'), '<!doctype html><link rel="stylesheet" href="./look.css"><button id="add">Add row</button><input aria-label="Name"><ul id="rows"></ul><script type="module" src="./counter.js"></script>');
  fs.writeFileSync(path.join(pageDirectory, 'look.css'), 'ul{margin:0;padding:0;list-style:none}li{margin:0;height:100px}');
  fs.writeFileSync(path.join(pageDirectory, 'counter.js'), "document.getElementById('add').addEventListener('click', () => { const row = document.createElement('li'); row.textContent = 'row'; document.getElementById('rows').append(row); });");
  await showFromAgent('display-page');
  const view = page.locator(`${displaySelector} .display-view[aria-label="Live page"]`);
  const frame = view.locator('.display-page-frame');
  await frame.waitFor({ timeout: PANE_TIMEOUT_MS });
  const frameHeight = async () => Math.round((await frame.boundingBox())?.height ?? 0);
  const livePage = view.frameLocator('.display-page-frame');
  const contentHeight = () => livePage.locator('html').evaluate((root) => Math.ceil(root.getBoundingClientRect().height));
  await pollFor('the frame shrinks to a short page', PANE_TIMEOUT_MS, async () => ((await frameHeight()) < 100 && (await frameHeight()) === (await contentHeight()) ? true : null));
  await livePage.getByRole('textbox', { name: 'Name' }).fill('typed in the pane');
  assert.equal(await livePage.getByRole('textbox', { name: 'Name' }).inputValue(), 'typed in the pane', 'the page takes typing inside the pane');
  await livePage.getByRole('button', { name: 'Add row' }).click();
  await livePage.getByRole('button', { name: 'Add row' }).click();
  await pollFor('the frame grows with its content', PANE_TIMEOUT_MS, async () => ((await contentHeight()) > 200 && (await frameHeight()) === (await contentHeight()) ? true : null));
  await verifyFilePageElementPicker(page, displaySelector, livePage, async () => { await showFromAgent('\u0015'); });
  await page.screenshot({ path: `${shotPrefix}--live-page.png` });
  fs.writeFileSync(path.join(pageDirectory, 'look.css'), 'html,body{height:100%;background:#0e0d15;color:#e8e5ef}body{padding:0;overflow:auto}ul{margin:0;padding:0;list-style:none}li{margin:0;height:300px}');
  await pollFor('the saved page reloads', PANE_TIMEOUT_MS, async () => ((await livePage.getByRole('listitem').count()) === 0 ? true : null));
  await livePage.getByRole('button', { name: 'Add row' }).click();
  await livePage.getByRole('button', { name: 'Add row' }).click();
  await pollFor('a page pinned to its viewport height shows all its content', PANE_TIMEOUT_MS, async () => ((await frameHeight()) > 600 ? true : null));
  await page.screenshot({ path: `${shotPrefix}--own-background.png` });
  const paneLeft = (await page.locator(`${displaySelector} .display-pane-content`).boundingBox())?.x;
  const titleLeft = (await view.locator('.display-view-title').boundingBox())?.x;
  assert.equal((await frame.boundingBox())?.x, paneLeft, 'a page paints its own background up to the edge of the pane');
  assert.equal((await livePage.locator('#rows').boundingBox())?.x, titleLeft, 'the content of a page lines up with the title above it');
  fs.writeFileSync(path.join(pageDirectory, 'look.css'), 'body{margin:0;padding:0}ul{margin:0;padding:0;width:100vw;height:50px}');
  await pollFor('a page sized to its viewport fits without scrolling sideways', PANE_TIMEOUT_MS, async () => livePage.locator('html').evaluate((root) => (document.getElementById('rows')?.offsetHeight === 50 && root.scrollWidth === root.clientWidth ? true : null)));
  assert.equal((await frame.boundingBox())?.width, (await page.locator(`${displaySelector} .display-pane-content`).boundingBox())?.width, 'a short page fills the whole width of the pane');
  await showFromAgent('display-page-ambiguous');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await view.count(), 1, 'a page naming both a path and a port is refused and the shown view stays');
  fs.writeFileSync(path.join(pageDirectory, 'full.html'), '<!doctype html><style>body{min-height:100vh;padding:24px}button{transition:background .05s}button.on{background:red}</style><button onclick="this.classList.toggle(\'on\')">Toggle</button>');
  fs.writeFileSync(path.join(pageDirectory, 'edited.html'), EDITED_PAGE);
  fs.writeFileSync(path.join(pageDirectory, 'edited.js'), "document.getElementById('draft').textContent = 'first draft';");
  fs.writeFileSync(path.join(pageDirectory, 'sibling.html'), '<!doctype html><input aria-label="Note">');
  await showFromAgent('display-page-tabs');
  const variants = page.locator(`${displaySelector} .display-view[aria-label="Page variants"]`);
  await variants.getByRole('tab', { name: 'Full height' }).click();
  const toggle = variants.frameLocator('.display-page-frame').getByRole('button', { name: 'Toggle' });
  await toggle.waitFor({ timeout: PANE_TIMEOUT_MS });
  const fullHeightFrame = variants.locator('.display-page-frame');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  const heightBeforeTransitions = (await fullHeightFrame.boundingBox())?.height;
  for (let press = 0; press < 4; press += 1) {
    await toggle.click();
    await page.waitForTimeout(150);
  }
  assert.equal((await fullHeightFrame.boundingBox())?.height, heightBeforeTransitions, 'a page as tall as its viewport does not grow with every transition');
  await verifySavedPageReloads(page, variants, pageDirectory);
  await page.screenshot({ path: `${shotPrefix}--saved-page.png` });
  await verifyRunningApp(options);
}

async function verifySurfacedDoc(page: Page, projectDirectory: string, shotPrefix: string): Promise<void> {
  const editor = page.locator(`${DISPLAY_PANE} .display-doc-editor`);
  const notesPath = path.join(projectDirectory, 'display-notes.md');
  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-view`).count(), 0, 'the surfaced doc replaces the view as the pane holds one item');
  await page.screenshot({ path: `${shotPrefix}--doc-editing.png` });
  await typeIntoDoc(page, DISPLAY_PANE, ' Edited in the pane.');
  await editor.locator('.doc-editor-status-text', { hasText: /^Saved$/ }).waitFor({ timeout: PANE_TIMEOUT_MS });
  await pollFor('saving writes the surfaced doc', PANE_TIMEOUT_MS, async () => (fs.readFileSync(notesPath, 'utf8').includes('Edited in the pane.') ? true : null));

  await typeIntoDoc(page, DISPLAY_PANE, ' Typed before the next show.');
  await sendAgentCommand(page, 'display-post');
  await page.locator(`${DISPLAY_PANE} .display-view`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await editor.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes('Typed before the next show.'), 'the next show saves the open doc before replacing it');

  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await typeIntoDoc(page, DISPLAY_PANE, ' Lost to a rewrite.');
  fs.writeFileSync(notesPath, '# Rewritten by the agent\n');
  await sendAgentCommand(page, 'display-post');
  await page.getByRole('button', { name: 'Discard', exact: true }).waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await editor.count(), 1, 'a save that fails before the next show keeps the editor open behind the discard question');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.locator(`${DISPLAY_PANE} .display-view`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.locator('#header-error-notice').getByRole('button', { name: 'Dismiss' }).click();

  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await typeIntoDoc(page, DISPLAY_PANE, ' Typed before closing.');
  await page.locator('.pane-group[data-pane="display"] [data-action="close-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes('Typed before closing.'), 'closing mid-edit saves the typed text first');

  await sendAgentCommand(page, 'doc-surface');
  await editor.waitFor({ timeout: PANE_TIMEOUT_MS });
  await editor.locator('[data-action="close-doc-editor"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
}

async function terminalRowsOf(page: Page, sessionId: string): Promise<number> {
  const reading = await page.evaluate(readGrid, { sessionId, registryUrl: CARD_REGISTRY_URL });
  assert.ok(reading, 'the session card carries a terminal');
  return reading.rows;
}

const LINK_DRAG_PX = 60;
const PHONE_TERMINAL_INPUT = '.phone-card-slot textarea.xterm-helper-textarea';

async function isPhoneKeyboardUp(page: Page): Promise<boolean> {
  return page.locator(PHONE_TERMINAL_INPUT).evaluate((terminalInput) => document.activeElement === terminalInput);
}

async function putPhoneKeyboardDown(page: Page): Promise<void> {
  await page.locator(PHONE_TERMINAL_INPUT).blur();
}

async function linkPositionOf(page: Page, screen: Locator, sessionId: string): Promise<{ x: number; y: number }> {
  const screenBox = await screen.boundingBox();
  assert.ok(screenBox);
  const rowHeight = screenBox.height / await terminalRowsOf(page, sessionId);
  return { x: 40, y: (LINK_ROW_NUMBER - 0.5) * rowHeight };
}

async function tapDisplayLink(page: Page, sessionId: string): Promise<void> {
  const screen = page.locator('.phone-card-slot .xterm-screen').first();
  await putPhoneKeyboardDown(page);
  await screen.tap({ position: { x: 40, y: 4 } });
  assert.equal(await isPhoneKeyboardUp(page), true, 'a tap beside a link opens the keyboard');
  await page.locator(PHONE_TERMINAL_INPUT).evaluate((terminalInput) => {
    terminalInput.addEventListener('focus', () => { document.documentElement.dataset.harnessLinkTapFocus = 'yes'; });
  });
  await pollFor('a tap on the display link opens the Display screen', PANE_TIMEOUT_MS, async () => {
    if (await page.locator(PHONE_DISPLAY).isVisible()) return true;
    await putPhoneKeyboardDown(page);
    await page.evaluate(() => { delete document.documentElement.dataset.harnessLinkTapFocus; });
    await screen.tap({ position: await linkPositionOf(page, screen, sessionId) });
    assert.equal(await page.locator('.phone-card-slot .terminal-link-popup').first().isVisible(), false, 'a tap on the display link shows no popup on the way');
    return null;
  });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.harnessLinkTapFocus ?? null), null, 'a tap on a link leaves the keyboard down');
}

async function clickDisplayLink(page: Page, sessionId: string, shotPath: string): Promise<void> {
  const screen = page.locator('#focus-pane-terminal .xterm-screen').first();
  const popup = page.locator('#focus-pane-terminal .terminal-link-popup').first();
  const position = await linkPositionOf(page, screen, sessionId);
  await screen.hover({ position });
  await popup.getByRole('button', { name: 'Copy link', exact: true }).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.screenshot({ path: shotPath });
  await screen.click({ position, button: 'right' });
  const screenBox = await screen.boundingBox();
  assert.ok(screenBox);
  await page.mouse.move(screenBox.x + position.x, screenBox.y + position.y);
  await page.mouse.down();
  await page.mouse.move(screenBox.x + position.x + LINK_DRAG_PX, screenBox.y + position.y, { steps: 4 });
  await page.mouse.up();
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'a right click or a drag over the display link does not open it');
  await screen.click({ position });
}

async function typeIntoDoc(page: Page, paneSelector: string, typedText: string): Promise<void> {
  await page.locator(`${paneSelector} .display-doc-editor .doc-markup-paper .doc-markup-text`).last().click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(typedText);
}

const SWITCH_SETTLE_MS = 1500;

interface SentGridMessage {
  sessionId: string;
  message: string;
}

declare global {
  interface Window {
    harnessGridMessages: SentGridMessage[];
  }
}

async function recordGridMessages(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.harnessGridMessages = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function sendAndRecordGrid(this: WebSocket, payload: Parameters<WebSocket['send']>[0]) {
      const sessionId = decodeURIComponent(new URL(this.url).pathname.split('/terminals/')[1] ?? '');
      const isGridMessage = typeof payload === 'string' && (payload.includes('"claim"') || payload.includes('"unview"'));
      if (sessionId && isGridMessage) window.harnessGridMessages.push({ sessionId, message: payload });
      send.call(this, payload);
    };
  });
}

async function switchAndReadGridMessages(page: Page, arrivingSessionId: string): Promise<SentGridMessage[]> {
  await page.evaluate(() => { window.harnessGridMessages = []; });
  await page.locator(`.focus-rail .session-row[data-id="${arrivingSessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${arrivingSessionId}"]`).waitFor();
  await page.waitForTimeout(SWITCH_SETTLE_MS);
  return page.evaluate(() => window.harnessGridMessages);
}

function expectOnlyFinalGridClaims(sentMessages: SentGridMessage[], arrivingSessionId: string, departingSessionId: string, label: string): void {
  const departingMessages = sentMessages.filter((sent) => sent.sessionId === departingSessionId).map((sent) => JSON.parse(sent.message).type);
  assert.deepEqual(departingMessages, ['unview'], `${label}: the departing session only lets go of its grid, claiming nothing on the way out`);
  const arrivingClaims = sentMessages.filter((sent) => sent.sessionId === arrivingSessionId).map((sent) => sent.message);
  assert.ok(arrivingClaims.length > 0, `${label}: the arriving session claims its grid`);
  assert.equal(new Set(arrivingClaims).size, 1, `${label}: every claim of the arriving session is its final grid, never one measured in the previous session's panes (${arrivingClaims.join(' then ')})`);
}

async function verifySwitchKeepsGrid(page: Page, sessionWithDisplayId: string): Promise<void> {
  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  const cardIdsBeforeAdd = await page.locator('.focus-rail .session-row[data-id]').evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.id));
  await page.locator('.focus-rail [data-action="add-group-session"]').first().click();
  const terminalOnlySessionId = await pollFor('the added session is listed', PANE_TIMEOUT_MS, async () => {
    const cardIds = await page.locator('.focus-rail .session-row[data-id]').evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.id));
    return cardIds.find((cardId) => cardId && !cardIdsBeforeAdd.includes(cardId)) ?? null;
  });
  await page.locator(`#focus-pane-terminal .session-card[data-id="${terminalOnlySessionId}"]`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.waitForTimeout(SWITCH_SETTLE_MS);
  await recordGridMessages(page);
  expectOnlyFinalGridClaims(await switchAndReadGridMessages(page, sessionWithDisplayId), sessionWithDisplayId, terminalOnlySessionId, 'switching into the session with a Display pane');
  expectOnlyFinalGridClaims(await switchAndReadGridMessages(page, terminalOnlySessionId), terminalOnlySessionId, sessionWithDisplayId, 'switching into the terminal-only session');
}

const PHONE_DISPLAY = '.phone-screen[data-screen="display"]';
const PHONE_DISPLAY_NAV = '#phone-key-display';

async function verifyPhoneDisplay({ page, sessionId, projectDirectory, shotPrefix }: DisplayPaneOptions): Promise<string> {
  const phoneViewport = page.viewportSize();
  assert.ok(phoneViewport);
  const notesPath = path.join(projectDirectory, 'display-notes.md');
  const phoneEditor = page.locator(`${PHONE_DISPLAY} .display-doc-editor`);
  const focusEditor = page.locator(`${DISPLAY_PANE} .display-doc-editor`);
  const phoneView = page.locator(`${PHONE_DISPLAY} .display-view`);
  const openPhoneTerminal = () => page.locator('#phone-key-terminal').click();
  const sendPhoneCommand = async (command: string) => {
    await page.locator('.phone-card-slot textarea.xterm-helper-textarea').focus();
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
  };
  await openPhoneTerminal();
  await sendPhoneCommand('display-post');
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.locator(PHONE_DISPLAY_NAV).click();
  await phoneView.waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.locator(`${PHONE_DISPLAY} [data-action="close-session-display"]`).click();
  await phoneView.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
  await page.locator(`${PHONE_DISPLAY} .quiet-void[data-painted]`).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  await page.screenshot({ path: `${shotPrefix}--empty.png` });
  await openPhoneTerminal();
  await sendPhoneCommand('display-link');
  await tapDisplayLink(page, sessionId);
  await phoneView.waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  const showFromAgent = async (command: string) => {
    await openPhoneTerminal();
    await sendPhoneCommand(command);
    await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
    await page.locator(PHONE_DISPLAY_NAV).click();
  };
  await writePictures(projectDirectory);
  await verifyPictureRecovery({ page, displaySelector: PHONE_DISPLAY, shotPrefix, showPictures: () => showFromAgent('display-image') });
  await verifyLivePages({ page, sessionId, displaySelector: PHONE_DISPLAY, showFromAgent, projectDirectory, shotPrefix });
  await openPhoneTerminal();
  fs.writeFileSync(path.join(projectDirectory, 'display-page', 'look.css'), 'html,body{height:100%}#rows{height:700px}');
  await sendPhoneCommand('display-page');
  const pageLoadedHidden = page.locator(`${PHONE_DISPLAY} .display-view[aria-label="Live page"] .display-page-frame`);
  await pageLoadedHidden.contentFrame().locator('#rows').waitFor({ state: 'attached', timeout: PANE_TIMEOUT_MS });
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.locator(PHONE_DISPLAY_NAV).click();
  await pollFor('a page that loaded while Display was hidden shows in full', PANE_TIMEOUT_MS, async () => (((await pageLoadedHidden.boundingBox())?.height ?? 0) > 700 ? true : null));
  await openPhoneTerminal();
  await verifyPhoneUpload(page);
  await sendPhoneCommand('');
  await sendPhoneCommand('doc-surface');
  await pollFor('the agent writes its doc', PANE_TIMEOUT_MS, async () => (fs.existsSync(notesPath) ? true : null));
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.locator(PHONE_DISPLAY_NAV).click();
  await phoneEditor.waitFor({ timeout: PANE_TIMEOUT_MS });

  const newName = `renamed-${sessionId.slice(0, 8)}`;
  await controlReplyOf(page, 'rename-session', { id: sessionId, newName });
  await page.locator(`${PHONE_DISPLAY} .phone-display-session`, { hasText: newName }).waitFor({ timeout: PANE_TIMEOUT_MS });

  await typeIntoDoc(page, PHONE_DISPLAY, ' Typed on the phone.');
  await page.setViewportSize({ width: 1280, height: 800 });
  await focusEditor.waitFor({ timeout: PANE_TIMEOUT_MS });
  const terminalFills = await page.locator('.terminal-wrap:visible').first().evaluate((wrap) => [wrap, wrap.querySelector('.xterm-scrollable-element') ?? wrap.querySelector('.xterm-viewport')]
    .map((element) => element ? getComputedStyle(element).backgroundColor : 'missing'));
  assert.equal(terminalFills[1], terminalFills[0], 'an open terminal takes the desktop background when the layout widens');
  assert.equal(await phoneEditor.count(), 0, 'the hidden phone screen lets go of the draft');
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes('Typed on the phone.'), 'the draft is saved before the desktop layout opens it');
  await page.screenshot({ path: `${shotPrefix}--draft-after-widening.png` });

  await typeIntoDoc(page, DISPLAY_PANE, ' Typed on the desktop.');
  await page.setViewportSize(phoneViewport);
  await page.locator(PHONE_DISPLAY_NAV).click();
  await phoneEditor.waitFor({ timeout: PANE_TIMEOUT_MS });
  assert.equal(await focusEditor.count(), 0, 'the hidden desktop pane lets go of the draft');
  assert.ok(fs.readFileSync(notesPath, 'utf8').includes('Typed on the desktop.'), 'the draft is saved before the phone layout opens it');

  const discard = page.getByRole('button', { name: 'Discard', exact: true });
  const keepDraft = async () => {
    await discard.waitFor({ timeout: PANE_TIMEOUT_MS });
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await discard.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
  };
  await typeIntoDoc(page, PHONE_DISPLAY, ' Kept draft.');
  fs.writeFileSync(notesPath, '# Rewritten by the agent\n');
  await page.setViewportSize({ width: 1280, height: 800 });
  await keepDraft();
  await page.locator(`${DISPLAY_PANE} [data-action="edit-session-doc"]`).click();
  await keepDraft();
  await page.setViewportSize(phoneViewport);
  await page.locator(PHONE_DISPLAY_NAV).click();
  await phoneEditor.locator('.doc-markup-paper', { hasText: 'Kept draft.' }).waitFor({ timeout: PANE_TIMEOUT_MS });
  await page.setViewportSize({ width: 1280, height: 800 });
  await discard.click({ timeout: PANE_TIMEOUT_MS });
  await focusEditor.locator('.doc-markup-paper', { hasText: 'Rewritten by the agent' }).waitFor({ timeout: PANE_TIMEOUT_MS });
  return 'the link of a closed display opens the Display screen with it, a live page and an app on a local port run there, pictures whose requests hang or fail say so and draw once requests succeed, a rename changes the name on the open Display screen, an open draft is saved and follows the layout from phone to desktop and back, and a draft that cannot be saved stays until it is discarded';
}

export async function verifyDisplayPane(options: DisplayPaneOptions): Promise<string> {
  const { page, sessionId, projectDirectory, shotPrefix } = options;
  if ((page.viewportSize()?.width ?? 0) <= 600) return verifyPhoneDisplay(options);
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  await sendAgentCommand(page, 'display-malformed');
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'a malformed display opens no pane');

  await sendAgentCommand(page, 'display-post');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  await page.locator(`${DISPLAY_PANE} .display-view`).waitFor();
  assert.equal(await isTerminalFocused(page), true, 'the display opens without taking focus from the terminal');
  await page.screenshot({ path: `${shotPrefix}--display-shown.png` });
  await verifyComposedView(page);

  await sendAgentCommand(page, 'display-replace');
  await pollFor('a second show replaces the whole view', PANE_TIMEOUT_MS, async () => ((await statValues(page)).join() === '5,000' ? true : null));
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-view`).count(), 1, 'the pane holds one view');
  assert.equal(await page.locator(`${DISPLAY_PANE} .display-table`).count(), 0, 'nothing of the replaced view is left');

  await page.locator('.pane-group[data-pane="display"] [data-action="close-session-display"]').click();
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await pollFor('the close control hands focus back to the terminal', PANE_TIMEOUT_MS, async () => ((await isTerminalFocused(page)) ? true : null));
  await page.reload();
  await page.locator(`.focus-rail .session-row[data-id="${sessionId}"] .session-row-glyph`).first().click();
  await page.locator(`#focus-pane-terminal .session-card[data-id="${sessionId}"]`).waitFor();
  await page.waitForTimeout(REFUSAL_SETTLE_MS);
  assert.equal(await page.locator(DISPLAY_PANE).isVisible(), false, 'a closed view stays gone after a reload');

  await sendAgentCommand(page, 'display-link');
  await clickDisplayLink(page, sessionId, `${shotPrefix}--display-link.png`);
  await page.locator(DISPLAY_PANE).waitFor({ state: 'visible', timeout: PANE_TIMEOUT_MS });
  assert.deepEqual(await statValues(page), ['5,000'], 'the link of a closed display brings back what it showed');

  await sendAgentCommand(page, 'display-post');
  await pollFor('the next show replaces the reopened view', PANE_TIMEOUT_MS, async () => ((await statValues(page)).join() === '4,812' ? true : null));
  await verifyExplainElements(page, shotPrefix);
  await verifyImages(page, projectDirectory, shotPrefix);
  await verifyLivePages({ page, sessionId, displaySelector: DISPLAY_PANE, showFromAgent: (command) => sendAgentCommand(page, command), projectDirectory, shotPrefix });
  await verifySurfacedDoc(page, projectDirectory, shotPrefix);
  await sendAgentCommand(page, 'display-clear');
  await page.locator(DISPLAY_PANE).waitFor({ state: 'hidden', timeout: PANE_TIMEOUT_MS });
  await verifySwitchKeepsGrid(page, sessionId);
  return 'malformed tree refused, a composed view of grid, card, badge, progress, row stack, line chart, table and tabs shown from the pane top without focus moving, replaced whole by the next show, closed for good across a reload until its link in the terminal brings it back, a flow drawn as rows of boxes and arrows, compare, callout, code, two diffs, tree and timeline drawn with their tones, marks and nesting and their details hidden until opened, two pictures in a compare served from the asset route at their aspect with their height reserved before load and a missing picture refused, pictures whose requests hang or fail saying so and drawing once requests succeed, a live page typed in and pressed with its frame following its content and an app on a local port running its module script, a surfaced doc shown open in the editor as the one item, saved before the next show replaces it or discarded when the operator says so, saved on close, closed for good from its own close control, and switching between a session with a Display pane and one without claims only the final grid of each arriving session';
}
