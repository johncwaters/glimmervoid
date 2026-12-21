import '../support/disable-telemetry.ts';
import '../support/git-local-env.ts';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request, WebSocket as PageWebSocket } from 'playwright-core';
import WebSocket from 'ws';

import { HEARTBEAT_INTERVAL_MS } from '../../public/connection-supervisor-core.ts';
import { createBackend } from '../../server/backend/backend.ts';
import { isolateTranscriptHomes } from '../../tests/helpers/transcript-homes.ts';
import { dashboardClient } from '../../tests/helpers/dashboard-ws.ts';
import { addSession, createProject, listProcessesMentioning, quoteShell, runCommand, snapshotEnvironment } from '../site-capture/isolated-glimmervoid.ts';
import { connectControl, listen, prepareIsolatedEnvironment, removeHarnessTempDirectory, safeTextTail } from '../support/backend-harness.ts';
import { BROWSER_ENGINES, browserEngineNamed, browserTypeOf } from '../support/browser-engines.ts';
import type { BrowserEngine } from '../support/browser-engines.ts';
import { LoadCostResultSchema, T3_PROFILE_NAME, T3_ROWS, decideShellCheck, renderComparison, renderMarkdown, renderT3Markdown } from './report-core.ts';
import type { BoardReady, LoadCostResult, ScenarioResult, ShellCheck, StatusBurst, T3ProfileResult, T3Row, T3RowResult } from './report-core.ts';
import { CHANNELS, THREE_G_PROFILE, UNSHAPED_PROFILE, median, medianRunIndex } from './shaping-core.ts';
import { PONG, fillCompleteMarker } from './scrollback-agent.ts';
import { PHONE_HOST, createShapingProxy } from './shaping-proxy.ts';
import { runWhiteboardBench, runWhiteboardLayout, runWhiteboardReopen, runWhiteboardRetained } from './whiteboard-bench.ts';
import type { ChannelTallies, ShapingProxy } from './shaping-proxy.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLIENT_DIR = path.join(REPO_ROOT, 'dist', 'client');
const SCROLLBACK_AGENT_PATH = path.join(import.meta.dirname, 'scrollback-agent.ts');
const CLIENT_SOURCES = ['public', 'shared', 'assets', 'vite.config.ts', 'package.json', 'package-lock.json'];
const DEFAULT_ARTIFACTS_DIR = path.join(import.meta.dirname, 'artifacts');
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const PHONE_LABEL = 'Phone viewport 390x844';
const DESKTOP = { viewport: { width: 1440, height: 900 } };
const STATUS_BURST_DORMANT_ROWS = 22;
const STATUS_BURST_CHANGES = 120;
const STATUS_BURST_CYCLE = ['RUNNING', 'WAITING', 'RUNNING', 'IDLE'] as const;
const T3_DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const T3_DESKTOP_LABEL = 'Desktop viewport 1280x800';
const T3_THROTTLE = { offline: false, latency: 100, downloadThroughput: 20_000_000 / 8, uploadThroughput: -1 };
const NETWORK_QUIET_MS = 500;
const READY_TIMEOUT_MS = 240_000;
const SEED_TIMEOUT_MS = 30_000;
const AGENT_EXIT_TIMEOUT_MS = 15_000;
const SHUTDOWN_CAP_MS = 5_000;

interface FixtureSession {
  key: string;
  name: string;
  fillLines: number;
}

type ProfileName = '3g' | typeof T3_PROFILE_NAME;
const PROFILE_NAMES: readonly ProfileName[] = ['3g', T3_PROFILE_NAME];

interface HarnessOptions {
  isWakeRun: boolean;
  wakeCaseIds: string[];
  engine: BrowserEngine;
  profileName: ProfileName;
  runs: number;
  comparePath: string | null;
  artifactsDir: string;
  executablePath: string | undefined;
}

interface Fleet {
  port: number;
  projectPath: string;
  sessionIdByKey: Map<string, string>;
}

interface BoardReadyMeasurement {
  elapsedMs: number;
  httpBytesDown: number;
  requestPaths: string[];
}

interface RunMeasurement {
  elapsedMs: number;
  boardReady: BoardReadyMeasurement | null;
  channels: ChannelTallies;
  parsed: { controlJsonBytes: number; replayBytes: number };
  shellCheck: ShellCheck | null;
  statusBurst: StatusBurst | null;
}

interface Scenario {
  id: string;
  label: string;
  detail: string;
  measure(fleet: Fleet, browser: Browser, proxy: ShapingProxy): Promise<RunMeasurement>;
}

const SESSION_A: FixtureSession = { key: 'A', name: 'session-a', fillLines: 1500 };
const SESSION_B: FixtureSession = { key: 'B', name: 'session-b', fillLines: 300 };
const SESSION_C: FixtureSession = { key: 'C', name: 'session-c', fillLines: 50 };
const IDLE_FILLERS: FixtureSession[] = [1, 2, 3, 4, 5].map((number) => ({ key: `idle-${number}`, name: `idle-${number}`, fillLines: 20 }));
const FIXTURES: FixtureSession[] = [SESSION_A, SESSION_B, SESSION_C, ...IDLE_FILLERS];

function parseOptions(argv: readonly string[]): HarnessOptions {
  const options: HarnessOptions = { isWakeRun: false, wakeCaseIds: [], engine: 'chromium', profileName: '3g', runs: 3, comparePath: null, artifactsDir: DEFAULT_ARTIFACTS_DIR, executablePath: process.env.CHROME_PATH };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--wake') { options.isWakeRun = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    index += 1;
    if (flag === '--runs') {
      options.runs = Number.parseInt(value, 10);
      if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error('--runs needs a positive integer');
      continue;
    }
    if (flag === '--compare') { options.comparePath = path.resolve(value); continue; }
    if (flag === '--artifacts') { options.artifactsDir = path.resolve(value); continue; }
    if (flag === '--executable') { options.executablePath = path.resolve(value); continue; }
    if (flag === '--engine') { options.engine = parseEngine(value); continue; }
    if (flag === '--profile') { options.profileName = parseProfileName(value); continue; }
    if (flag === '--case') { options.wakeCaseIds.push(value); continue; }
    throw new Error(`unknown argument ${flag}`);
  }
  return options;
}

function parseEngine(value: string): BrowserEngine {
  const engine = browserEngineNamed(value);
  if (!engine) throw new Error(`--engine needs one of ${BROWSER_ENGINES.join(', ')}`);
  return engine;
}

function parseProfileName(value: string): ProfileName {
  const profileName = PROFILE_NAMES.find((candidate) => candidate === value);
  if (!profileName) throw new Error(`--profile needs one of ${PROFILE_NAMES.join(', ')}`);
  return profileName;
}

function payloadText(payload: string | Buffer): string {
  return typeof payload === 'string' ? payload : payload.toString('utf8');
}

