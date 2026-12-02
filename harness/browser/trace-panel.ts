import assert from 'node:assert/strict';
import type { ConsoleMessage, Locator, Page } from 'playwright-core';

const STEP_TIMEOUT_MS = 10_000;
const TRACE_STORE_URL = '/trace-store.ts';
const CARD_DEBUG_URL = '/session-card/card-debug.ts';
const CONTROL_SOCKET_URL = '/control-ws.ts';
const EFFECT_RELAY_TEAR = 'EFFECT_RELAY_TEAR';
const KEPT_NODE_MARK = 'harnessTraceKept';
const TRACE_COMPONENT_MARK = '<Trace';
const FIRST_SESSION_ID = 'harness-trace-a';
const SECOND_SESSION_ID = 'harness-trace-b';
const TRACE_FILE_PATH = '/harness/trace-a.jsonl';
const REQUEST_LOG_KEY = '__harnessTraceRequests';

interface TraceCheckResult {
  ok: boolean;
  detail: string;
}

interface TracePanelOptions {
  page: Page;
  shotPrefix: string;
}

interface CapturedRequest {
  id: string;
  endingAt?: unknown;
  after?: unknown;
}

type HarnessRecord = Record<string, unknown>;

const BASE_TS = Date.UTC(2026, 10, 30, 9, 0, 0);

function recordOf(kind: string, secondsIn: number, fields: Record<string, unknown>): HarnessRecord {
  return { kind, ts: BASE_TS + secondsIn * 1000, uuid: null, parentUuid: null, vendorSessionId: 'harness-vendor', ...fields };
}

const SEED_RECORDS: readonly HarnessRecord[] = [
  recordOf('prompt', 10, { text: 'first harness prompt' }),
  recordOf('thinking', 11, { text: 'harness thinking' }),
  recordOf('tool_call', 12, { toolUseId: 'harness-tool-1', name: 'Read', input: { file_path: '/harness/file.ts' } }),
  recordOf('tool_result', 13, { toolUseId: 'harness-tool-1', content: 'harness tool output', isError: false, truncated: false }),
  recordOf('assistant', 14, { text: 'first harness reply' }),
  recordOf('prompt', 20, { text: 'second harness prompt' }),
  recordOf('assistant', 21, { text: 'second harness reply' }),
  ...Array.from({ length: 40 }, (_, index) => recordOf('assistant', 21 + index / 100, { text: `filler harness reply ${index + 1}` })),
];

const APPENDED_RECORDS: readonly HarnessRecord[] = [
  recordOf('assistant', 22, { text: 'appended harness reply' }),
  recordOf('prompt', 30, { text: 'third harness prompt' }),
];

const EARLIER_RECORDS: readonly HarnessRecord[] = [
  recordOf('prompt', 1, { text: 'earlier harness prompt' }),
  recordOf('assistant', 2, { text: 'earlier harness reply' }),
];

async function installTraceDriver(page: Page): Promise<void> {
  await page.evaluate(async ({ storeUrl, debugUrl, logKey, firstId, secondId }) => {
    const debug = await import(debugUrl) as { setDebugMode: (on: boolean) => void };
    const store = await import(storeUrl) as {
      setTraceRequestSender: (sender: { readAfter: (id: string, after: number) => boolean; readEndingAt: (id: string, endingAt: number) => boolean }) => void;
      setTraceSessions: (sessions: readonly { id: string; name: string }[]) => void;
      openTraceForSession: (sessionId: string) => void;
    };
    const requests: Record<string, unknown>[] = [];
    Reflect.set(window, logKey, requests);
    debug.setDebugMode(true);
    const capture = (message: Record<string, unknown>): boolean => {
      requests.push(message);
      return true;
    };
    store.setTraceRequestSender({
      readAfter: (id, after) => capture({ type: 'session-trace', id, after }),
      readEndingAt: (id, endingAt) => capture({ type: 'session-trace', id, endingAt }),
    });
    store.setTraceSessions([{ id: firstId, name: 'Harness trace A' }, { id: secondId, name: 'Harness trace B' }]);
    store.openTraceForSession(firstId);
  }, { storeUrl: TRACE_STORE_URL, debugUrl: CARD_DEBUG_URL, logKey: REQUEST_LOG_KEY, firstId: FIRST_SESSION_ID, secondId: SECOND_SESSION_ID });
}

