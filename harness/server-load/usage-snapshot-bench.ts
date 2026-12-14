import '../support/disable-telemetry.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { SCAN_SNAPSHOT_VERSION, scanConfigKey } from '../../server/usage/core/usage-scan-core.ts';
import { createUsageScanner } from '../../server/usage/usage-scanner.ts';
import type { UsageScanSnapshot, UsageScanSnapshotEntry } from '../../shared/contracts/usage-scan-snapshot.ts';

const STEP_LINE_PREFIX = '[usage-snapshot] ';
const LOOP_DELAY_RESOLUTION_MS = 1;
const APP_VERSION = 'bench';
const RETAIN_DAYS = 90;
const COST_MODE = 'auto';
const VENDORS = { codex: false, grok: false, kimi: false, antigravity: false, pi: false, opencode: false };
const FILES_PER_PROJECT = 200;
const ENTRY_SPREAD_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const MODELS = ['bench-model-large', 'bench-model-medium', 'bench-model-small'];
const TRANSCRIPT_LINE = '{}\n';

const { values: flags } = parseArgs({
  options: {
    entries: { type: 'string', default: '40000' },
    files: { type: 'string', default: '16000' },
    'budget-ms': { type: 'string' },
  },
});

const entryCount = Number(flags.entries);
const fileCount = Number(flags.files);

const loopDelay = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
let previousStepAt = performance.now();
let worstLoopDelayMs = 0;

function megabytes(byteCount: number): number {
  return byteCount / 1_000_000;
}

function logStep(step: string, countsTowardBudget = false): void {
  const now = performance.now();
  const usage = process.memoryUsage();
  const loopDelayMaxMs = Math.max(0, loopDelay.max / 1e6 - LOOP_DELAY_RESOLUTION_MS);
  if (countsTowardBudget) worstLoopDelayMs = Math.max(worstLoopDelayMs, loopDelayMaxMs);
  console.error(`${STEP_LINE_PREFIX}${step}: +${Math.round(now - previousStepAt)} ms, heap ${Math.round(megabytes(usage.heapUsed))} MB, rss ${Math.round(megabytes(usage.rss))} MB, loop delay max ${Math.round(loopDelayMaxMs)} ms`);
  loopDelay.reset();
  previousStepAt = now;
}

function transcriptPath(projectsRoot: string, index: number): string {
  const project = `-home-bench-project-${Math.floor(index / FILES_PER_PROJECT)}`;
  return path.join(projectsRoot, project, `00000000-0000-4000-8000-${String(index).padStart(12, '0')}.jsonl`);
}

async function seedTranscripts(projectsRoot: string): Promise<UsageScanSnapshot['files']> {
  const cursors: UsageScanSnapshot['files'] = {};
  for (let index = 0; index < fileCount; index += 1) {
    const file = transcriptPath(projectsRoot, index);
    if (index % FILES_PER_PROJECT === 0) await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, TRANSCRIPT_LINE);
    const { size, mtimeMs } = await fs.promises.stat(file);
    cursors[file] = { size, mtimeMs, offset: size, carry: '', lineOrdinal: 1, vendorState: null, piState: null };
  }
  return cursors;
}

function syntheticEntry(index: number, nowMs: number): UsageScanSnapshotEntry {
  const timestampMs = nowMs - Math.floor((index / entryCount) * ENTRY_SPREAD_DAYS * DAY_MS);
  return {
    timestamp: new Date(timestampMs).toISOString(),
    timestampMs,
    project: `/home/bench/project-${index % 80}`,
    sessionId: `00000000-0000-4000-8000-${String(index % Math.max(1, fileCount)).padStart(12, '0')}`,
    requestId: `req_${index}`,
    messageId: `msg_${index}`,
    model: MODELS[index % MODELS.length] ?? null,
    isSidechain: index % 7 === 0,
    vendor: 'claude',
    cacheCreation5m: index % 900,
    cacheCreation1h: index % 300,
    input: 10 + (index % 4000),
    output: 20 + (index % 2000),
    cacheCreate: index % 1200,
    cacheRead: 1000 + (index % 90000),
    costUSD: null,
  };
}

async function run(): Promise<void> {
  const tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-usage-snapshot-'));
  try {
    const homeDir = path.join(tempDirectory, 'home');
    const projectsRoot = path.join(homeDir, '.claude', 'projects');
    const snapshotPath = path.join(tempDirectory, 'usage-scan-snapshot.json');
    const env = { HOME: homeDir };
    const nowMs = Date.now();
    const files = await seedTranscripts(projectsRoot);
    const snapshot: UsageScanSnapshot = {
      version: SCAN_SNAPSHOT_VERSION,
      configKey: scanConfigKey({ appVersion: APP_VERSION, vendors: VENDORS, extraProjectsDirs: [], costMode: COST_MODE, retainDays: RETAIN_DAYS, hasMonthlyBudget: false, env, homeDir }),
      savedAt: new Date(nowMs - 2 * DAY_MS).toISOString(),
      files,
      openCodeCursors: {},
      entries: Array.from({ length: entryCount }, (_unused, index) => syntheticEntry(index, nowMs)),
      codexRateLimits: null,
    };
    await fs.promises.writeFile(snapshotPath, `${JSON.stringify(snapshot)}\n`);
    const seededSnapshot = await fs.promises.stat(snapshotPath);
    logStep(`seeded ${fileCount} files and a ${Math.round(megabytes(seededSnapshot.size))} MB snapshot of ${entryCount} entries`);

    loopDelay.enable();
    const scanner = createUsageScanner({ env, homeDir, appVersion: APP_VERSION, vendors: VENDORS, costMode: COST_MODE, retainDays: RETAIN_DAYS, snapshotPath, snapshotMinIntervalMs: 0, logger: console });
    const restoring = await scanner.runPass({ force: false });
    logStep(`restore pass (entries ${restoring.entries}, outcome ${restoring.outcome}, scanner ${restoring.durationMs} ms)`, true);
    if (restoring.entries !== entryCount) throw new Error(`the snapshot restored ${restoring.entries} of ${entryCount} entries`);
    const snapshotAfterRestore = await fs.promises.stat(snapshotPath);

    await fs.promises.appendFile(transcriptPath(projectsRoot, 0), TRANSCRIPT_LINE);
    const persisting = await scanner.runPass({ force: false });
    const persistedSnapshot = await fs.promises.stat(snapshotPath);
    logStep(`persist pass (outcome ${persisting.outcome}, scanner ${persisting.durationMs} ms)`, true);
    if (persistedSnapshot.mtimeMs === snapshotAfterRestore.mtimeMs) throw new Error('the persist pass did not write the snapshot');

    const steady = await scanner.runPass({ force: false });
    logStep(`steady pass (scanner ${steady.durationMs} ms)`);
    loopDelay.disable();
  } finally {
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ entries: entryCount, files: fileCount, worstLoopDelayMs: Math.round(worstLoopDelayMs) }));
  if (flags['budget-ms'] && worstLoopDelayMs > Number(flags['budget-ms'])) {
    console.error(`${STEP_LINE_PREFIX}restore or persist held the event loop ${Math.round(worstLoopDelayMs)} ms, over the ${flags['budget-ms']} ms budget`);
    process.exitCode = 1;
  }
}

run().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
