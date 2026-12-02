import assert from 'node:assert/strict';
import type { ConsoleMessage, Locator, Page } from 'playwright-core';

const STEP_TIMEOUT_MS = 10_000;
const HEALTH_MONITOR_URL = '/health-monitor.ts';
const INGEST_URL = '/state/ingest.ts';
const HEALTH_STORE_URL = '/state/collections/health.ts';
const READ_TIMEOUT_MS = 2_000;
const EFFECT_RELAY_TEAR = 'EFFECT_RELAY_TEAR';
const KEPT_NODE_MARK = 'harnessHealthKept';

interface HealthCheckResult {
  ok: boolean;
  detail: string;
}

interface HealthMonitorOptions {
  page: Page;
  isPhone: boolean;
  shotPrefix: string;
}

interface HarnessSession {
  name: string;
  state: string;
}

const NO_ANOMALIES = { listenerMismatch: false, orphanPty: false, destroyedReachable: false };

function snapshotOf(uptimeSeconds: number, sessions: readonly HarnessSession[], anomalies = NO_ANOMALIES) {
  const list = sessions.map(({ name, state }, index) => ({
    name,
    state,
    hasPty: true,
    ptyPid: 4000 + index,
    outputBufferBytes: 2048,
    outputBufferEntries: 3,
    dataListenerCount: 1,
    destroyed: false,
    pendingRestart: false,
    timers: { idle: true },
  }));
  return {
    uptimeSeconds,
    process: { rss: 1_048_576, heapUsed: 524_288, heapTotal: 1_048_576, external: 1024, arrayBuffers: 512, activeResources: 7 },
    sessions: { total: list.length, alivePty: list.length, totalDataListeners: list.length, totalOutputBufferBytes: 2048 * list.length, list },
    memoryGate: { headroomBytes: 2_097_152, headroomReadAtMs: null, heldStartCount: 0 },
    websockets: { control: 1, data: list.length, dataPerSessionTotal: list.length },
    anomalies,
  };
}

async function setDebugMode(page: Page, isDebugMode: boolean): Promise<void> {
  await page.evaluate(async ({ moduleUrl, isOn }) => {
    const healthMonitor = await import(moduleUrl) as { setHealthMonitorDebugMode: (on: boolean) => void };
    healthMonitor.setHealthMonitorDebugMode(isOn);
  }, { moduleUrl: HEALTH_MONITOR_URL, isOn: isDebugMode });
}

async function ingestSnapshot(page: Page, stats: ReturnType<typeof snapshotOf>): Promise<void> {
  await page.evaluate(async ({ moduleUrl, healthStats }) => {
    const ingest = await import(moduleUrl) as { ingestControlMessage: (message: Record<string, unknown>) => string };
    const route = ingest.ingestControlMessage({ type: 'health-snapshot', stats: healthStats });
    if (route !== 'collection') throw new Error('health-snapshot was not handled by the store');
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }, { moduleUrl: INGEST_URL, healthStats: stats });
}

async function liveSnapshotUptime(page: Page): Promise<number | null> {
  return page.evaluate(async (moduleUrl) => {
    const healthStore = await import(moduleUrl) as { latestHealthSnapshot: () => { uptimeSeconds: number } | null };
    return healthStore.latestHealthSnapshot()?.uptimeSeconds ?? null;
  }, HEALTH_STORE_URL);
}

async function checkUnderSnapshot(page: Page, stats: ReturnType<typeof snapshotOf>, check: () => Promise<void>): Promise<void> {
  await ingestSnapshot(page, stats);
  try {
    await check();
    return;
  } catch (error) {
    if (await liveSnapshotUptime(page) === stats.uptimeSeconds) throw error;
  }
  await ingestSnapshot(page, stats);
  await check();
}

async function expectShown(footer: Locator, isShown: boolean, because: string): Promise<void> {
  await footer.waitFor({ state: isShown ? 'visible' : 'hidden', timeout: STEP_TIMEOUT_MS }).catch(() => {
    assert.fail(`the health strip is ${isShown ? 'hidden' : 'shown'} ${because}`);
  });
}

async function sessionNamesShown(footer: Locator): Promise<string[]> {
  return footer.locator('.health-table tbody tr td:first-child').allTextContents();
}

async function markKeptNodes(footer: Locator): Promise<void> {
  await footer.evaluate((root, mark) => {
    for (const node of root.querySelectorAll('.health-detail .health-section-title, .health-table tbody tr')) {
      (node as HTMLElement).dataset[mark] = 'true';
    }
  }, KEPT_NODE_MARK);
}

async function lostNodeCount(footer: Locator): Promise<number> {
  return footer.evaluate((root, mark) => {
    const keptCandidates = [...root.querySelectorAll('.health-detail .health-section-title, .health-table tbody tr')];
    return keptCandidates.filter((node) => (node as HTMLElement).dataset[mark] !== 'true').length;
  }, KEPT_NODE_MARK);
}