async function waitFor(condition: () => boolean, timeoutMs: number, description: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`${description} within ${Math.round(timeoutMs / 1000)} s`);
    await sleep(20);
  }
}

function watchFirstOutput(controlSocket: WebSocket, sessionName: string): () => boolean {
  let hasOutput = false;
  const onMessage = (raw: Buffer): void => {
    const frame: unknown = JSON.parse(raw.toString('utf8'));
    if (typeof frame !== 'object' || frame === null) return;
    const status = frame as { type?: unknown; session?: unknown; transition?: { from?: unknown } };
    if (status.type !== 'session-status' || status.session !== sessionName || status.transition?.from !== 'STARTING') return;
    hasOutput = true;
    controlSocket.off('message', onMessage);
  };
  controlSocket.on('message', onMessage);
  return () => hasOutput;
}

async function seedScrollback(port: number, sessionId: string, fixture: FixtureSession): Promise<void> {
  const client = await dashboardClient(port);
  const socket = new WebSocket(client.url(`/terminals/${sessionId}?history=screen`), client.options);
  let received = '';
  socket.on('message', (raw: Buffer) => { received += raw.toString('utf8'); });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  try {
    const ping = setInterval(() => { socket.send(JSON.stringify({ type: 'input', data: 'ping\r' })); }, 1000);
    try {
      await waitFor(() => received.includes(PONG), SEED_TIMEOUT_MS, `${fixture.name} did not answer (terminal tail: ${safeTextTail(received, 400)})`);
    } finally {
      clearInterval(ping);
    }
    socket.send(JSON.stringify({ type: 'input', data: `fill ${fixture.fillLines}\r` }));
    await waitFor(() => received.includes(fillCompleteMarker(fixture.fillLines)), SEED_TIMEOUT_MS, `${fixture.name} did not write its scrollback`);
  } finally {
    socket.close();
  }
}

function watchPageSockets(page: Page) {
  let parsed = { controlJsonBytes: 0, replayBytes: 0 };
  let watchedSessionId = '';
  let fullScrollbackMarker = '';
  let isMeasuring = false;
  let isOpening = false;
  let hasFullScrollbackArrived = false;
  page.on('websocket', (socket: PageWebSocket) => {
    const socketPath = new URL(socket.url()).pathname;
    if (socketPath === '/control') {
      socket.on('framereceived', ({ payload }) => { if (isMeasuring && !hasFullScrollbackArrived) parsed.controlJsonBytes += Buffer.byteLength(payload); });
      return;
    }
    let viewText = '';
    socket.on('framereceived', ({ payload }) => {
      if (!isMeasuring || hasFullScrollbackArrived) return;
      parsed.replayBytes += Buffer.byteLength(payload);
      if (!isOpening || socketPath !== `/terminals/${watchedSessionId}`) return;
      viewText += payloadText(payload);
      hasFullScrollbackArrived = viewText.includes(fullScrollbackMarker);
    });
  });
  return {
    beginWindow(sessionId: string, fixture: FixtureSession) {
      parsed = { controlJsonBytes: 0, replayBytes: 0 };
      watchedSessionId = sessionId;
      fullScrollbackMarker = fillCompleteMarker(fixture.fillLines);
      isMeasuring = true;
      isOpening = false;
      hasFullScrollbackArrived = false;
    },
    markOpening() { isOpening = true; },
    hasFullScrollbackArrived: () => hasFullScrollbackArrived,
    endWindow() {
      isMeasuring = false;
      return parsed;
    },
  };
}

function watchNetworkQuiet(page: Page) {
  const inFlightRequests = new Set<Request>();
  let notifyNetworkQuiet: (() => void) | null = null;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  const armQuietTimer = () => {
    clearTimeout(quietTimer);
    if (inFlightRequests.size > 0 || !notifyNetworkQuiet) return;
    quietTimer = setTimeout(notifyNetworkQuiet, NETWORK_QUIET_MS);
  };
  const forgetRequest = (request: Request) => {
    inFlightRequests.delete(request);
    armQuietTimer();
  };
  page.on('request', (request) => {
    inFlightRequests.add(request);
    clearTimeout(quietTimer);
  });
  page.on('requestfailed', forgetRequest);
  page.on('requestfinished', forgetRequest);
  return () => new Promise<void>((resolve) => {
    notifyNetworkQuiet = resolve;
    armQuietTimer();
  });
}

function watchHttpSizes(page: Page) {
  const pending: Promise<{ url: string; status: number; bodyBytes: number; headerBytes: number; decodedBytes: number }>[] = [];
  let isCollecting = true;
  const settleRequests = watchNetworkQuiet(page);
  page.on('requestfinished', (request) => {
    if (!isCollecting) return;
    pending.push((async () => {
      const sizes = await request.sizes();
      const response = await request.response();
      const decodedBytes = response?.status() === 200 ? (await response.body()).length : 0;
      return { url: request.url(), status: response?.status() ?? 0, bodyBytes: sizes.responseBodySize, headerBytes: sizes.responseHeadersSize, decodedBytes };
    })());
  });
  const checkShell = async (proxyHttpBytes: number): Promise<ShellCheck> => {
    isCollecting = false;
    const finished = await Promise.all(pending);
    let browserReportedHttpBytes = 0;
    let assetFilesChecked = 0;
    const assetMismatches: string[] = [];
    for (const entry of finished) {
      browserReportedHttpBytes += entry.bodyBytes + entry.headerBytes;
      const pathname = new URL(entry.url).pathname;
      const assetPath = path.join(CLIENT_DIR, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
      if (entry.status !== 200 || !assetPath.startsWith(CLIENT_DIR) || !fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) continue;
      assetFilesChecked += 1;
      const sizeOnDisk = fs.statSync(assetPath).size;
      if (sizeOnDisk !== entry.decodedBytes) assetMismatches.push(`${pathname} ${entry.decodedBytes} != ${sizeOnDisk}`);
    }
    return decideShellCheck(proxyHttpBytes, browserReportedHttpBytes, assetFilesChecked, assetMismatches);
  };
  return { settleRequests, checkShell };
}

async function waitForPaint(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); }));
}

function phoneOriginOf(port: number): string {
  return `http://${PHONE_HOST}:${port}`;
}

async function allowPhoneOrigin(configPath: string, port: number): Promise<void> {
  const config: unknown = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  await fs.promises.writeFile(configPath, JSON.stringify({ ...Object(config), remote: { allowedOrigins: [phoneOriginOf(port)] } }));
}

async function loadDashboard(page: Page, port: number): Promise<void> {
  await page.goto(`${phoneOriginOf(port)}/`, { waitUntil: 'commit', timeout: READY_TIMEOUT_MS });
  await page.locator('body.app-ready').waitFor({ timeout: READY_TIMEOUT_MS });
}

function isRowTappable(rowSelector: string): boolean {
  const row = document.querySelector(rowSelector);
  if (!row) return false;
  const rect = row.getBoundingClientRect();
  return row.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
}