async function removeTraceDriver(page: Page): Promise<void> {
  await page.evaluate(async ({ storeUrl, debugUrl, controlUrl }) => {
    const store = await import(storeUrl) as {
      setTraceRequestSender: (sender: { readAfter: (id: string, after: number) => boolean; readEndingAt: (id: string, endingAt: number) => boolean }) => void;
      setTraceSessions: (sessions: readonly { id: string; name: string }[]) => void;
    };
    const control = await import(controlUrl) as { sendControlMsg: (message: Record<string, unknown>) => boolean };
    const debug = await import(debugUrl) as { setDebugMode: (on: boolean) => void };
    store.setTraceRequestSender({
      readAfter: (id, after) => control.sendControlMsg({ type: 'session-trace', id, after }),
      readEndingAt: (id, endingAt) => control.sendControlMsg({ type: 'session-trace', id, endingAt }),
    });
    store.setTraceSessions([]);
    debug.setDebugMode(false);
  }, { storeUrl: TRACE_STORE_URL, debugUrl: CARD_DEBUG_URL, controlUrl: CONTROL_SOCKET_URL });
}

async function nextRequest(page: Page, seenCount: number): Promise<CapturedRequest> {
  const handle = await page.waitForFunction(({ logKey, count }) => {
    const requests: unknown[] = Reflect.get(window, logKey) ?? [];
    return requests.length > count ? requests[requests.length - 1] : null;
  }, { logKey: REQUEST_LOG_KEY, count: seenCount }, { timeout: STEP_TIMEOUT_MS });
  return await handle.jsonValue() as CapturedRequest;
}

async function requestCount(page: Page): Promise<number> {
  return page.evaluate((logKey) => (Reflect.get(window, logKey) as unknown[] | undefined ?? []).length, REQUEST_LOG_KEY);
}

async function answerRequest(page: Page, reply: { id: string; start: number; next: number; records: readonly HarnessRecord[] }): Promise<void> {
  await page.evaluate(async ({ storeUrl, traceReply }) => {
    const store = await import(storeUrl) as { applyTraceResponse: (message: unknown) => void };
    store.applyTraceResponse(traceReply);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }, { storeUrl: TRACE_STORE_URL, traceReply: { ...reply, path: TRACE_FILE_PATH } });
}

async function callStore(page: Page, functionName: string, message: unknown): Promise<void> {
  await page.evaluate(async ({ storeUrl, name, argument }) => {
    const store = await import(storeUrl) as Record<string, (value: unknown) => unknown>;
    store[name](argument);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }, { storeUrl: TRACE_STORE_URL, name: functionName, argument: message });
}

async function turnLeads(panel: Locator): Promise<string[]> {
  return panel.locator('.trace-turn > .trace-turn-head .trace-row-label').allTextContents();
}

async function markKeptNodes(panel: Locator): Promise<void> {
  await panel.evaluate((root, mark) => {
    for (const node of root.querySelectorAll('.trace-turn, .trace-row')) (node as HTMLElement).dataset[mark] = 'true';
  }, KEPT_NODE_MARK);
}

async function markedNodeCount(panel: Locator): Promise<number> {
  return panel.evaluate((root, mark) => [...root.querySelectorAll<HTMLElement>('.trace-turn, .trace-row')].filter((node) => node.dataset[mark] === 'true').length, KEPT_NODE_MARK);
}

async function openRowCount(panel: Locator): Promise<number> {
  return panel.locator('details.trace-row[open]').count();
}

async function verifySeededTrace(page: Page, panel: Locator): Promise<void> {
  const loading = panel.getByText('Loading trace.');
  await loading.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const tailRequest = await nextRequest(page, 0);
  assert.equal(tailRequest.id, FIRST_SESSION_ID, 'the trace did not ask for the opened session');
  await answerRequest(page, { id: FIRST_SESSION_ID, start: 1000, next: 2000, records: SEED_RECORDS });
  await panel.locator('.trace-turn').nth(1).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await turnLeads(panel), ['first harness prompt', 'second harness prompt'], 'the seeded turns are wrong');
  assert.equal(await panel.locator('.trace-path').textContent(), TRACE_FILE_PATH, 'the header did not show the trace file');
  assert.ok(await panel.locator('.trace-session-start').isHidden(), 'the header claimed a session start without the first page');
  assert.ok(await panel.locator('[data-action="load-earlier-trace"]').isVisible(), 'Load earlier was not offered with earlier pages left');
}

