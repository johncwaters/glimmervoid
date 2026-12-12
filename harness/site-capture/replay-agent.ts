import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { GROUPED_TOOLS, routeToolCall } from '../../mcp/core/tools.ts';
import { PREVIEW_PREFIX_HEADER } from '../../server/core/preview-proxy-core.ts';
import { writeJsonAtomic } from '../../server/json-file.ts';
import { resolveHookTarget } from '../../session/core/hook-relay-core.ts';
import { AGENT_URL_ENV } from '../../shared/contracts/session.ts';
import { AgentDisplayRequest } from '../../shared/contracts/session-displays.ts';
import { errorMessage } from '../../shared/text.ts';
import { ReplayEnvironment, compressTimeline, findEnterAnswerTimestamps, findHookEndpoint, parseCaptureRecording, redactRecording } from './manifest-core.ts';

const runCommand = promisify(execFile);
const cancellation = new AbortController();
process.once('SIGTERM', () => cancellation.abort());
process.once('SIGINT', () => cancellation.abort());
const keepAlive = setInterval(() => {}, 60_000);
let statusPath: string | undefined;
const CliCall = z.strictObject({ ts: z.number().finite(), args: z.array(z.string()).min(1), exitCode: z.number().int() });
const McpCall = z.strictObject({
  ts: z.number().finite(), tool: z.string().min(1), input: z.record(z.string(), z.unknown()), filesByRelativePath: z.record(z.string(), z.string()),
});
const GlimmervoidCall = z.union([CliCall, McpCall]);
type GlimmervoidCall = z.infer<typeof GlimmervoidCall>;
type McpCall = z.infer<typeof McpCall>;
const dashboardChangingVerbs = new Set(['spawn', 'whiteboard', 'display']);
const agentPathPrefix = '/agent/';
const servedPreviewPorts = new Set<number>();
const previewContentTypeByExtension: Record<string, string> = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};

function shownPortsOf(verb: string, payload: unknown): number[] {
  if (verb !== 'display') return [];
  const request = AgentDisplayRequest.parse(payload);
  if (request.command !== 'show') return [];
  return Object.values(request.elements).flatMap((element) => (element.type === 'page' && element.port !== undefined ? [element.port] : []));
}

function routeMcpCall(call: McpCall, worktreePath: string) {
  const tool = GROUPED_TOOLS.find((candidate) => candidate.name === call.tool);
  if (!tool) return null;
  const route = routeToolCall(tool, call.input, { resolveSessionPath: (requestedPath) => path.resolve(worktreePath, requestedPath), ownsSpawnedSessions: true });
  return route.ok ? route : null;
}

function changesDashboard(call: GlimmervoidCall): boolean {
  if ('args' in call) return call.exitCode === 0 && dashboardChangingVerbs.has(call.args[0] ?? '');
  const route = routeMcpCall(call, process.cwd());
  if (route === null) return false;
  return dashboardChangingVerbs.has(route.verb);
}

function servePreviewFiles(worktreePath: string, port: number): Promise<void> {
  const server = http.createServer((request, response) => {
    const requestPath = new URL(request.url ?? '/', 'http://localhost').pathname.slice(String(request.headers[PREVIEW_PREFIX_HEADER] ?? '').length);
    const relativePath = requestPath.endsWith('/') ? `${requestPath}index.html` : requestPath;
    const filePath = path.join(worktreePath, path.normalize(relativePath));
    const relativeToWorktree = path.relative(worktreePath, filePath);
    if (relativeToWorktree.startsWith('..') || path.isAbsolute(relativeToWorktree)) { response.writeHead(403).end(); return; }
    void fs.readFile(filePath).then((body) => {
      response.writeHead(200, { 'content-type': previewContentTypeByExtension[path.extname(filePath)] ?? 'application/octet-stream' }).end(body);
    }, () => { response.writeHead(404).end('not found'); });
  });
  cancellation.signal.addEventListener('abort', () => server.close(), { once: true });
  return new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new Error(`preview replay needs port ${port} free on 127.0.0.1: ${errorMessage(error)}`)));
    server.listen(port, '127.0.0.1', () => resolve());
  });
}

async function readGlimmervoidCalls(callLogPath: string | undefined): Promise<GlimmervoidCall[]> {
  if (!callLogPath) return [];
  const lines = (await fs.readFile(callLogPath, 'utf8')).split('\n').filter((line) => line.trim().length > 0);
  return lines.map((line) => GlimmervoidCall.parse(JSON.parse(line))).filter(changesDashboard);
}

