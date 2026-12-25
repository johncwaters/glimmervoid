import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SCAN_SNAPSHOT_VERSION, SNAPSHOT_ENTRY_BATCH_SIZE, scanConfigKey } from '../server/usage/core/usage-scan-core.ts';
import { createRequestAnswerer } from '../server/usage/usage-scan-worker.ts';
import { createUsageScanner } from '../server/usage/usage-scanner.ts';
import { clock } from '../shared/clock.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';
import { scanLine } from '../public/usage/usage-store-core.ts';
import type { UsageScanSnapshotEntry } from '../shared/contracts/usage-scan-snapshot.ts';

const VENDORS = { codex: false, antigravity: false };
const SCANNER_SETTINGS = { appVersion: 'test', vendors: VENDORS, costMode: 'auto', retainDays: 90 };
const ENTRY_COUNT = SNAPSHOT_ENTRY_BATCH_SIZE * 2 + 1;

function entryAt(index: number, nowMs: number): UsageScanSnapshotEntry {
  return {
    timestampMs: nowMs - index * 1000,
    sessionId: `session-${index % 7}`,
    requestId: `request-${index}`,
    messageId: `message-${index}`,
    model: 'round-trip-model',
    vendor: 'claude',
    input: index,
    output: 2,
    cacheCreate: 3,
    cacheRead: 4,
    costUSD: null,
  };
}

test('a scan snapshot the scan worker writes in batches restores to the same entries in a later worker', async (t) => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-usage-round-trip-'));
  const restoreTranscriptHomes = isolateTranscriptHomes(tempDirectory);
  t.after(() => {
    restoreTranscriptHomes();
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR ?? tempDirectory, 'projects'), { recursive: true });
  const snapshotPath = path.join(tempDirectory, 'usage-scan-snapshot.json');
  const nowMs = Date.now();
  const seededEntries = Array.from({ length: ENTRY_COUNT }, (_unused, index) => entryAt(index, nowMs));
  fs.writeFileSync(snapshotPath, JSON.stringify({
    version: SCAN_SNAPSHOT_VERSION,
    configKey: scanConfigKey({ ...SCANNER_SETTINGS, extraProjectsDirs: [], hasMonthlyBudget: false, env: process.env, homeDir: os.homedir() }),
    savedAt: new Date(nowMs - 60_000).toISOString(),
    files: {},
    entries: seededEntries,
    codexRateLimits: null,
  }));
  const startWorker = () => createRequestAnswerer({
    priceByModel: new Map(),
    retainDays: 90,
    extraProjectsDirs: [],
    vendors: VENDORS,
    warehousePath: null,
    warehouseRetainDays: 365,
    snapshotPath,
    appVersion: SCANNER_SETTINGS.appVersion,
    budget: { dailyUsd: null, monthlyUsd: null, pauseAtLimit: false },
    lanesPath: null,
  });
  const timezone = clock.timezone();

  const writer = startWorker();
  assert.equal((await writer({ kind: 'pass', timezone, scopeDirs: null })).pass?.entries, ENTRY_COUNT, 'the seeded snapshot restored');
  const rewritten: { entries: UsageScanSnapshotEntry[] } = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  assert.deepEqual(rewritten.entries, seededEntries, 'the first caught-up pass rewrote every entry across batch edges');

  const reader = startWorker();
  assert.equal((await reader({ kind: 'pass', timezone, scopeDirs: null })).pass?.entries, ENTRY_COUNT);
  const { report } = await reader({ kind: 'report', timezone });
  assert.ok(report);
  assert.deepEqual(report.ranges, (await writer({ kind: 'report', timezone })).report?.ranges);
  assert.ok(report.scan.lastScanAtMs !== null && report.scan.lastScanAtMs >= nowMs, 'the pass records the time it ran, not how long it took');
  assert.match(scanLine({ ...report.scan, partial: false }, '5s ago'), /, last pass 5s ago\.$/);
});

test('dropping an entry past the retention window keeps every other entry of a history too long to spread into one call', async (t) => {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-usage-long-history-'));
  t.after(() => { fs.rmSync(tempDirectory, { recursive: true, force: true }); });
  const homeDir = path.join(tempDirectory, 'home');
  fs.mkdirSync(path.join(homeDir, '.claude', 'projects'), { recursive: true });
  const env = { HOME: homeDir };
  const snapshotPath = path.join(tempDirectory, 'usage-scan-snapshot.json');
  const nowMs = Date.now();
  const recentEntryCount = 200_000;
  const recentEntries = Array.from({ length: recentEntryCount }, (_unused, index) => entryAt(index, nowMs));
  const expiredEntry = { ...entryAt(recentEntryCount, nowMs), timestampMs: nowMs - 91 * 24 * 60 * 60 * 1000 };
  fs.writeFileSync(snapshotPath, JSON.stringify({
    version: SCAN_SNAPSHOT_VERSION,
    configKey: scanConfigKey({ ...SCANNER_SETTINGS, extraProjectsDirs: [], hasMonthlyBudget: false, env, homeDir }),
    savedAt: new Date(nowMs).toISOString(),
    files: {},
    entries: [...recentEntries, expiredEntry],
    codexRateLimits: null,
  }));

  const scanner = createUsageScanner({ ...SCANNER_SETTINGS, env, homeDir, snapshotPath, logger: console });
  assert.equal((await scanner.runPass()).entries, recentEntryCount);
});