async function verifyAppendKeepsRows(page: Page, panel: Locator, differences: string[]): Promise<void> {
  const firstRowSummary = panel.locator('.trace-rows .trace-row-summary').first();
  await firstRowSummary.click();
  assert.ok((await panel.locator('.trace-row-pre').first().textContent() ?? '').includes('harness thinking'), 'an opened row did not show its body');
  await markKeptNodes(panel);
  const markedBefore = await markedNodeCount(panel);
  const seenCount = await requestCount(page);
  await callStore(page, 'applyTraceChanged', { id: FIRST_SESSION_ID });
  const forwardRequest = await nextRequest(page, seenCount);
  assert.equal(forwardRequest.after, 2000, 'a changed trace did not ask for the records after the last page');
  await answerRequest(page, { id: FIRST_SESSION_ID, start: 2000, next: 2400, records: APPENDED_RECORDS });
  await panel.locator('.trace-turn').nth(2).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await turnLeads(panel), ['first harness prompt', 'second harness prompt', 'third harness prompt'], 'appended records did not add the new turn');
  assert.ok((await panel.locator('.trace-turn').nth(1).textContent() ?? '').includes('appended harness reply'), 'appended records did not reach their turn');
  assert.equal(await openRowCount(panel), 1, 'an append closed the opened row');
  const markedAfter = await markedNodeCount(panel);
  if (markedAfter < markedBefore) differences.push(`an append redrew ${markedBefore - markedAfter} of ${markedBefore} turns and rows`);
}

async function verifyKindFilter(panel: Locator): Promise<void> {
  const thinkingFilter = panel.locator('.trace-filter', { hasText: 'Thinking' });
  const thinkingRows = panel.locator('.trace-row[data-kind="thinking"]');
  await thinkingFilter.click();
  assert.equal(await thinkingFilter.getAttribute('aria-pressed'), 'false', 'the Thinking filter did not report hidden');
  assert.ok(await thinkingRows.first().isHidden(), 'the Thinking filter left thinking rows shown');
  await thinkingFilter.click();
  assert.equal(await thinkingFilter.getAttribute('aria-pressed'), 'true', 'the Thinking filter did not report shown');
  assert.ok(await thinkingRows.first().isVisible(), 'the Thinking filter left thinking rows hidden');
}

async function verifyExpandAll(panel: Locator): Promise<void> {
  const rowCount = await panel.locator('details.trace-row').count();
  await panel.locator('[data-action="expand-all-trace-rows"]').click();
  assert.equal(await openRowCount(panel), rowCount, 'Expand all left rows closed');
  await panel.locator('[data-action="collapse-all-trace-rows"]').click();
  assert.equal(await openRowCount(panel), 0, 'Collapse all left rows open');
}

async function anchorTop(panel: Locator): Promise<number> {
  const box = await panel.locator('.trace-turn').first().boundingBox();
  assert.ok(box, 'the first turn has no box');
  return box.y;
}

async function scrolledAncestors(panel: Locator): Promise<string> {
  return panel.evaluate((root) => {
    const scrolled: string[] = [];
    for (let node: Element | null = root; node; node = node.parentElement) {
      if (node.scrollTop > 0) scrolled.push(`${node.tagName.toLowerCase()}.${[...node.classList].join('.')} at ${Math.round(node.scrollTop)}`);
    }
    if (window.scrollY > 0) scrolled.push(`window at ${Math.round(window.scrollY)}`);
    return scrolled.join(', ') || 'nothing scrolled';
  });
}