async function openSession(page: Page, sockets: ReturnType<typeof watchPageSockets>, sessionId: string, fixture: FixtureSession): Promise<void> {
  sockets.markOpening();
  const rowSelector = `.phone-board-list button.session-row[data-id="${sessionId}"]`;
  await page.waitForFunction(isRowTappable, rowSelector, { polling: 'raf', timeout: READY_TIMEOUT_MS });
  await page.locator(rowSelector).click({ timeout: READY_TIMEOUT_MS });
  await waitForFullScrollbackPainted(page, sockets, fixture);
}

async function waitForFullScrollbackPainted(page: Page, sockets: ReturnType<typeof watchPageSockets>, fixture: FixtureSession): Promise<void> {
  await waitFor(sockets.hasFullScrollbackArrived, READY_TIMEOUT_MS, `${fixture.name} replay never reached ready`);
  await waitForPaint(page);
}

interface AppReadySignal {
  selector: string;
  className: string;
}

const BOARD_READY_SIGNAL: AppReadySignal = { selector: 'body', className: 'app-ready' };
const APP_REVEALED_SIGNAL: AppReadySignal = { selector: '#loading-screen', className: 'fade-out' };

function recordAppReadyMoment(readySignal: AppReadySignal): void {
  const appReadyWindow = window as Window & { appReadyAtMs?: number };
  const observer = new MutationObserver(() => {
    if (!document.querySelector(readySignal.selector)?.classList.contains(readySignal.className)) return;
    appReadyWindow.appReadyAtMs = performance.now();
    observer.disconnect();
  });
  observer.observe(document, { subtree: true, attributes: true, attributeFilter: ['class'] });
}

function listRequestsStartedBeforeAppReady(): string[] {
  const appReadyAtMs = (window as Window & { appReadyAtMs?: number }).appReadyAtMs ?? Number.POSITIVE_INFINITY;
  const resourcePaths = performance.getEntriesByType('resource')
    .filter((entry) => entry.startTime <= appReadyAtMs)
    .map((entry) => new URL(entry.name).pathname);
  return [location.pathname, ...resourcePaths];
}

async function measureBoardReady(page: Page, port: number, proxy: ShapingProxy, timerStartedAt: number): Promise<BoardReadyMeasurement> {
  await page.addInitScript(recordAppReadyMoment, BOARD_READY_SIGNAL);
  await loadDashboard(page, port);
  const elapsedMs = performance.now() - timerStartedAt;
  const httpBytesDown = proxy.readHttpBytesDown();
  return { elapsedMs, httpBytesDown, requestPaths: await page.evaluate(listRequestsStartedBeforeAppReady) };
}

async function withFreshPage<T>(browser: Browser, contextOptions: BrowserContextOptions, work: (page: Page, sockets: ReturnType<typeof watchPageSockets>) => Promise<T>): Promise<T> {
  const context: BrowserContext = await browser.newContext(contextOptions);
  try {
    const page = await context.newPage();
    return await work(page, watchPageSockets(page));
  } finally {
    await context.close();
  }
}

interface StoppedTimer {
  elapsedMs: number;
  boardReady: BoardReadyMeasurement | null;
  httpSizes: ReturnType<typeof watchHttpSizes> | null;
}

async function collectMeasurement(sockets: ReturnType<typeof watchPageSockets>, proxy: ShapingProxy, stoppedTimer: StoppedTimer): Promise<RunMeasurement> {
  const parsed = sockets.endWindow();
  await stoppedTimer.httpSizes?.settleRequests();
  const channels = await proxy.endMeasure();
  const shellCheck = stoppedTimer.httpSizes ? await stoppedTimer.httpSizes.checkShell(channels.http.wireBytesDown) : null;
  return { elapsedMs: stoppedTimer.elapsedMs, boardReady: stoppedTimer.boardReady, channels, parsed, shellCheck, statusBurst: null };
}

function measureColdVisit(fleet: Fleet, browser: Browser, proxy: ShapingProxy, fixture: FixtureSession): Promise<RunMeasurement> {
  const sessionId = fleet.sessionIdByKey.get(fixture.key) ?? '';
  return withFreshPage(browser, PHONE, async (page, sockets) => {
    const httpSizes = watchHttpSizes(page);
    sockets.beginWindow(sessionId, fixture);
    proxy.beginMeasure();
    const timerStartedAt = performance.now();
    const boardReady = await measureBoardReady(page, fleet.port, proxy, timerStartedAt);
    await openSession(page, sockets, sessionId, fixture);
    const elapsedMs = performance.now() - timerStartedAt;
    return collectMeasurement(sockets, proxy, { elapsedMs, boardReady, httpSizes });
  });
}

function measureReconnectVisit(fleet: Fleet, browser: Browser, proxy: ShapingProxy, fixture: FixtureSession): Promise<RunMeasurement> {
  const sessionId = fleet.sessionIdByKey.get(fixture.key) ?? '';
  return withFreshPage(browser, PHONE, async (page, sockets) => {
    sockets.beginWindow(sessionId, fixture);
    await loadDashboard(page, fleet.port);
    await openSession(page, sockets, sessionId, fixture);
    sockets.endWindow();
    sockets.beginWindow(sessionId, fixture);
    proxy.beginMeasure();
    const timerStartedAt = performance.now();
    sockets.markOpening();
    await page.reload({ waitUntil: 'commit', timeout: READY_TIMEOUT_MS });
    await waitForFullScrollbackPainted(page, sockets, fixture);
    const elapsedMs = performance.now() - timerStartedAt;
    return collectMeasurement(sockets, proxy, { elapsedMs, boardReady: null, httpSizes: null });
  });
}

function measureOpenVisit(fleet: Fleet, browser: Browser, proxy: ShapingProxy, fixture: FixtureSession): Promise<RunMeasurement> {
  const sessionId = fleet.sessionIdByKey.get(fixture.key) ?? '';
  return withFreshPage(browser, PHONE, async (page, sockets) => {
    const waitForNetworkQuiet = watchNetworkQuiet(page);
    sockets.beginWindow(sessionId, fixture);
    await loadDashboard(page, fleet.port);
    await waitForNetworkQuiet();
    sockets.endWindow();
    sockets.beginWindow(sessionId, fixture);
    proxy.beginMeasure();
    const timerStartedAt = performance.now();
    await openSession(page, sockets, sessionId, fixture);
    const elapsedMs = performance.now() - timerStartedAt;
    return collectMeasurement(sockets, proxy, { elapsedMs, boardReady: null, httpSizes: null });
  });
}

interface BurstSession {
  id: string;
  name: string;
}

interface BurstFrame {
  id: string;
  name: string;
  from: string;
  to: string;
}

function recordControlSockets(): void {
  const NativeWebSocket = window.WebSocket;
  const controlSockets: InstanceType<typeof window.WebSocket>[] = [];
  Reflect.set(window, '__controlSockets', controlSockets);
  window.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      if (new URL(url, location.href).pathname === '/control') controlSockets.push(this);
    }
  };
}

