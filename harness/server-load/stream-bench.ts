import '../support/disable-telemetry.ts';
import '../support/git-local-env.ts';
import { fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { z } from 'zod';

import { PONG, STREAM_COMPLETE } from '../load-cost/scrollback-agent.ts';
import { addSession, createProject } from '../site-capture/isolated-glimmervoid.ts';
import { glimmervoidStatePath } from '../../server/glimmervoid-state.ts';
import { connectControl, listen, prepareIsolatedEnvironment } from '../support/backend-harness.ts';
import { preventTerminalKeeper, readTerminalKeeperCost } from '../support/terminal-keeper-cost.ts';
import { endTerminalKeeper } from '../../tests/helpers/machine-pair.ts';
import { dashboardClient } from '../../tests/helpers/dashboard-ws.ts';
import type { DashboardClient } from '../../tests/helpers/dashboard-ws.ts';
import { isolateTranscriptHomes } from '../../tests/helpers/transcript-homes.ts';

const AGENT_PATH = path.join(import.meta.dirname, '..', 'load-cost', 'scrollback-agent.ts');
const SERVER_ROLE_FLAG = '--role-server';
const STEP_LINE_PREFIX = '[server-load] ';
const LOOP_DELAY_RESOLUTION_MS = 1;
const CLOCK_TICK_MS = 10;
const SMALLEST_THREAD_SHARE_MS = 20;
const SESSION_START_TIMEOUT_MS = 60_000;
const AGENT_READY_TIMEOUT_MS = 30_000;
const STREAM_GRACE_MS = 60_000;
const LAUNCHER_READY_TIMEOUT_MS = 10_000;
const SHUTDOWN_CAP_MS = 5_000;
const ECHO_PAUSE_MS = 20;
const AGENT_ANSWER = 'agent-answer';

const { values: flags } = parseArgs({
  options: {
    sessions: { type: 'string', default: '8' },
    viewers: { type: 'string', default: '2' },
    'rate-kb': { type: 'string', default: '256' },
    seconds: { type: 'string', default: '10' },
    idle: { type: 'string', default: '5' },
    attaches: { type: 'string', default: '20' },
    'cpu-prof': { type: 'string' },
    out: { type: 'string' },
    'without-keeper': { type: 'boolean', default: false },
    'expect-uncompressed-local': { type: 'boolean', default: false },
    'role-server': { type: 'boolean', default: false },
    'temp-directory': { type: 'string' },
  },
});

const sessionCount = Number(flags.sessions);
const viewersPerSession = Number(flags.viewers);
const streamKilobytesPerSecond = Number(flags['rate-kb']);
const streamSeconds = Number(flags.seconds);
const idleSeconds = Number(flags.idle);
const attachCount = Number(flags.attaches);

const ReadyMessage = z.object({ type: z.literal('ready'), port: z.number(), projectPath: z.string(), stateFolder: z.string() });
const WindowStats = z.object({
  type: z.literal('stats'),
  wallMs: z.number(),
  cpuMs: z.number(),
  cpuMsByThread: z.record(z.string(), z.number()),
  loopUtilization: z.number(),
  loopDelayP50Ms: z.number(),
  loopDelayP99Ms: z.number(),
  loopDelayMaxMs: z.number(),
  heapMb: z.number(),
  rssMb: z.number(),
});
const DriverCommand = z.object({ type: z.enum(['start', 'stop', 'shutdown']), step: z.string().optional() });
const StatusFrame = z.object({ type: z.string(), session: z.string().optional(), transition: z.object({ from: z.string() }).optional() }).passthrough();

type WindowStats = z.infer<typeof WindowStats>;
type PhaseNumbers = Record<string, number | string | Record<string, number>>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function megabytes(byteCount: number): number {
  return byteCount / 1_000_000;
}

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

let previousStepAt = performance.now();

function logStep(step: string, detail = ''): void {
  const now = performance.now();
  const usage = process.memoryUsage();
  const role = flags['role-server'] ? 'server' : 'driver';
  console.error(`${STEP_LINE_PREFIX}${role} ${step}: +${Math.round(now - previousStepAt)} ms, heap ${Math.round(megabytes(usage.heapUsed))} MB, rss ${Math.round(megabytes(usage.rss))} MB${detail}`);
  previousStepAt = now;
}

function cpuMsByThreadName(): Record<string, number> {
  if (process.platform !== 'linux') return {};
  const cpuMsByName: Record<string, number> = {};
  for (const threadId of fs.readdirSync('/proc/self/task')) {
    const stat = fs.readFileSync(`/proc/self/task/${threadId}/stat`, 'utf8');
    const threadName = threadId === String(process.pid) ? 'main' : stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
    const fieldsAfterName = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const userAndSystemTicks = Number(fieldsAfterName[11]) + Number(fieldsAfterName[12]);
    cpuMsByName[threadName] = (cpuMsByName[threadName] ?? 0) + userAndSystemTicks * CLOCK_TICK_MS;
  }
  return cpuMsByName;
}

function cpuMsSpentSince(before: Record<string, number>): Record<string, number> {
  const spent: Record<string, number> = {};
  for (const [threadName, cpuMs] of Object.entries(cpuMsByThreadName())) {
    const sinceBefore = cpuMs - (before[threadName] ?? 0);
    if (sinceBefore >= SMALLEST_THREAD_SHARE_MS) spent[threadName] = sinceBefore;
  }
  return spent;
}

async function waitForProcessLauncher(isReady: () => boolean): Promise<void> {
  if (process.platform !== 'linux') return;
  const deadline = Date.now() + LAUNCHER_READY_TIMEOUT_MS;
  while (!isReady()) {
    if (Date.now() > deadline) throw new Error('the process launcher never became ready');
    await sleep(20);
  }
}

async function installBenchAgent(shimDirectory: string): Promise<void> {
  await fs.promises.mkdir(shimDirectory);
  await fs.promises.writeFile(path.join(shimDirectory, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${AGENT_PATH}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${shimDirectory}${path.delimiter}${process.env.PATH ?? ''}`;
}

async function runServerRole(): Promise<void> {
  const send = (message: unknown) => { process.send?.(message); };
  const tempDirectory = flags['temp-directory'];
  if (!tempDirectory) throw new Error('the server role needs --temp-directory from the driver');
  isolateTranscriptHomes(tempDirectory);
  const projectPath = await createProject(tempDirectory, 'bench');
  const { port, reservedListener } = await prepareIsolatedEnvironment({ tempDirectory, repoRoots: [projectPath], recordSessions: false });
  const stateFolder = path.dirname(glimmervoidStatePath('terminal-keeper'));
  if (flags['without-keeper']) preventTerminalKeeper(stateFolder);
  await installBenchAgent(path.join(tempDirectory, 'shim'));
  logStep('isolated home');

  const { startProcessLauncher } = await import('../../server/child-process-safe.ts');
  const { isProcessLauncherReady } = await import('../../server/process-launcher/launcher-client.ts');
  const { selfLaunch } = await import('../../server/runtime-paths.ts');
  const { createBackend } = await import('../../server/backend/backend.ts');
  startProcessLauncher(selfLaunch('process-launcher'));
  const httpServer = http.createServer();
  const backend = createBackend(httpServer, { staticDir: null });
  httpServer.on('request', backend.app);
  await listen(httpServer, reservedListener);
  logStep('boot');
  await waitForProcessLauncher(isProcessLauncherReady);
  logStep('process launcher ready');

  const loopDelay = monitorEventLoopDelay({ resolution: LOOP_DELAY_RESOLUTION_MS });
  const windowStart = { cpuMsByThread: cpuMsByThreadName(), loop: performance.eventLoopUtilization(), cpu: process.cpuUsage(), at: performance.now() };

  const openWindow = (): void => {
    windowStart.cpuMsByThread = cpuMsByThreadName();
    windowStart.loop = performance.eventLoopUtilization();
    windowStart.cpu = process.cpuUsage();
    windowStart.at = performance.now();
    loopDelay.reset();
    loopDelay.enable();
  };

  const closeWindow = (step: string): void => {
    loopDelay.disable();
    const cpu = process.cpuUsage(windowStart.cpu);
    const usage = process.memoryUsage();
    const stats: WindowStats = {
      type: 'stats',
      wallMs: performance.now() - windowStart.at,
      cpuMs: (cpu.user + cpu.system) / 1000,
      cpuMsByThread: cpuMsSpentSince(windowStart.cpuMsByThread),
      loopUtilization: performance.eventLoopUtilization(windowStart.loop).utilization,
      loopDelayP50Ms: loopDelay.percentile(50) / 1e6 - LOOP_DELAY_RESOLUTION_MS,
      loopDelayP99Ms: loopDelay.percentile(99) / 1e6 - LOOP_DELAY_RESOLUTION_MS,
      loopDelayMaxMs: loopDelay.max / 1e6 - LOOP_DELAY_RESOLUTION_MS,
      heapMb: megabytes(usage.heapUsed),
      rssMb: megabytes(usage.rss),
    };
    logStep(step, `, cpu ${Math.round(stats.cpuMs)} ms ${JSON.stringify(stats.cpuMsByThread)}, loop delay p99 ${rounded(stats.loopDelayP99Ms)} ms max ${rounded(stats.loopDelayMaxMs)} ms`);
    send(stats);
  };

  const shutDown = async (): Promise<void> => {
    const outcome = backend.shutdown();
    const settled = Promise.allSettled([...outcome.reaps, ...outcome.stoppers.map((stopper: { promise: Promise<unknown> }) => stopper.promise)]);
    await Promise.race([settled, sleep(SHUTDOWN_CAP_MS)]);
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => { httpServer.close(() => resolve()); });
    logStep('shutdown');
    process.exit(0);
  };

  process.on('message', (raw: unknown) => {
    const command = DriverCommand.parse(raw);
    if (command.type === 'start') {
      openWindow();
      return;
    }
    if (command.type === 'stop') {
      closeWindow(command.step ?? 'window');
      return;
    }
    void shutDown();
  });
  send({ type: 'ready', port, projectPath, stateFolder });
}

function nextMessage<Schema extends z.ZodType>(server: ChildProcess, schema: Schema): Promise<z.infer<Schema>> {
  return new Promise((resolve, reject) => {
    const onExit = (): void => { reject(new Error('the bench server exited before it answered')); };
    const onMessage = (raw: unknown): void => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return;
      server.off('message', onMessage);
      server.off('exit', onExit);
      resolve(parsed.data);
    };
    server.on('message', onMessage);
    server.once('exit', onExit);
  });
}

interface Viewer {
  socket: WebSocket;
  isFirstOfSession: boolean;
  receivedChars: number;
  receivedFrames: number;
  answers: EventEmitter;
  hasAgentAnswered: boolean;
  hasStreamCompleted: boolean;
}

function wireBytesRead(socket: WebSocket): number {
  const transport: unknown = Reflect.get(socket, '_socket');
  const bytesRead: unknown = Reflect.get(Object(transport), 'bytesRead');
  return typeof bytesRead === 'number' ? bytesRead : 0;
}

async function openViewer(client: DashboardClient, sessionId: string, isFirstOfSession: boolean): Promise<Viewer> {
  const socket = new WebSocket(client.url(`/terminals/${sessionId}?history=screen`), client.options);
  const viewer: Viewer = { socket, isFirstOfSession, receivedChars: 0, receivedFrames: 0, answers: new EventEmitter(), hasAgentAnswered: false, hasStreamCompleted: false };
  socket.on('message', (raw: Buffer, isBinary: boolean) => {
    if (isBinary) return;
    const text = raw.toString('utf8');
    viewer.receivedChars += text.length;
    viewer.receivedFrames += 1;
    if (text.includes(PONG)) {
      viewer.hasAgentAnswered = true;
      viewer.answers.emit(AGENT_ANSWER);
    }
    if (text.includes(STREAM_COMPLETE)) viewer.hasStreamCompleted = true;
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return viewer;
}

function sendInput(viewer: Viewer, text: string): void {
  viewer.socket.send(JSON.stringify({ type: 'input', data: `${text}\r` }));
}

async function waitForAgent(viewer: Viewer): Promise<void> {
  const deadline = Date.now() + AGENT_READY_TIMEOUT_MS;
  while (!viewer.hasAgentAnswered) {
    if (Date.now() > deadline) throw new Error('a bench agent never answered ping');
    sendInput(viewer, 'ping');
    await sleep(300);
  }
}

async function startSessions(control: WebSocket, projectPath: string): Promise<string[]> {
  const startedSessionNames = new Set<string>();
  control.on('message', (raw: Buffer) => {
    const frame = StatusFrame.safeParse(JSON.parse(raw.toString('utf8')));
    if (!frame.success || frame.data.type !== 'session-status' || frame.data.transition?.from !== 'STARTING') return;
    if (frame.data.session) startedSessionNames.add(frame.data.session);
  });
  const sessionIds: string[] = [];
  for (let index = 0; index < sessionCount; index += 1) sessionIds.push(await addSession(control, `bench-${index}`, projectPath));
  const deadline = Date.now() + SESSION_START_TIMEOUT_MS;
  while (startedSessionNames.size < sessionCount) {
    if (Date.now() > deadline) throw new Error(`only ${startedSessionNames.size} of ${sessionCount} sessions left STARTING`);
    await sleep(50);
  }
  return sessionIds;
}

async function measureEchoes(viewer: Viewer | undefined): Promise<number[]> {
  const echoMs: number[] = [];
  while (viewer !== undefined && !viewer.hasStreamCompleted) {
    const answered = once(viewer.answers, AGENT_ANSWER, { signal: AbortSignal.timeout(STREAM_GRACE_MS) });
    const typedAt = performance.now();
    sendInput(viewer, 'ping');
    await answered;
    echoMs.push(performance.now() - typedAt);
    await once(AbortSignal.timeout(ECHO_PAUSE_MS), 'abort');
  }
  return echoMs;
}

async function streamToViewers(viewers: Viewer[]): Promise<PhaseNumbers> {
  const streamers = viewers.filter((viewer) => viewer.isFirstOfSession);
  const wireBytesBefore = viewers.reduce((total, viewer) => total + wireBytesRead(viewer.socket), 0);
  for (const viewer of viewers) {
    viewer.receivedChars = 0;
    viewer.receivedFrames = 0;
  }
  for (const viewer of streamers) sendInput(viewer, `stream ${streamKilobytesPerSecond} ${streamSeconds}`);
  const deadline = Date.now() + streamSeconds * 1000 + STREAM_GRACE_MS;
  const echoMs = (await measureEchoes(streamers[0])).sort((left, right) => left - right);
  while (!streamers.every((viewer) => viewer.hasStreamCompleted)) {
    if (Date.now() > deadline) throw new Error('a stream never completed');
    await sleep(50);
  }
  return {
    echoes: echoMs.length,
    echoP50Ms: echoMs[Math.floor(echoMs.length / 2)] ?? 0,
    echoP99Ms: echoMs[Math.floor(echoMs.length * 0.99)] ?? 0,
    wireMb: megabytes(viewers.reduce((total, viewer) => total + wireBytesRead(viewer.socket), 0) - wireBytesBefore),
    deliveredMb: megabytes(viewers.reduce((total, viewer) => total + viewer.receivedChars, 0)),
    frames: viewers.reduce((total, viewer) => total + viewer.receivedFrames, 0),
  };
}

async function attachRepeatedly(client: DashboardClient, sessionIds: string[]): Promise<PhaseNumbers> {
  const attachMs: number[] = [];
  for (let index = 0; index < attachCount; index += 1) {
    const sessionId = sessionIds[index % sessionIds.length] ?? '';
    const startedAt = performance.now();
    const socket = new WebSocket(client.url(`/terminals/${sessionId}?history=screen`), client.options);
    await new Promise<void>((resolve, reject) => {
      socket.on('message', (_raw: Buffer, isBinary: boolean) => {
        if (!isBinary) resolve();
      });
      socket.once('error', reject);
    });
    attachMs.push(performance.now() - startedAt);
    socket.terminate();
  }
  attachMs.sort((left, right) => left - right);
  return { attachP50Ms: attachMs[Math.floor(attachMs.length / 2)] ?? 0, attachMaxMs: attachMs.at(-1) ?? 0 };
}

async function runDriver(): Promise<void> {
  const tempDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-server-load-'));
  const server = forkServer(tempDirectory);
  let stateFolder: string | null = null;
  try {
    const ready = await nextMessage(server, ReadyMessage);
    logStep('server ready');
    stateFolder = ready.stateFolder;
    await driveServer(server, ready);
  } finally {
    server.kill('SIGKILL');
    if (stateFolder !== null) await endTerminalKeeper({ folder: stateFolder });
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

function forkServer(tempDirectory: string): ChildProcess {
  const profilerArguments = flags['cpu-prof'] ? ['--cpu-prof', '--cpu-prof-dir', path.resolve(flags['cpu-prof'])] : [];
  const server = fork(import.meta.filename, [SERVER_ROLE_FLAG, '--temp-directory', tempDirectory, ...process.argv.slice(2)], { execArgv: [...process.execArgv, ...profilerArguments] });
  process.on('exit', () => { server.kill('SIGKILL'); });
  return server;
}

async function driveServer(server: ChildProcess, { port, projectPath, stateFolder }: z.infer<typeof ReadyMessage>): Promise<void> {
  const phases: PhaseNumbers[] = [];
  const measure = async (step: string, work: () => Promise<PhaseNumbers>): Promise<void> => {
    server.send({ type: 'start' });
    const keeperBefore = readTerminalKeeperCost(stateFolder);
    const driverSide = await work();
    server.send({ type: 'stop', step });
    const { type: _type, ...serverSide } = await nextMessage(server, WindowStats);
    const keeperAfter = readTerminalKeeperCost(stateFolder);
    const keeperSide: PhaseNumbers = keeperAfter === null ? {} : { keeperCpuMs: keeperAfter.cpuMs - (keeperBefore?.cpuMs ?? 0), keeperRssMb: keeperAfter.rssMb };
    const phaseNumbers: PhaseNumbers = { step, ...serverSide, ...keeperSide, ...driverSide };
    phases.push(phaseNumbers);
    const shown = Object.entries(phaseNumbers).map(([key, value]) => [key, typeof value === 'number' ? rounded(value) : value]);
    console.log(JSON.stringify(Object.fromEntries(shown)));
    logStep(step);
  };

  const control = await connectControl(port);
  const client = await dashboardClient(port);
  const sessionIds: string[] = [];
  await measure('spawn', async () => {
    sessionIds.push(...await startSessions(control, projectPath));
    return {};
  });

  const viewers: Viewer[] = [];
  for (const sessionId of sessionIds) {
    for (let index = 0; index < viewersPerSession; index += 1) viewers.push(await openViewer(client, sessionId, index === 0));
  }
  for (const viewer of viewers.filter((candidate) => candidate.isFirstOfSession)) await waitForAgent(viewer);
  const compressedViewerCount = viewers.filter((viewer) => viewer.socket.extensions !== '').length;
  logStep('viewers attached', `, ${compressedViewerCount} of ${viewers.length} compressed`);

  await measure('idle', async () => {
    await sleep(idleSeconds * 1000);
    return {};
  });
  await measure('stream', async () => ({ ...await streamToViewers(viewers), compressedViewers: compressedViewerCount }));
  await measure('attach-storm', () => attachRepeatedly(client, sessionIds));

  for (const viewer of viewers) viewer.socket.terminate();
  control.terminate();
  server.send({ type: 'shutdown' });
  await new Promise<void>((resolve) => { server.once('exit', () => resolve()); });
  logStep('teardown');
  if (flags.out) fs.writeFileSync(flags.out, JSON.stringify(phases, null, 2));
  if (flags['expect-uncompressed-local'] && compressedViewerCount > 0) {
    console.error(`${STEP_LINE_PREFIX}${compressedViewerCount} same-machine viewers negotiated compression`);
    process.exitCode = 1;
  }
}

const role = flags['role-server'] ? runServerRole : runDriver;
role().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
