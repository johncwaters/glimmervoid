import '../support/disable-telemetry.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { createUsageScanClient } from '../../server/usage/usage-scan-client.ts';
import type { UsageScanClient } from '../../server/usage/usage-scan-client.ts';
import type { UsageScanPass, UsageScanSettings } from '../../server/usage/core/usage-scan-messages-core.ts';
import { loadPricing } from '../../server/usage/usage-pricing.ts';
import { TRANSCRIPT_LOCATION_VARIABLES } from '../../tests/helpers/transcript-homes.ts';

const STEP_LINE_PREFIX = '[usage-scan] ';
const LOOP_DELAY_RESOLUTION_MS = 20;
const RETAIN_DAYS = 90;
const FILES_PER_PROJECT = 200;
const LINES_PER_FILE = 40;
const LINES_PER_REPLY = 5;
const TOOL_RESULT_TEXT = 'x'.repeat(4000);
const ENTRY_SPREAD_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const PRICED_MODEL_COUNT = 3000;
const SESSIONS_ASKED = 12;
const MAX_PASSES = 1000;

const { values: flags } = parseArgs({
  options: {
    files: { type: 'string', default: '2000' },
    home: { type: 'string' },
    'budget-ms': { type: 'string' },
  },
});

const fileCount = Number(flags.files);
const loopDelay = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
let worstMainThreadMs = 0;

function megabytes(byteCount: number): number {
  return Math.round(byteCount / 1_000_000);
}

function cpuMs({ user, system }: NodeJS.CpuUsage): number {
  return Math.round((user + system) / 1000);
}

async function measured<Value>(step: string, work: () => Promise<Value>, describe: (value: Value) => string): Promise<Value> {
  loopDelay.reset();
  const startedAt = performance.now();
  const processCpuAtStart = process.cpuUsage();
  const mainThreadCpuAtStart = process.threadCpuUsage();
  const value = await work();
  const mainThreadMs = cpuMs(process.threadCpuUsage(mainThreadCpuAtStart));
  const processMs = cpuMs(process.cpuUsage(processCpuAtStart));
  const { heapUsed, rss } = process.memoryUsage();
  const longestHoldMs = Math.max(0, Math.round(loopDelay.max / 1e6) - LOOP_DELAY_RESOLUTION_MS);
  worstMainThreadMs = Math.max(worstMainThreadMs, mainThreadMs);
  console.error(`${STEP_LINE_PREFIX}${step}: ${Math.round(performance.now() - startedAt)} ms, main thread CPU ${mainThreadMs} ms, process CPU ${processMs} ms, longest hold ${longestHoldMs} ms, main heap ${megabytes(heapUsed)} MB, rss ${megabytes(rss)} MB, ${describe(value)}`);
  return value;
}

function sessionIdAt(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function transcriptPath(projectsRoot: string, index: number): string {
  return path.join(projectsRoot, `-home-bench-project-${Math.floor(index / FILES_PER_PROJECT)}`, `${sessionIdAt(index)}.jsonl`);
}

function replyLine(fileIndex: number, replyId: string, timestampMs: number): string {
  return `${JSON.stringify({
    type: 'assistant',
    timestamp: new Date(timestampMs).toISOString(),
    sessionId: sessionIdAt(fileIndex),
    requestId: `req_${replyId}`,
    message: { id: `msg_${replyId}`, model: `bench-model-${fileIndex % 5}`, usage: { input_tokens: 10, output_tokens: 200, cache_creation_input_tokens: 900, cache_read_input_tokens: 40_000 } },
  })}\n`;
}

function transcriptText(fileIndex: number, nowMs: number): string {
  const timestampMs = nowMs - Math.floor((fileIndex / fileCount) * ENTRY_SPREAD_DAYS * DAY_MS);
  return Array.from({ length: LINES_PER_FILE }, (_unused, lineIndex) => (
    lineIndex % LINES_PER_REPLY === 0
      ? replyLine(fileIndex, `${fileIndex}_${lineIndex}`, timestampMs)
      : `${JSON.stringify({ type: 'user', sessionId: sessionIdAt(fileIndex), message: { role: 'user', content: TOOL_RESULT_TEXT } })}\n`
  )).join('');
}

async function seedTranscripts(projectsRoot: string, nowMs: number): Promise<void> {
  for (let index = 0; index < fileCount; index += 1) {
    const file = transcriptPath(projectsRoot, index);
    if (index % FILES_PER_PROJECT === 0) await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, transcriptText(index, nowMs));
  }
}

function useHome(homeDir: string): void {
  process.env.HOME = homeDir;
  for (const variable of [...TRANSCRIPT_LOCATION_VARIABLES, 'XDG_CONFIG_HOME']) delete process.env[variable];
}

function seededPrices(): UsageScanSettings['priceByModel'] {
  const price = { input_cost_per_token: 0.000003, output_cost_per_token: 0.000015, cache_creation_input_token_cost: 0.00000375, cache_read_input_token_cost: 0.0000003 };
  return new Map(Array.from({ length: PRICED_MODEL_COUNT }, (_unused, index) => [`bench-model-${index}`, price]));
}

