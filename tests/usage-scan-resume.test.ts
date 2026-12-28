import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { UsageScanSettings } from '../server/usage/core/usage-scan-messages-core.ts';
import type { TranscriptFileSystem } from '../server/usage/usage-files.ts';
import { createRequestAnswerer } from '../server/usage/usage-scan-worker.ts';
import { createUsageScanner } from '../server/usage/usage-scanner.ts';
import { createLaneLog } from '../server/lanes/lane-log.ts';
import { clock } from '../shared/clock.ts';
import { isolateTranscriptHomes } from './helpers/transcript-homes.ts';
import { appendClaudeReply, appendCodexModel, appendCodexReply } from './helpers/usage-transcripts.ts';
import { scanLine } from '../public/usage/usage-store-core.ts';

const HOUR_MS = 60 * 60 * 1000;
const ONE_DOLLAR_PER_OUTPUT_TOKEN = { input_cost_per_token: 0, output_cost_per_token: 1 };
const UNPARSABLE_USAGE_LINE = '{"type":"assistant","timestamp":{"toString":1,"valueOf":1},"message":{"id":"unparsable","usage":{"output_tokens":1}}}\n';

function settingsIn(folder: string, storeName: string): UsageScanSettings {
  return {
    priceByModel: new Map([['claude-test', ONE_DOLLAR_PER_OUTPUT_TOKEN], ['codex-test', ONE_DOLLAR_PER_OUTPUT_TOKEN]]),
    retainDays: 90,
    extraProjectsDirs: [],
    vendors: { codex: true, antigravity: true, pi: true },
    warehousePath: null,
    warehouseRetainDays: 365,
    storeFolder: path.join(folder, storeName),
    budget: { dailyUsd: null, monthlyUsd: null, pauseAtLimit: false },
    lanesPath: null,
  };
}

function fileSystemUnableToOpen(unreadablePath: string): TranscriptFileSystem {
  const openSync = (filePath: fs.PathLike, flags: fs.OpenMode): number => {
    if (filePath === unreadablePath) throw Object.assign(new Error('EIO: i/o error, open'), { code: 'EIO' });
    return fs.openSync(filePath, flags);
  };
  return { ...fs, openSync };
}