async function verifyKeptOffPhone(page: Page, footer: Locator, shotPath: string): Promise<HealthCheckResult> {
  await setDebugMode(page, true);
  await ingestSnapshot(page, snapshotOf(61, [{ name: 'harness-one', state: 'RUNNING' }], { ...NO_ANOMALIES, orphanPty: true }));
  assert.equal(await footer.count(), 1, 'the health strip was not mounted');
  assert.ok(await footer.isHidden(), 'the health strip showed over the phone screens');
  await page.screenshot({ path: shotPath });
  return { ok: true, detail: 'the phone screens keep the health strip out with debug mode on and an anomaly' };
}

export async function verifyHealthMonitor({ page, isPhone, shotPrefix }: HealthMonitorOptions): Promise<HealthCheckResult> {
  const relayTearPhases: string[] = [];
  const differences: string[] = [];
  let phase = 'debug mode on';
  const noteConsole = (message: ConsoleMessage) => {
    if (message.text().includes(EFFECT_RELAY_TEAR)) relayTearPhases.push(phase);
  };
  page.on('console', noteConsole);
  const footer = page.locator('.health-footer');
  const toggle = footer.locator('.health-toggle');
  const detail = footer.locator('.health-detail');
  const shoot = (name: string) => footer.screenshot({ path: `${shotPrefix}--health-monitor-${name}.png` });
  try {
    if (isPhone) return await verifyKeptOffPhone(page, footer, `${shotPrefix}--health-monitor-phone.png`);
    await setDebugMode(page, true);
    await expectShown(footer, true, 'with debug mode on');
    await checkUnderSnapshot(page, snapshotOf(61, [{ name: 'harness-one', state: 'RUNNING' }, { name: 'harness-two', state: 'IDLE' }]), async () => {
      const summaryText = await footer.locator('.health-stats').textContent({ timeout: READ_TIMEOUT_MS }) ?? '';
      assert.ok(summaryText.includes('Uptime') && summaryText.includes('1m 1s'), `the summary did not show the snapshot: ${summaryText}`);
    });
    assert.ok(await detail.isHidden(), 'the detail was open before the toggle was pressed');
    await shoot('1-summary');

    phase = 'open the detail';
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'the toggle did not report expanded');
    await detail.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    await checkUnderSnapshot(page, snapshotOf(62, [{ name: 'harness-one', state: 'RUNNING' }, { name: 'harness-two', state: 'IDLE' }]), async () => {
      assert.deepEqual(await sessionNamesShown(footer), ['harness-one', 'harness-two'], 'the detail did not list the sessions');
    });
    await shoot('2-detail');

    phase = 'a snapshot while open';
    await markKeptNodes(footer);
    await checkUnderSnapshot(page, snapshotOf(63, [{ name: 'harness-one', state: 'WAITING' }]), async () => {
      assert.ok(await detail.isVisible(), 'a snapshot closed the detail');
      assert.deepEqual(await sessionNamesShown(footer), ['harness-one'], 'the detail did not drop the ended session');
      const stateText = await footer.locator('.health-table tbody tr td:nth-child(2)').first().textContent({ timeout: READ_TIMEOUT_MS });
      assert.equal(stateText, 'WAI', 'the detail did not show the new session state');
    });
    const lostNodes = await lostNodeCount(footer);
    if (lostNodes > 0) differences.push(`a snapshot redrew ${lostNodes} detail sections and rows under an open detail`);

    phase = 'an anomaly with debug mode off';
    await setDebugMode(page, false);
    await checkUnderSnapshot(page, snapshotOf(64, [{ name: 'harness-one', state: 'DONE' }], { ...NO_ANOMALIES, orphanPty: true }), async () => {
      await expectShown(footer, true, 'with an anomaly and debug mode off');
      const anomalyText = await footer.locator('.health-anomaly').textContent({ timeout: READ_TIMEOUT_MS });
      assert.equal(anomalyText?.trim(), '1 anomaly', 'the summary did not count the anomaly');
      assert.ok((await footer.locator('.health-section-warn').textContent({ timeout: READ_TIMEOUT_MS }) ?? '').includes('Orphan PTY'), 'the detail did not name the anomaly');
    });
    await shoot('3-anomaly');

    phase = 'anomaly cleared';
    await ingestSnapshot(page, snapshotOf(65, [{ name: 'harness-one', state: 'DONE' }]));
    await expectShown(footer, false, 'after the anomaly cleared with debug mode off');

    phase = 'close the detail';
    await setDebugMode(page, true);
    await expectShown(footer, true, 'after debug mode came back on');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'the toggle did not report collapsed');
    assert.ok(await detail.isHidden(), 'the detail stayed open after the toggle closed it');
    await toggle.focus();
    await page.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', 'Enter on the toggle did not open the detail');
    await page.keyboard.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'Enter on the toggle did not close the detail');

    if (relayTearPhases.length > 0) differences.push(`${EFFECT_RELAY_TEAR} on ${[...new Set(relayTearPhases)].join(', ')}`);
    if (differences.length > 0) return { ok: false, detail: differences.join('; ') };
    return { ok: true, detail: `debug mode shows the strip with the snapshot, the detail opens by click and Enter and stays open with its sections kept across snapshots, ended sessions drop and states update, an anomaly shows the strip with debug mode off and clearing it hides the strip` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `${phase}: ${message}${differences.length > 0 ? `; also ${differences.join('; ')}` : ''}` };
  } finally {
    page.off('console', noteConsole);
    await setDebugMode(page, false).catch(() => {});
  }
}
