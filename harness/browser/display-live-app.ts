import '../support/disable-telemetry.ts';
import '../support/git-local-env.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { createServer } from 'vite';
import { readRefusedPreviewBasePath, verifyPortPageElementPicker } from './display-element-picker.ts';
import { pollFor } from './review-changes.ts';

const PANE_TIMEOUT_MS = 5000;
const APP_RELOAD_TIMEOUT_MS = 15_000;

export interface LivePageOptions {
  page: Page;
  sessionId: string;
  projectDirectory: string;
  shotPrefix: string;
  displaySelector: string;
  showFromAgent: (command: string) => Promise<void>;
}

export async function freePort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve) => { listener.listen(0, '127.0.0.1', resolve); });
  const { port } = listener.address() as AddressInfo;
  await new Promise((resolve) => { listener.close(resolve); });
  return port;
}

export async function verifyRunningApp({ page, sessionId, displaySelector, showFromAgent, projectDirectory, shotPrefix }: LivePageOptions): Promise<void> {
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
    await app.restart();
    await pollFor('the app reloads by itself once its dev server is back', APP_RELOAD_TIMEOUT_MS, async () => ((await runningApp.getByRole('textbox', { name: 'Draft' }).inputValue()) === '' ? true : null));
    await runningApp.getByText('app edited').waitFor({ timeout: PANE_TIMEOUT_MS });
    await verifyPortPageElementPicker(page, sessionId, displaySelector, runningApp, `${shotPrefix}--element-picker-bar.png`);
    await page.screenshot({ path: `${shotPrefix}--live-app.png` });
    await showFromAgent('display-page');
    await appFrame.waitFor({ state: 'detached', timeout: PANE_TIMEOUT_MS });
    await pollFor('the hot reload socket ends with its display', PANE_TIMEOUT_MS, async () => (app.ws.clients.size === 0 ? true : null));
  } finally {
    await app.close();
  }
}