async function sessionIdsIn(projectsRoot: string): Promise<string[]> {
  const sessionIds: string[] = [];
  for await (const transcript of fs.promises.glob('*/*.jsonl', { cwd: projectsRoot })) {
    sessionIds.push(path.basename(transcript, '.jsonl'));
    if (sessionIds.length === SESSIONS_ASKED) break;
  }
  return sessionIds;
}

function openScan(stateFolder: string, priceByModel: UsageScanSettings['priceByModel']): UsageScanClient {
  const settings: UsageScanSettings = {
    priceByModel,
    retainDays: RETAIN_DAYS,
    extraProjectsDirs: [],
    vendors: { codex: true, antigravity: true },
    warehousePath: path.join(stateFolder, 'usage-warehouse.json'),
    warehouseRetainDays: 365,
    snapshotPath: path.join(stateFolder, 'usage-scan-snapshot.json'),
    appVersion: 'bench',
    budget: { dailyUsd: 1000, monthlyUsd: 10_000, pauseAtLimit: false },
    lanesPath: null,
  };
  return createUsageScanClient({ settings, laneLog: { debugNote: () => {} } });
}

function describePass({ files, entries, newEntries, outcome }: UsageScanPass): string {
  return `${files} files, ${entries} entries, ${newEntries} new, ${outcome}`;
}

async function readUntilCaughtUp(scan: UsageScanClient, step: string): Promise<UsageScanPass> {
  for (let passNumber = 1; passNumber <= MAX_PASSES; passNumber += 1) {
    const pass = await measured(`${step}, pass ${passNumber}`, () => scan.runPass({ scopeDirs: null }), describePass);
    if (pass.outcome !== 'byte-limited') return pass;
  }
  throw new Error(`the scan did not catch up in ${MAX_PASSES} passes`);
}

async function measureQuestions(scan: UsageScanClient, sessionIds: string[]): Promise<void> {
  const targets = sessionIds.map((sessionId) => ({ vendor: 'claude', sessionId }));
  await measured('session costs', () => scan.sessionStats(targets), (statsByKey) => `${statsByKey.size} sessions`);
  await measured('report', () => scan.report(), (report) => `${Object.keys(report.ranges).length} ranges`);
}

async function measureAppendedReplies(scan: UsageScanClient, projectsRoot: string): Promise<void> {
  const file = transcriptPath(projectsRoot, 0);
  await fs.promises.appendFile(file, replyLine(0, 'appended_1', Date.now()));
  const fullPass = await measured('pass after one new reply', () => scan.runPass({ scopeDirs: null }), describePass);
  await fs.promises.appendFile(file, replyLine(0, 'appended_2', Date.now()));
  const nudgedPass = await measured('nudged pass after one new reply', () => scan.runPass({ scopeDirs: [path.dirname(file)] }), describePass);
  if (fullPass.newEntries !== 1 || nudgedPass.newEntries !== 1) throw new Error('a pass missed or repeated an appended reply');
}

async function measureScan(tempDirectory: string): Promise<{ entries: number; entriesReadAfterRestart: number }> {
  const homeDir = flags.home ? path.resolve(flags.home) : path.join(tempDirectory, 'home');
  const projectsRoot = path.join(homeDir, '.claude', 'projects');
  if (!flags.home) await measured('seed', () => seedTranscripts(projectsRoot, Date.now()), () => `${fileCount} files`);
  const priceByModel = flags.home ? (await loadPricing({ fetchEnabled: false })).table : seededPrices();
  const sessionIds = await sessionIdsIn(projectsRoot);
  worstMainThreadMs = 0;
  useHome(homeDir);
  const firstScan = openScan(tempDirectory, priceByModel);
  await readUntilCaughtUp(firstScan, 'first read');
  if (!flags.home) await measureAppendedReplies(firstScan, projectsRoot);
  await measureQuestions(firstScan, sessionIds);
  await firstScan.close();

  const restartedScan = openScan(tempDirectory, priceByModel);
  const { entries, newEntries } = await readUntilCaughtUp(restartedScan, 'after a restart');
  await measureQuestions(restartedScan, sessionIds);
  await restartedScan.close();
  return { entries, entriesReadAfterRestart: newEntries };
}

async function run(): Promise<void> {
  const tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-usage-scan-'));
  loopDelay.enable();
  try {
    const { entries, entriesReadAfterRestart } = await measureScan(tempDirectory);
    console.log(JSON.stringify({ files: flags.home ? null : fileCount, entries, entriesReadAfterRestart, worstMainThreadMs }));
  } finally {
    loopDelay.disable();
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
  if (flags['budget-ms'] && worstMainThreadMs > Number(flags['budget-ms'])) {
    console.error(`${STEP_LINE_PREFIX}one request used ${worstMainThreadMs} ms of main thread CPU, over the ${flags['budget-ms']} ms budget`);
    process.exitCode = 1;
  }
}

run().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