async function writeSnapshotFiles(call: McpCall, worktreePath: string): Promise<void> {
  for (const [relativePath, contentsBase64] of Object.entries(call.filesByRelativePath)) {
    const targetPath = path.resolve(worktreePath, relativePath);
    const relativeToWorktree = path.relative(worktreePath, targetPath);
    if (relativeToWorktree.startsWith('..') || path.isAbsolute(relativeToWorktree)) throw new Error(`snapshot ${relativePath} escapes the worktree`);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, Buffer.from(contentsBase64, 'base64'));
  }
}

async function replayMcpCall(call: McpCall, worktreePath: string, previewRoot: string): Promise<void> {
  const route = routeMcpCall(call, worktreePath);
  if (!route) throw new Error(`glimmervoid MCP ${call.tool} no longer routes`);
  await writeSnapshotFiles(call, worktreePath);
  for (const port of shownPortsOf(route.verb, route.payload)) {
    if (servedPreviewPorts.has(port)) continue;
    servedPreviewPorts.add(port);
    await servePreviewFiles(path.resolve(worktreePath, previewRoot), port);
  }
  const target = resolveHookTarget(process.env[AGENT_URL_ENV] ?? '', route.verb, agentPathPrefix);
  if (!target.url) throw new Error(`replay needs ${AGENT_URL_ENV}: ${target.reason}`);
  const endpoint = new URL(target.url);
  const token = endpoint.searchParams.get('t') ?? '';
  endpoint.search = '';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(route.payload),
    signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw new Error(`glimmervoid MCP ${call.tool} failed: ${response.status} ${await response.text()}`);
  await response.arrayBuffer();
}

async function replayGlimmervoidCall(call: GlimmervoidCall, previewRoot: string): Promise<void> {
  const worktreePath = await fs.realpath(process.cwd());
  if (!('args' in call)) {
    await replayMcpCall(call, worktreePath, previewRoot);
    return;
  }
  await runCommand('glimmervoid', call.args, { cwd: worktreePath, signal: cancellation.signal, timeout: 30_000 }).catch((error: Error & { stderr?: string; stdout?: string }) => {
    throw new Error(`glimmervoid ${call.args[0]} failed: ${error.stderr?.trim() || error.stdout?.trim() || error.message}`);
  });
}

function createEnterGate(): () => Promise<void> {
  let unansweredEnterPresses = 0;
  let releaseWaitingAnswer: (() => void) | undefined;
  process.stdin.on('data', (chunk: Buffer) => {
    if (!chunk.includes(13)) return;
    unansweredEnterPresses += 1;
    releaseWaitingAnswer?.();
  });
  return async () => {
    while (unansweredEnterPresses === 0) {
      await new Promise<void>((resolve, reject) => {
        releaseWaitingAnswer = resolve;
        cancellation.signal.addEventListener('abort', () => reject(cancellation.signal.reason), { once: true });
      });
      releaseWaitingAnswer = undefined;
    }
    unansweredEnterPresses -= 1;
  };
}