function statusBurstFrames(sessions: readonly BurstSession[]): BurstFrame[] {
  const stepBySessionId = new Map<string, number>();
  const frames: BurstFrame[] = [];
  for (let change = 0; change < STATUS_BURST_CHANGES; change += 1) {
    const session = sessions[change % sessions.length];
    if (!session) break;
    const step = stepBySessionId.get(session.id) ?? 0;
    const from = step === 0 ? 'IDLE' : STATUS_BURST_CYCLE[(step - 1) % STATUS_BURST_CYCLE.length] ?? 'IDLE';
    const to = STATUS_BURST_CYCLE[step % STATUS_BURST_CYCLE.length] ?? 'IDLE';
    stepBySessionId.set(session.id, step + 1);
    frames.push({ id: session.id, name: session.name, from, to });
  }
  const restingFrames = [...stepBySessionId.keys()].flatMap((id): BurstFrame[] => {
    const lastFrame = frames.findLast((frame) => frame.id === id);
    if (!lastFrame || lastFrame.to === 'IDLE') return [];
    return [{ id, name: lastFrame.name, from: lastFrame.to, to: 'IDLE' }];
  });
  return [...frames, ...restingFrames];
}

function controlFrameOf(frame: BurstFrame, timestamp: number): Record<string, unknown> {
  return { type: 'session-status', id: frame.id, session: frame.name, transition: { from: frame.from, to: frame.to, event: 'load-cost' }, timestamp };
}

function dormantRowFrames(projectPath: string, timestamp: number): Record<string, unknown>[] {
  return Array.from({ length: STATUS_BURST_DORMANT_ROWS }, (_, index) => ({
    type: 'session-added', id: `load-cost-dormant-${index + 1}`, session: `dormant-${index + 1}`, path: projectPath, agent: 'claude-code',
    state: 'DORMANT', stateSince: timestamp, skipPerms: false, saneYolo: false, worktree: false, resumeSessionId: null,
  }));
}

async function injectStatusBurst({ dormantFrames, burstFrames }: { dormantFrames: readonly Record<string, unknown>[]; burstFrames: readonly Record<string, unknown>[] }): Promise<{ mutationRecords: number; elapsedMs: number }> {
  const sockets: unknown = Reflect.get(window, '__controlSockets');
  const controlSocket = Array.isArray(sockets) ? sockets.at(-1) : undefined;
  if (!(controlSocket instanceof window.WebSocket)) throw new Error('the dashboard opened no control socket');
  const deliver = (frame: Record<string, unknown>) => controlSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  const nextPaint = () => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); });
  for (const frame of dormantFrames) deliver(frame);
  await nextPaint();
  let mutationRecords = 0;
  const observer = new MutationObserver((records) => { mutationRecords += records.length; });
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  const startedAtMs = performance.now();
  for (const frame of burstFrames) {
    deliver(frame);
    await nextPaint();
  }
  mutationRecords += observer.takeRecords().length;
  observer.disconnect();
  return { mutationRecords, elapsedMs: performance.now() - startedAtMs };
}

function scriptSecondsOf(metrics: readonly { name: string; value: number }[]): number {
  return metrics.find((metric) => metric.name === 'ScriptDuration')?.value ?? 0;
}

async function measureStatusBurst(fleet: Fleet, browser: Browser, proxy: ShapingProxy): Promise<RunMeasurement> {
  const sessions = FIXTURES.map((fixture): BurstSession => ({ id: fleet.sessionIdByKey.get(fixture.key) ?? '', name: fixture.name }));
  const context = await browser.newContext(DESKTOP);
  try {
    const page = await context.newPage();
    await page.addInitScript(recordControlSockets);
    await loadDashboard(page, fleet.port);
    await waitForPaint(page);
    const timestamp = Date.now();
    const burstFrames = statusBurstFrames(sessions);
    const cdp = browser.browserType().name() === 'chromium' ? await context.newCDPSession(page) : null;
    await cdp?.send('Performance.enable');
    const scriptSecondsBefore = cdp ? scriptSecondsOf((await cdp.send('Performance.getMetrics')).metrics) : 0;
    proxy.beginMeasure();
    const burst = await page.evaluate(injectStatusBurst, {
      dormantFrames: dormantRowFrames(fleet.projectPath, timestamp),
      burstFrames: burstFrames.map((frame) => controlFrameOf(frame, timestamp)),
    });
    const channels = await proxy.endMeasure();
    const scriptSecondsAfter = cdp ? scriptSecondsOf((await cdp.send('Performance.getMetrics')).metrics) : 0;
    const statusBurst: StatusBurst = {
      sessionRows: sessions.length + STATUS_BURST_DORMANT_ROWS,
      changes: burstFrames.length,
      mutationsPerChange: burst.mutationRecords / burstFrames.length,
      scriptMsPerChange: cdp ? ((scriptSecondsAfter - scriptSecondsBefore) * 1000) / burstFrames.length : null,
    };
    return { elapsedMs: burst.elapsedMs, boardReady: null, channels, parsed: { controlJsonBytes: 0, replayBytes: 0 }, shellCheck: null, statusBurst };
  } finally {
    await context.close();
  }
}

const SCENARIOS: Scenario[] = [
  { id: 'cold', label: 'Cold connect', detail: 'shell + session A', measure: (fleet, browser, proxy) => measureColdVisit(fleet, browser, proxy, SESSION_A) },
  { id: 'reconnect', label: 'Reconnect', detail: 'warm-cache reload, session A restores', measure: (fleet, browser, proxy) => measureReconnectVisit(fleet, browser, proxy, SESSION_A) },
  { id: 'open-a', label: 'Open session A', detail: `${SESSION_A.fillLines} lines, settled board`, measure: (fleet, browser, proxy) => measureOpenVisit(fleet, browser, proxy, SESSION_A) },
  { id: 'open-b', label: 'Open session B', detail: `${SESSION_B.fillLines} lines, settled board`, measure: (fleet, browser, proxy) => measureOpenVisit(fleet, browser, proxy, SESSION_B) },
  { id: 'open-c', label: 'Open session C', detail: `${SESSION_C.fillLines} lines, settled board`, measure: (fleet, browser, proxy) => measureOpenVisit(fleet, browser, proxy, SESSION_C) },
  { id: 'status-burst', label: 'Status burst', detail: `desktop, ${FIXTURES.length + STATUS_BURST_DORMANT_ROWS} sessions, one status change per frame`, measure: measureStatusBurst },
];

function summarizeBoardReady(measurements: readonly RunMeasurement[]): BoardReady | null {
  const boardReadyRuns = measurements.flatMap((measurement) => (measurement.boardReady ? [measurement.boardReady] : []));
  const runsMs = boardReadyRuns.map((boardReadyRun) => boardReadyRun.elapsedMs);
  const representative = boardReadyRuns[medianRunIndex(runsMs)];
  if (!representative) return null;
  return { runsMs, medianMs: median(runsMs), httpBytesDown: representative.httpBytesDown, requestPaths: representative.requestPaths };
}