test('a scan reopened over its store reads what changed, not its whole history again, and reports what a scan of everything reports', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-usage-resume-'));
  const restoreTranscriptHomes = isolateTranscriptHomes(folder);
  t.after(() => {
    restoreTranscriptHomes();
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const transcript = path.join(process.env.CLAUDE_CONFIG_DIR ?? folder, 'projects', '-resumed', 'resumed.jsonl');
  const rewrittenTranscript = path.join(path.dirname(transcript), 'rewritten.jsonl');
  const rollout = path.join(process.env.CODEX_HOME ?? folder, 'sessions', '2026', '12', '24', 'rollout-2026-12-24T00-00-00-00000000-0000-4000-8000-000000000001.jsonl');
  const request = { timezone: clock.timezone(), scopeDirs: null };
  const startedAtMs = Date.now();

  for (let reply = 1; reply <= 100; reply += 1) appendClaudeReply(transcript, `before-the-restart-${reply}`);
  appendClaudeReply(rewrittenTranscript, 'kept-by-the-rewrite', startedAtMs);
  appendCodexModel(rollout, 'codex-test');
  appendCodexReply(rollout, 10);
  const firstRun = createRequestAnswerer(settingsIn(folder, 'resumed-store'));
  assert.equal((await firstRun.answer({ kind: 'pass', ...request })).pass?.entries, 102);
  await firstRun.close();

  const bytesBeforeTheRestart = fs.statSync(transcript).size;
  fs.appendFileSync(transcript, UNPARSABLE_USAGE_LINE);
  appendClaudeReply(transcript, 'after-the-restart');
  appendCodexReply(rollout, 20);
  fs.rmSync(rewrittenTranscript);
  for (const messageId of ['added-by-the-rewrite-1', 'added-by-the-rewrite-2', 'kept-by-the-rewrite']) appendClaudeReply(rewrittenTranscript, messageId, startedAtMs);
  const readSync = t.mock.method(fs, 'readSync');
  const reopened = createUsageScanner({ ...settingsIn(folder, 'resumed-store'), laneLog: createLaneLog() });
  assert.equal((await reopened.runPass()).newEntries, 4);
  const bytesReadAfterTheRestart = readSync.mock.calls.reduce((total, { result }) => total + (result ?? 0), 0);
  assert.ok(bytesReadAfterTheRestart > 0 && bytesReadAfterTheRestart < bytesBeforeTheRestart);
  await reopened.close();

  const reports = await Promise.all(['resumed-store', 'store-of-everything'].map(async (storeName) => {
    const answerer = createRequestAnswerer(settingsIn(folder, storeName));
    const { report } = await answerer.answer({ kind: 'report', ...request });
    await answerer.close();
    assert.ok(report);
    return report;
  }));
  const [resumed, readFromTheStart] = reports;
  assert.deepEqual(resumed.ranges, readFromTheStart.ranges);
  assert.partialDeepStrictEqual(resumed.ranges.week, { costUSD: 114, byModel: [{ key: 'claude-test', costUSD: 104 }, { key: 'codex-test', costUSD: 10 }] });
  assert.ok(resumed.scan.lastScanAtMs !== null && resumed.scan.lastScanAtMs >= startedAtMs, 'the pass records the time it ran, not how long it took');
  assert.match(scanLine({ ...resumed.scan, partial: false }, '5s ago'), /, last pass 5s ago\.$/);
});

test('a saved day keeps its full cost when a pass sees only part of the day, because a transcript cannot be read or was deleted or the retention window cuts the day', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-usage-saved-days-'));
  const homeDir = path.join(folder, 'home');
  const warehousePath = path.join(folder, 'usage-warehouse.json');
  const shared = { retainDays: 1, warehousePath, laneLog: createLaneLog({ logger: null }), env: { HOME: homeDir }, homeDir };
  const earlyTranscript = path.join(homeDir, '.claude', 'projects', '-kept', 'early.jsonl');
  const lateTranscript = path.join(homeDir, '.claude', 'projects', '-kept', 'late.jsonl');
  const scanner = createUsageScanner({ ...settingsIn(folder, 'store'), ...shared });
  const scannerMissingATranscript = createUsageScanner({ ...settingsIn(folder, 'emptied-store'), ...shared, fileSystem: fileSystemUnableToOpen(lateTranscript) });
  const scannerAfterACleanup = createUsageScanner({ ...settingsIn(folder, 'store-rebuilt-after-a-cleanup'), ...shared });
  t.after(async () => {
    await Promise.all([scanner, scannerMissingATranscript, scannerAfterACleanup].map((opened) => opened.close()));
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const dayStartMs = clock.startOfDay(Date.now(), 0);
  const savedDays = (): unknown => JSON.parse(fs.readFileSync(warehousePath, 'utf8')).records;
  const fullDay = [{ day: clock.dayKeyOf(dayStartMs), model: 'claude-test', costUSD: 2 }];
  appendClaudeReply(earlyTranscript, 'early', dayStartMs + HOUR_MS);
  appendClaudeReply(lateTranscript, 'late', dayStartMs + 20 * HOUR_MS);

  t.mock.timers.enable({ apis: ['Date'], now: dayStartMs + 22 * HOUR_MS });
  assert.partialDeepStrictEqual(await scanner.runPass(), { outcome: 'complete', entries: 2 });
  assert.partialDeepStrictEqual(savedDays(), fullDay);
  assert.partialDeepStrictEqual(await scannerMissingATranscript.runPass(), { outcome: 'io-failed', entries: 1 });
  assert.partialDeepStrictEqual(savedDays(), fullDay);
  fs.rmSync(earlyTranscript);
  assert.partialDeepStrictEqual(await scannerAfterACleanup.runPass(), { outcome: 'complete', entries: 1 });
  assert.partialDeepStrictEqual(savedDays(), fullDay);
  t.mock.timers.setTime(dayStartMs + 34 * HOUR_MS);
  assert.partialDeepStrictEqual(await scanner.runPass(), { outcome: 'complete', entries: 1 });
  assert.partialDeepStrictEqual(savedDays(), fullDay);
});