async function runReplay(): Promise<void> {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const waitForEnterPress = createEnterGate();
  const argv = process.argv.slice(2);
  const settingsIndex = argv.indexOf('--settings');
  const settingsPath = argv.find((argument) => argument.startsWith('--settings='))?.slice('--settings='.length)
    ?? (settingsIndex >= 0 ? argv[settingsIndex + 1] : undefined);
  if (!settingsPath) throw new Error('replay agent needs injected --settings');
  const endpoint = findHookEndpoint(argv, JSON.parse(await fs.readFile(settingsPath, 'utf8')));
  const environmentPath = process.env.GLIMMERVOID_SITE_CAPTURE_MAP;
  if (!environmentPath) throw new Error('missing GLIMMERVOID_SITE_CAPTURE_MAP');
  let environment = ReplayEnvironment.parse(JSON.parse(await fs.readFile(environmentPath, 'utf8')));
  statusPath = path.join(environment.tempDirectory, `${endpoint.sessionId}.status.json`);
  const mappingDeadline = Date.now() + 10_000;
  while (!environment.sessionsById[endpoint.sessionId] && Date.now() < mappingDeadline) {
    await sleep(20, undefined, { signal: cancellation.signal });
    environment = ReplayEnvironment.parse(JSON.parse(await fs.readFile(environmentPath, 'utf8')));
  }
  const session = environment.sessionsById[endpoint.sessionId];
  if (!session) throw new Error('recording missing for injected session id');
  const recordingText = await fs.readFile(session.recording, 'utf8');
  const records = redactRecording(parseCaptureRecording(recordingText), environment.manifest.redactions);
  const firstResize = records.find((record) => record.type === 'resize');
  const calls = await readGlimmervoidCalls(session.glimmervoidCalls);
  const timedEvents = [
    ...records.map((record) => ({ ts: record.ts, record, call: undefined, isEnterAnswer: false })),
    ...calls.map((call) => ({ ts: call.ts, record: undefined, call, isEnterAnswer: false })),
    ...findEnterAnswerTimestamps(recordingText).map((ts) => ({ ts, record: undefined, call: undefined, isEnterAnswer: true })),
  ].sort((first, second) => (first.ts ?? 0) - (second.ts ?? 0));
  const timeline = compressTimeline(timedEvents, environment.manifest.speed, session.maxIdleGapMs ?? environment.manifest.maxIdleGapMs);
  await writeJsonAtomic(statusPath, { phase: 'ready' });
  const startPath = path.join(environment.tempDirectory, 'start.json');
  while (!(await fs.stat(startPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }))) await sleep(20, undefined, { signal: cancellation.signal });
  const { startAt } = z.strictObject({ startAt: z.number().finite() }).parse(JSON.parse(await fs.readFile(startPath, 'utf8')));
  let timelineStartAt = session.spawnedBy ? Date.now() : startAt + session.startAtMs;
  const warning = firstResize && (process.stdout.columns !== firstResize.cols || process.stdout.rows !== firstResize.rows)
    ? `PTY size ${process.stdout.columns}x${process.stdout.rows} differs from recording ${firstResize.cols}x${firstResize.rows}`
    : undefined;
  if (warning) process.stderr.write(`WARNING: ${warning}\n`);
  let hasAppliedPatch = false;
  const replaySessionId = crypto.randomUUID();
  for (const { record: { record, call, isEnterAnswer }, atMs } of timeline) {
    await sleep(Math.max(0, timelineStartAt + atMs - Date.now()), undefined, { signal: cancellation.signal });
    if (isEnterAnswer) {
      const pausedAt = Date.now();
      await waitForEnterPress();
      timelineStartAt += Date.now() - pausedAt;
      continue;
    }
    if (call) { await replayGlimmervoidCall(call, session.previewRoot); continue; }
    if (!record) continue;
    if (record.type === 'data' && typeof record.data === 'string') {
      const output = record.data;
      await new Promise<void>((resolve, reject) => process.stdout.write(output, (error) => {
        if (error) { reject(error); return; }
        resolve();
      }));
    }
    if (record.type !== 'hook' || typeof record.event !== 'string') continue;
    if (session.patch && !hasAppliedPatch && record.event === session.patchAtEvent) {
      const worktreePath = await fs.realpath(process.cwd());
      const tempDirectory = await fs.realpath(environment.tempDirectory);
      const relativePath = path.relative(tempDirectory, worktreePath);
      if (relativePath.startsWith('..') || path.isAbsolute(relativePath) || relativePath.length === 0) throw new Error('patch worktree must be inside capture temp directory');
      await runCommand('git', ['-C', worktreePath, '-c', 'core.hooksPath=/dev/null', 'am', session.patch], {
        signal: cancellation.signal, timeout: 30_000,
      });
      hasAppliedPatch = true;
    }
    const response = await fetch(`${endpoint.base}/${record.event}${endpoint.query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...record.payload, session_id: replaySessionId, cwd: process.cwd() }),
      signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) throw new Error(`hook ${record.event} failed: ${response.status}`);
    await response.arrayBuffer();
  }
  await writeJsonAtomic(statusPath, { phase: 'complete', warning, patchApplied: hasAppliedPatch });
  await new Promise<void>((resolve) => {
    if (cancellation.signal.aborted) { resolve(); return; }
    cancellation.signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

try {
  await runReplay();
} catch (error) {
  if (!cancellation.signal.aborted) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Replay failed: ${message}\n`);
    if (statusPath) await writeJsonAtomic(statusPath, { phase: 'failed', error: message });
    process.exitCode = 1;
  }
} finally {
  clearInterval(keepAlive);
}