async function runScenario(scenario: Scenario, runs: number, fleet: Fleet, browser: Browser, proxy: ShapingProxy): Promise<{ result: ScenarioResult; shellCheck: ShellCheck | null }> {
  const measurements: RunMeasurement[] = [];
  for (let run = 0; run < runs; run += 1) {
    const measurement = await scenario.measure(fleet, browser, proxy);
    console.log(`${scenario.label} run ${run + 1}: ${(measurement.elapsedMs / 1000).toFixed(2)} s`);
    measurements.push(measurement);
  }
  const runsMs = measurements.map((measurement) => measurement.elapsedMs);
  const representative = measurements[medianRunIndex(runsMs)] ?? measurements[0];
  if (!representative) throw new Error(`${scenario.label} produced no runs`);
  return {
    result: { id: scenario.id, label: scenario.label, detail: scenario.detail, runsMs, medianMs: median(runsMs), channels: representative.channels, parsed: representative.parsed, boardReady: summarizeBoardReady(measurements), statusBurst: representative.statusBurst },
    shellCheck: representative.shellCheck,
  };
}

async function throttleLikeT3(page: Page): Promise<void> {
  const cdpSession = await page.context().newCDPSession(page);
  await cdpSession.send('Network.enable');
  await cdpSession.send('Network.emulateNetworkConditions', T3_THROTTLE);
}

async function waitForAppRevealed(page: Page): Promise<void> {
  await page.waitForFunction(() => (window as Window & { appReadyAtMs?: number }).appReadyAtMs !== undefined, undefined, { polling: 'raf', timeout: READY_TIMEOUT_MS });
}

function navigateForVisit(page: Page, visit: T3Row['visit'], dashboardUrl: string): Promise<unknown> {
  if (visit === 'warm') return page.reload({ waitUntil: 'commit', timeout: READY_TIMEOUT_MS });
  return page.goto(dashboardUrl, { waitUntil: 'commit', timeout: READY_TIMEOUT_MS });
}

function measureT3Visit(fleet: Fleet, browser: Browser, proxy: ShapingProxy, row: T3Row): Promise<{ elapsedMs: number; wireBytesDown: number }> {
  const dashboardUrl = `http://127.0.0.1:${fleet.port}/`;
  return withFreshPage(browser, T3_DESKTOP, async (page) => {
    await page.addInitScript(recordAppReadyMoment, APP_REVEALED_SIGNAL);
    if (row.isThrottled) await throttleLikeT3(page);
    if (row.visit === 'warm') {
      await page.goto(dashboardUrl, { waitUntil: 'commit', timeout: READY_TIMEOUT_MS });
      await waitForAppRevealed(page);
    }
    proxy.beginMeasure();
    const timerStartedAt = performance.now();
    await navigateForVisit(page, row.visit, dashboardUrl);
    await waitForAppRevealed(page);
    const elapsedMs = performance.now() - timerStartedAt;
    const channels = await proxy.endMeasure();
    return { elapsedMs, wireBytesDown: CHANNELS.reduce((total, channel) => total + channels[channel].wireBytesDown, 0) };
  });
}

async function runT3Row(row: T3Row, runs: number, fleet: Fleet, browser: Browser, proxy: ShapingProxy): Promise<T3RowResult> {
  const measurements: { elapsedMs: number; wireBytesDown: number }[] = [];
  for (let run = 0; run < runs; run += 1) {
    const measurement = await measureT3Visit(fleet, browser, proxy, row);
    console.log(`${row.label} run ${run + 1}: ${(measurement.elapsedMs / 1000).toFixed(2)} s`);
    measurements.push(measurement);
  }
  const runsMs = measurements.map((measurement) => measurement.elapsedMs);
  const representative = measurements[medianRunIndex(runsMs)] ?? measurements[0];
  if (!representative) throw new Error(`${row.label} produced no runs`);
  return { id: row.id, label: row.label, runsMs, medianMs: median(runsMs), wireBytesDown: representative.wireBytesDown, t3PublishedMs: row.t3PublishedMs };
}

function measureT3Profile(options: HarnessOptions): Promise<T3ProfileResult> {
  return withFleet(options, async (fleet, browser, proxy) => {
    const rows: T3RowResult[] = [];
    for (const row of T3_ROWS) rows.push(await runT3Row(row, options.runs, fleet, browser, proxy));
    return { schemaVersion: 1, profile: T3_PROFILE_NAME, commit: await currentCommit(), recordedAt: new Date().toISOString(), viewport: T3_DESKTOP_LABEL, runs: options.runs, rows };
  });
}

const WAKE_HIDDEN_MS = 20_000;
const WAKE_WAIT_MS = 30_000;

type WakeCaseId = 'healthy' | 'stalled' | 'stalled-visible' | 'busy-visible' | 'wedged-handshake' | 'slow-handshake';

interface WakeCase {
  id: WakeCaseId;
  detail: string;
  boundMs: number;
  measure(visit: WakeVisit): Promise<number>;
}

interface WakeVisit {
  proxy: ShapingProxy;
  watch: ReturnType<typeof watchWakeSockets>;
  hide(): Promise<void>;
  show(): Promise<void>;
}

interface SocketMoment {
  path: string;
  moment: 'constructing' | 'created' | 'open' | 'closed' | 'shown' | 'hidden';
  atMs: number;
}

function recordSocketMoments(): void {
  const NativeWebSocket = window.WebSocket;
  const socketMoments: SocketMoment[] = [];
  Reflect.set(window, '__socketMoments', socketMoments);
  document.addEventListener('visibilitychange', () => socketMoments.push({ path: 'page', moment: document.visibilityState === 'visible' ? 'shown' : 'hidden', atMs: performance.now() }), true);
  window.WebSocket = class extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const constructingAtMs = performance.now();
      super(url, protocols);
      const path = new URL(url, location.href).pathname;
      socketMoments.push({ path, moment: 'constructing', atMs: constructingAtMs });
      socketMoments.push({ path, moment: 'created', atMs: performance.now() });
      this.addEventListener('open', () => socketMoments.push({ path, moment: 'open', atMs: performance.now() }));
      this.addEventListener('close', () => socketMoments.push({ path, moment: 'closed', atMs: performance.now() }));
    }
  };
}

function readSocketMoments(): SocketMoment[] {
  const socketMoments: unknown = Reflect.get(window, '__socketMoments');
  return Array.isArray(socketMoments) ? socketMoments : [];
}

