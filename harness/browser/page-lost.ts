import assert from 'node:assert/strict';
import type { CDPSession, Page } from 'playwright-core';
import { pollFor } from './review-changes.ts';

const STEP_TIMEOUT_MS = 20_000;
const PICKED_FILE_NAME = 'private-holiday.jpg';

async function openTerminal(page: Page): Promise<void> {
  await page.locator('#phone-key-terminal').click();
  await page.locator('.phone-key[data-key="attach"]').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

async function readControlOpen(page: Page): Promise<boolean> {
  return page.evaluate(async (controlUrl) => {
    const { readLastAdoptedHandshake } = (await import(controlUrl)) as { readLastAdoptedHandshake: () => unknown };
    return readLastAdoptedHandshake() !== null;
  }, '/control-ws.ts');
}

type SendToPage = (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

async function attachToPagePlaywrightGaveUpOn(browserSession: CDPSession, targetId: string): Promise<SendToPage> {
  const { sessionId } = await browserSession.send('Target.attachToTarget', { targetId, flatten: false });
  const answerById = new Map<number, (answer: Record<string, unknown>) => void>();
  browserSession.on('Target.receivedMessageFromTarget', ({ message }) => {
    const reply = JSON.parse(message) as { id?: number; result?: Record<string, unknown> };
    if (reply.id !== undefined) answerById.get(reply.id)?.(reply.result ?? {});
  });
  let lastId = 0;
  return async (method, params = {}) => {
    lastId += 1;
    const id = lastId;
    const answered = new Promise<Record<string, unknown>>((resolve) => { answerById.set(id, resolve); });
    await browserSession.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) });
    return answered;
  };
}

const STALL_SOCKETS_KEY = 'harness-stall-sockets';
const STALL_SOCKETS_WHEN_ASKED = `if (sessionStorage.getItem('${STALL_SOCKETS_KEY}')) window.WebSocket = class extends EventTarget { static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; readyState = 0; send() {} close() {} };`;

async function readUnsentLines(sendToPage: SendToPage): Promise<string> {
  const { result: unsent } = await sendToPage('Runtime.evaluate', { expression: "sessionStorage.getItem('glimmervoid-unsent-lost-pages') ?? ''", returnByValue: true });
  return JSON.stringify(unsent ?? '');
}

export async function verifyPageLost({ page }: { page: Page }): Promise<{ ok: boolean; detail: string }> {
  const browser = page.context().browser();
  assert.ok(browser, 'the page belongs to a browser');
  if (browser.browserType().name() !== 'chromium') return { ok: true, detail: 'skipped: only Chromium lets a test kill the page process' };

  const lostLines: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    if (line.startsWith('[dashboard] page-lost: ')) lostLines.push(line);
    originalWarn(...args);
  };
  try {
    await page.addInitScript(STALL_SOCKETS_WHEN_ASKED);
    await page.reload();
    await pollFor('the reloaded page connects', STEP_TIMEOUT_MS, async () => ((await readControlOpen(page)) ? true : null));
    assert.equal(lostLines.join('\n'), '', 'a normal reload logs no lost page');

    await openTerminal(page);
    const chooserOpened = page.waitForEvent('filechooser', { timeout: STEP_TIMEOUT_MS });
    await page.locator('.phone-key[data-key="attach"]').click();
    await (await chooserOpened).setFiles({ name: PICKED_FILE_NAME, mimeType: 'image/jpeg', buffer: Buffer.alloc(300_000, 0x41) });
    await pollFor('the page notes the upload', STEP_TIMEOUT_MS, async () => ((await page.evaluate(() => sessionStorage.getItem('glimmervoid-page-life') ?? '')).includes('upload started') ? true : null));

    await page.evaluate((key) => sessionStorage.setItem(key, 'yes'), STALL_SOCKETS_KEY);
    const browserSession = await browser.newBrowserCDPSession();
    const pageSession = await page.context().newCDPSession(page);
    const { targetInfo } = await pageSession.send('Target.getTargetInfo');
    await Promise.all([
      page.waitForEvent('crash', { timeout: STEP_TIMEOUT_MS }),
      assert.rejects(page.goto('chrome://crash'), 'the page dies instead of loading'),
    ]);
    const sendToPage = await attachToPagePlaywrightGaveUpOn(browserSession, targetInfo.targetId);

    await sendToPage('Page.reload');
    await pollFor('a load that never connects keeps the lost page', STEP_TIMEOUT_MS, async () => ((await readUnsentLines(sendToPage)).includes('upload started') ? true : null));
    assert.equal(lostLines.join('\n'), '', 'a load that never connects reaches no log');
    await sendToPage('Runtime.evaluate', { expression: `sessionStorage.removeItem('${STALL_SOCKETS_KEY}')` });
    await sendToPage('Page.reload');

    const line = await pollFor('the next load that connects logs the lost page', STEP_TIMEOUT_MS, async () => lostLines[0] ?? null);
    assert.match(line, /while visible, last alive \d+ s before this load, open for \d+ s, Chrome\/\d+ on .+; last steps: .*key attach \d+ s before, upload started \(image\/jpeg, 293 KB\) \d+ s before/);
    assert.ok(!line.includes(PICKED_FILE_NAME), 'the picked file name stays out of the log');
    assert.equal((await readUnsentLines(sendToPage)).includes('page ended'), false, 'a sent line leaves nothing to send again');
    assert.equal(lostLines.length, 1, 'one lost page logs one line');
    return { ok: true, detail: line };
  } finally {
    console.warn = originalWarn;
  }
}