async function verifyLoadEarlier(page: Page, panel: Locator): Promise<void> {
  await panel.locator('.trace-turn').last().scrollIntoViewIfNeeded();
  const anchorTopBefore = await anchorTop(panel);
  const scrolledBefore = await scrolledAncestors(panel);
  const seenCount = await requestCount(page);
  await panel.locator('[data-action="load-earlier-trace"]').dispatchEvent('click');
  const earlierRequest = await nextRequest(page, seenCount);
  assert.equal(earlierRequest.endingAt, 1000, 'Load earlier did not ask for the page before the first offset');
  await answerRequest(page, { id: FIRST_SESSION_ID, start: 0, next: 1000, records: EARLIER_RECORDS });
  await panel.locator('.trace-turn').nth(3).waitFor({ state: 'attached', timeout: STEP_TIMEOUT_MS });
  assert.deepEqual(await turnLeads(panel), ['earlier harness prompt', 'first harness prompt', 'second harness prompt', 'third harness prompt'], 'earlier records did not land first');
  const formerFirstTurn = panel.locator('.trace-turn').nth(1);
  const formerFirstBox = await formerFirstTurn.boundingBox();
  assert.ok(formerFirstBox, 'the formerly first turn has no box');
  const drift = Math.abs(formerFirstBox.y - anchorTopBefore);
  assert.ok(drift <= 2, `Load earlier moved the reading position by ${Math.round(drift)} px (scrolled before: ${scrolledBefore}; after: ${await scrolledAncestors(panel)})`);
  assert.ok(await panel.locator('[data-action="load-earlier-trace"]').isHidden(), 'Load earlier stayed with no earlier pages left');
  assert.ok(await panel.locator('.trace-session-start').isVisible(), 'the header did not show when the session started once the first page loaded');
}

async function verifySessionSwitchAndFailure(page: Page, panel: Locator): Promise<void> {
  const seenCount = await requestCount(page);
  await panel.locator('.trace-session-field select').selectOption(SECOND_SESSION_ID);
  const switchRequest = await nextRequest(page, seenCount);
  assert.equal(switchRequest.id, SECOND_SESSION_ID, 'choosing a session did not ask for its trace');
  await panel.getByText('Loading trace.').waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  await callStore(page, 'applyTraceError', { id: SECOND_SESSION_ID, message: 'harness trace failed' });
  const status = panel.locator('.trace-status');
  await status.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  assert.ok((await status.textContent() ?? '').includes('harness trace failed'), 'the header did not show the trace failure');
}

export async function verifyTracePanel({ page, shotPrefix }: TracePanelOptions): Promise<TraceCheckResult> {
  const relayTearPhases: string[] = [];
  const differences: string[] = [];
  let phase = 'open the trace';
  const noteConsole = (message: ConsoleMessage) => {
    if (message.text().includes(EFFECT_RELAY_TEAR) && message.text().includes(TRACE_COMPONENT_MARK)) relayTearPhases.push(phase);
  };
  page.on('console', noteConsole);
  const panel = page.locator('.trace-panel');
  const shoot = (name: string) => page.screenshot({ path: `${shotPrefix}--trace-panel-${name}.png` });
  try {
    await installTraceDriver(page);
    await panel.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await shoot('1-loading');

    phase = 'seed the trace';
    await verifySeededTrace(page, panel);
    await shoot('2-seeded');

    phase = 'append while a row is open';
    await verifyAppendKeepsRows(page, panel, differences);

    phase = 'filter a kind';
    await verifyKindFilter(panel);

    phase = 'expand and collapse all';
    await verifyExpandAll(panel);

    phase = 'load earlier';
    await verifyLoadEarlier(page, panel);
    await shoot('3-earlier');

    phase = 'switch session and fail';
    await verifySessionSwitchAndFailure(page, panel);
    await shoot('4-failure');

    if (relayTearPhases.length > 0) differences.push(`${EFFECT_RELAY_TEAR} on ${[...new Set(relayTearPhases)].join(', ')}`);
    if (differences.length > 0) return { ok: false, detail: differences.join('; ') };
    return { ok: true, detail: 'the trace loads, appends keep open rows and their nodes, filters and Expand all work, Load earlier keeps the reading position, and a session switch shows loading then the failure' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `${phase}: ${message}${differences.length > 0 ? `; also ${differences.join('; ')}` : ''}` };
  } finally {
    page.off('console', noteConsole);
    await removeTraceDriver(page).catch(() => {});
  }
}