function watchWakeSockets(page: Page, sessionId: string, fullScrollbackMarker: string) {
  let armedAtMs: number | null = null;
  let pageArmedAtMs = 0;
  let fullScrollbackArrivedMs: number | null = null;
  let heartbeatAnswerCount = 0;
  page.on('websocket', (socket: PageWebSocket) => {
    if (new URL(socket.url()).pathname !== '/control') return;
    socket.on('framereceived', ({ payload }) => {
      if (payloadText(payload).startsWith('{"type":"pong"')) heartbeatAnswerCount += 1;
    });
  });
  page.on('websocket', (socket: PageWebSocket) => {
    if (new URL(socket.url()).pathname !== `/terminals/${sessionId}`) return;
    let viewText = '';
    socket.on('framereceived', ({ payload }) => {
      if (armedAtMs === null || fullScrollbackArrivedMs !== null) return;
      viewText += payloadText(payload);
      if (viewText.includes(fullScrollbackMarker)) fullScrollbackArrivedMs = performance.now() - armedAtMs;
    });
  });
  return {
    async arm() {
      pageArmedAtMs = await page.evaluate(() => performance.now());
      armedAtMs = performance.now();
      fullScrollbackArrivedMs = null;
    },
    async socketMomentsSinceArm(): Promise<SocketMoment[]> {
      const socketMoments = await page.evaluate(readSocketMoments);
      return socketMoments.filter((socketMoment) => socketMoment.atMs >= pageArmedAtMs).map((socketMoment) => ({ ...socketMoment, atMs: socketMoment.atMs - pageArmedAtMs }));
    },
    fullScrollbackArrivedMs: () => fullScrollbackArrivedMs,
    heartbeatAnswerCount: () => heartbeatAnswerCount,
  };
}

function describeSocketMoments(socketMoments: readonly SocketMoment[]): string {
  return socketMoments.map((socketMoment) => `${Math.round(socketMoment.atMs)} ${socketMoment.moment} ${socketMoment.path.startsWith('/terminals/') ? 'terminal' : socketMoment.path}`).join(', ');
}

function overrideVisibility(isHidden: boolean): void {
  Reflect.deleteProperty(document, 'visibilityState');
  Reflect.deleteProperty(document, 'hidden');
  if (isHidden) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  }
  document.dispatchEvent(new Event('visibilitychange'));
}

async function waitForFullScrollbackArrived(watch: WakeVisit['watch'], description: string): Promise<number> {
  await waitFor(() => watch.fullScrollbackArrivedMs() !== null, WAKE_WAIT_MS, description);
  return watch.fullScrollbackArrivedMs() ?? Number.POSITIVE_INFINITY;
}

async function measureControlRetryGap(watch: WakeVisit['watch']): Promise<number> {
  const deadline = Date.now() + WAKE_WAIT_MS;
  while (Date.now() < deadline) {
    const controlCreatedMs = (await watch.socketMomentsSinceArm()).filter((socketMoment) => socketMoment.path === '/control' && socketMoment.moment === 'created').map((socketMoment) => socketMoment.atMs);
    const [firstAttemptMs, retryMs] = controlCreatedMs;
    if (firstAttemptMs !== undefined && retryMs !== undefined) return retryMs - firstAttemptMs;
    await sleep(100);
  }
  throw new Error(`a wedged control handshake was never retried within ${Math.round(WAKE_WAIT_MS / 1000)} s`);
}

const SLOW_HANDSHAKE_DELAY_MS = 2500;
const BUSY_SERVER_MS = 8000;
const BUSY_START_BEFORE_PING_MS = 2000;
const WAKE_PING_DEADLINE_MS = 1500;
const WAKE_SETTLE_MS = 3000;

function holdHarnessEventLoop(holdMs: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
}

async function failIfNoControlRaceStarted(watch: WakeVisit['watch']): Promise<void> {
  const controlCreated = (await watch.socketMomentsSinceArm()).some((socketMoment) => socketMoment.path === '/control' && socketMoment.moment === 'created');
  if (!controlCreated) throw new Error('the busy server never made the dashboard miss a heartbeat, so nothing was measured');
}

async function failIfAnySocketReplaced(watch: WakeVisit['watch']): Promise<number> {
  await sleep(WAKE_SETTLE_MS);
  const openedPaths = (await watch.socketMomentsSinceArm()).filter((socketMoment) => socketMoment.moment === 'open').map((socketMoment) => socketMoment.path);
  if (openedPaths.length > 0) throw new Error(`a connection that kept working replaced its sockets: ${openedPaths.join(', ')}`);
  return 0;
}

const WAKE_CASES: WakeCase[] = [
  {
    id: 'healthy',
    detail: 'hidden 20 s, connection still working; fails if any socket reopens',
    boundMs: 0,
    async measure({ watch, hide, show }) {
      await hide();
      await sleep(WAKE_HIDDEN_MS);
      await show();
      return failIfAnySocketReplaced(watch);
    },
  },
  {
    id: 'stalled',
    detail: 'hidden 20 s, connection silently dead, ms to shown terminal live',
    boundMs: 2500,
    async measure({ proxy, watch, hide, show }) {
      await hide();
      proxy.stallOpenConnections();
      await sleep(WAKE_HIDDEN_MS);
      await show();
      return waitForFullScrollbackArrived(watch, 'the shown terminal did not come back after a stalled wake');
    },
  },
  {
    id: 'stalled-visible',
    detail: 'connection silently dead while shown, ms to shown terminal live',
    boundMs: 20_000,
    async measure({ proxy, watch }) {
      await watch.arm();
      proxy.stallOpenConnections();
      return waitForFullScrollbackArrived(watch, 'a connection that died while shown was never replaced');
    },
  },
  {
    id: 'busy-visible',
    detail: `server busy ${BUSY_SERVER_MS} ms across a heartbeat ping while shown; fails if any socket reopens`,
    boundMs: 0,
    async measure({ watch }) {
      const answersBefore = watch.heartbeatAnswerCount();
      await waitFor(() => watch.heartbeatAnswerCount() > answersBefore, WAKE_WAIT_MS, 'no heartbeat ping was answered');
      await sleep(HEARTBEAT_INTERVAL_MS - BUSY_START_BEFORE_PING_MS);
      await watch.arm();
      holdHarnessEventLoop(BUSY_SERVER_MS);
      const elapsedMs = await failIfAnySocketReplaced(watch);
      await failIfNoControlRaceStarted(watch);
      return elapsedMs;
    },
  },
  {
    id: 'wedged-handshake',
    detail: 'new connections never answer, ms from first control attempt to its retry',
    boundMs: 8000,
    async measure({ proxy, watch, hide, show }) {
      await hide();
      proxy.stallOpenConnections();
      proxy.setWedgingNewConnections(true);
      await sleep(WAKE_HIDDEN_MS);
      await show();
      const controlRetryGapMs = await measureControlRetryGap(watch);
      proxy.setWedgingNewConnections(false);
      await waitForFullScrollbackArrived(watch, 'the shown terminal did not come back once handshakes were answered again');
      return controlRetryGapMs;
    },
  },
  {
    id: 'slow-handshake',
    detail: `hidden 20 s, connection silently dead, every WebSocket upgrade answered after ${SLOW_HANDSHAKE_DELAY_MS} ms, ms to shown terminal live`,
    boundMs: WAKE_PING_DEADLINE_MS + SLOW_HANDSHAKE_DELAY_MS + 1500,
    async measure({ proxy, watch, hide, show }) {
      await hide();
      proxy.stallOpenConnections();
      proxy.setUpgradeDelayMs(SLOW_HANDSHAKE_DELAY_MS);
      await sleep(WAKE_HIDDEN_MS);
      try {
        await show();
        return await waitForFullScrollbackArrived(watch, 'the shown terminal never came back while every handshake took longer than the handshake deadline');
      } finally {
        proxy.setUpgradeDelayMs(0);
      }
    },
  },
];

async function measureWakeCase(wakeCase: WakeCase, engine: BrowserEngine, fleet: Fleet, browser: Browser, proxy: ShapingProxy): Promise<{ elapsedMs: number; socketMoments: SocketMoment[] }> {
  const sessionId = fleet.sessionIdByKey.get(SESSION_A.key) ?? '';
  const context = await browser.newContext(PHONE);
  try {
    const page = await context.newPage();
    await page.addInitScript(recordSocketMoments);
    const sockets = watchPageSockets(page);
    const watch = watchWakeSockets(page, sessionId, fillCompleteMarker(SESSION_A.fillLines));
    sockets.beginWindow(sessionId, SESSION_A);
    await loadDashboard(page, fleet.port);
    await openSession(page, sockets, sessionId, SESSION_A);
    sockets.endWindow();
    const cdp = engine === 'chromium' ? await context.newCDPSession(page) : null;
    const hide = async () => {
      await page.evaluate(overrideVisibility, true);
      await cdp?.send('Page.setWebLifecycleState', { state: 'frozen' });
    };
    const show = async () => {
      await cdp?.send('Page.setWebLifecycleState', { state: 'active' });
      await watch.arm();
      await page.evaluate(overrideVisibility, false);
    };
    const elapsedMs = await wakeCase.measure({ proxy, watch, hide, show }).catch(async (error: unknown) => {
      console.log(`  sockets at failure: ${describeSocketMoments(await watch.socketMomentsSinceArm())}`);
      throw error;
    });
    return { elapsedMs, socketMoments: await watch.socketMomentsSinceArm() };
  } finally {
    proxy.setWedgingNewConnections(false);
    await context.close();
  }
}

async function runWakeCases(options: HarnessOptions, fleet: Fleet, browser: Browser, proxy: ShapingProxy): Promise<string[]> {
  const missedBounds: string[] = [];
  const unknownCaseIds = options.wakeCaseIds.filter((caseId) => !WAKE_CASES.some((wakeCase) => wakeCase.id === caseId));
  if (unknownCaseIds.length > 0) throw new Error(`unknown --case ${unknownCaseIds.join(', ')}; known: ${WAKE_CASES.map((wakeCase) => wakeCase.id).join(', ')}`);
  const wakeCases = options.wakeCaseIds.length > 0 ? WAKE_CASES.filter((wakeCase) => options.wakeCaseIds.includes(wakeCase.id)) : WAKE_CASES;
  for (const wakeCase of wakeCases) {
    const runsMs: number[] = [];
    for (let run = 0; run < options.runs; run += 1) {
      const { elapsedMs, socketMoments } = await measureWakeCase(wakeCase, options.engine, fleet, browser, proxy);
      console.log(`wake ${options.engine} ${wakeCase.id} run ${run + 1}: ${Math.round(elapsedMs)} ms (bound ${wakeCase.boundMs} ms; ${wakeCase.detail})`);
      console.log(`  sockets: ${describeSocketMoments(socketMoments)}`);
      runsMs.push(elapsedMs);
    }
    const slowestMs = Math.max(...runsMs);
    if (slowestMs > wakeCase.boundMs) missedBounds.push(`${wakeCase.id} took ${Math.round(slowestMs)} ms, bound ${wakeCase.boundMs} ms`);
  }
  return missedBounds;
}

function launchEngine(engine: BrowserEngine, proxyPort: number, executablePath: string | undefined): Promise<Browser> {
  return browserTypeOf(engine).then((browserType) => {
    const proxyServer = `socks5://127.0.0.1:${proxyPort}`;
    if (engine === 'chromium') {
      return browserType.launch({ headless: true, executablePath, args: [`--proxy-server=${proxyServer}`, '--proxy-bypass-list=<-loopback>'] });
    }
    return browserType.launch({ headless: true, proxy: { server: proxyServer, bypass: '<-loopback>' } });
  });
}

async function writeShim(tempDirectory: string): Promise<void> {
  const shimDirectory = path.join(tempDirectory, 'shim');
  await fs.promises.mkdir(shimDirectory);
  await fs.promises.writeFile(path.join(shimDirectory, 'claude'), `#!/bin/sh\nexec ${quoteShell(process.execPath)} ${quoteShell(SCROLLBACK_AGENT_PATH)} "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${shimDirectory}${path.delimiter}${process.env.PATH ?? ''}`;
}

async function stopBackend(backend: ReturnType<typeof createBackend>, httpServer: http.Server): Promise<void> {
  const outcome = backend.shutdown();
  const settled = Promise.allSettled([...outcome.reaps, ...outcome.stoppers.map((entry) => entry.promise)]);
  await Promise.race([settled, sleep(SHUTDOWN_CAP_MS)]);
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => { httpServer.close(() => resolve()); });
}

async function waitForAgentsToExit(tempDirectory: string): Promise<void> {
  const deadline = Date.now() + AGENT_EXIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await listProcessesMentioning([tempDirectory])).length === 0) return;
    await sleep(200);
  }
  const leftovers = await listProcessesMentioning([tempDirectory]);
  if (leftovers.length > 0) throw new Error(`processes left behind:\n${leftovers.join('\n')}`);
}

async function currentCommit(): Promise<string> {
  const { stdout } = await runCommand('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']);
  return stdout.trim();
}

function newestSourceChange(sourcePath: string): { path: string; mtimeMs: number } {
  const stats = fs.statSync(sourcePath);
  if (!stats.isDirectory()) return { path: sourcePath, mtimeMs: stats.mtimeMs };
  let newest = { path: sourcePath, mtimeMs: 0 };
  for (const entry of fs.readdirSync(sourcePath)) {
    const candidate = newestSourceChange(path.join(sourcePath, entry));
    if (candidate.mtimeMs > newest.mtimeMs) newest = candidate;
  }
  return newest;
}

function findStaleBuildReason(): string | null {
  const builtAtMs = fs.statSync(path.join(CLIENT_DIR, 'index.html')).mtimeMs;
  const newest = CLIENT_SOURCES.map((source) => newestSourceChange(path.join(REPO_ROOT, source))).reduce((latest, candidate) => (candidate.mtimeMs > latest.mtimeMs ? candidate : latest));
  if (newest.mtimeMs <= builtAtMs) return null;
  return `dist/client is older than ${path.relative(REPO_ROOT, newest.path)}`;
}

async function withFleet<T>(options: HarnessOptions, work: (fleet: Fleet, browser: Browser, proxy: ShapingProxy) => Promise<T>): Promise<T> {
  const tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-load-cost-'));
  const restoreEnvironment = snapshotEnvironment();
  let browser: Browser | undefined;
  let proxy: ShapingProxy | undefined;
  let controlSocket: WebSocket | undefined;
  let backend: ReturnType<typeof createBackend> | undefined;
  const httpServer = http.createServer();
  try {
    isolateTranscriptHomes(tempDirectory);
    const projectPath = await createProject(tempDirectory, 'load-cost');
    const { port, reservedListener, configPath } = await prepareIsolatedEnvironment({ tempDirectory, repoRoots: [projectPath], recordSessions: false });
    await allowPhoneOrigin(configPath, port);
    await writeShim(tempDirectory);
    backend = createBackend(httpServer, { staticDir: 'auto' });
    httpServer.on('request', backend.app);
    await listen(httpServer, reservedListener);
    controlSocket = await connectControl(port);
    const fleet: Fleet = { port, projectPath, sessionIdByKey: new Map() };
    for (const fixture of FIXTURES) {
      const hasStarted = watchFirstOutput(controlSocket, fixture.name);
      const sessionId = await addSession(controlSocket, fixture.name, projectPath);
      await waitFor(hasStarted, SEED_TIMEOUT_MS, `${fixture.name} produced no output`);
      fleet.sessionIdByKey.set(fixture.key, sessionId);
      await seedScrollback(port, sessionId, fixture);
    }
    proxy = await createShapingProxy({ targetPort: port, profile: options.profileName === T3_PROFILE_NAME ? UNSHAPED_PROFILE : THREE_G_PROFILE });
    browser = await launchEngine(options.engine, proxy.port, options.executablePath);
    return await work(fleet, browser, proxy);
  } finally {
    await browser?.close().catch(() => {});
    await proxy?.close().catch(() => {});
    controlSocket?.terminate();
    if (backend) await stopBackend(backend, httpServer);
    try {
      await waitForAgentsToExit(tempDirectory);
    } finally {
      removeHarnessTempDirectory(tempDirectory);
      restoreEnvironment();
    }
  }
}

function measureAll(options: HarnessOptions): Promise<LoadCostResult> {
  return withFleet(options, async (fleet, browser, proxy) => {
    const scenarios: ScenarioResult[] = [];
    let shellCheck: ShellCheck | null = null;
    for (const scenario of SCENARIOS) {
      const measured = await runScenario(scenario, options.runs, fleet, browser, proxy);
      scenarios.push(measured.result);
      if (scenario.id === 'cold') shellCheck = measured.shellCheck;
    }
    return {
      schemaVersion: 1,
      commit: await currentCommit(),
      recordedAt: new Date().toISOString(),
      profile: THREE_G_PROFILE.name,
      viewport: PHONE_LABEL,
      runs: options.runs,
      scenarios,
      shellCheck,
    };
  });
}

async function writeArtifacts(result: LoadCostResult | T3ProfileResult, markdown: string, artifactsDir: string, nameSuffix: string): Promise<string> {
  await fs.promises.mkdir(artifactsDir, { recursive: true });
  const stamp = result.recordedAt.replace(/[:.]/g, '-');
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  const resultPath = path.join(artifactsDir, `${stamp}-${result.commit.slice(0, 8)}${nameSuffix}.json`);
  await fs.promises.writeFile(resultPath, serialized);
  await fs.promises.writeFile(path.join(artifactsDir, `latest${nameSuffix}.json`), serialized);
  await fs.promises.writeFile(path.join(artifactsDir, `latest${nameSuffix}.md`), markdown);
  return resultPath;
}

async function runT3Profile(options: HarnessOptions): Promise<number> {
  if (options.isWakeRun || options.comparePath || options.engine !== 'chromium') {
    console.error(`--profile ${T3_PROFILE_NAME} runs on chromium only, without --wake or --compare: its throttle is CDP network emulation`);
    return 2;
  }
  const result = await measureT3Profile(options);
  const resultPath = await writeArtifacts(result, renderT3Markdown(result), options.artifactsDir, `-${T3_PROFILE_NAME}`);
  console.log(`\n${renderT3Markdown(result)}`);
  console.log(`result: ${resultPath}`);
  return 0;
}

async function main(): Promise<number> {
  if (process.platform === 'win32') {
    console.error('the load-cost harness runs on Linux and macOS only: the agent shim it spawns is a POSIX sh script');
    return 2;
  }
  const argv = process.argv.slice(2);
  if (argv.includes('--whiteboard-reopen')) return runWhiteboardReopen(argv);
  if (argv.includes('--whiteboard-retained')) return runWhiteboardRetained(argv);
  if (argv.includes('--whiteboard-layout')) return runWhiteboardLayout(argv);
  if (argv.includes('--whiteboard')) return runWhiteboardBench(argv, { repoRoot: REPO_ROOT, clientIndexPath: path.join(CLIENT_DIR, 'index.html'), findStaleBuildReason });
  const options = parseOptions(argv);
  if (!fs.existsSync(path.join(CLIENT_DIR, 'index.html'))) {
    console.error('dist/client/index.html is missing: run npm run build first');
    return 1;
  }
  const staleBuildReason = findStaleBuildReason();
  if (staleBuildReason) {
    console.error(`${staleBuildReason}: run npm run build first`);
    return 1;
  }
  if (options.profileName === T3_PROFILE_NAME) return runT3Profile(options);
  if (options.isWakeRun) {
    const missedBounds = await withFleet(options, (fleet, browser, proxy) => runWakeCases(options, fleet, browser, proxy));
    for (const missedBound of missedBounds) console.error(`wake bound missed: ${missedBound}`);
    return missedBounds.length > 0 ? 1 : 0;
  }
  const baseline = options.comparePath ? LoadCostResultSchema.parse(JSON.parse(await fs.promises.readFile(options.comparePath, 'utf8'))) : null;
  const result = await measureAll(options);
  const resultPath = await writeArtifacts(result, renderMarkdown(result), options.artifactsDir, '');
  console.log(`\n${renderMarkdown(result)}`);
  if (baseline) console.log(renderComparison(baseline, result));
  console.log(`result: ${resultPath}`);
  if (result.shellCheck && !result.shellCheck.isConsistent) {
    console.error('shell check failed: proxy byte counts disagree with the browser or dist/client');
    return 1;
  }
  return 0;
}

main().then(
  (exitCode) => { process.exit(exitCode); },
  (error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  },
);
