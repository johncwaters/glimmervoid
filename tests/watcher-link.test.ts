import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { credentialStoreKey, directionKey, signedHeaders } from '../cloud/link/core/link-signing-core.ts';
import WebSocket, { WebSocketServer } from 'ws';
import { createDoorman } from '../cloud/doorman/doorman.ts';
import { createAuthkitVerifier } from '../cloud/doorman/edge-session.ts';
import { createGcpHostAdapter } from '../cloud/doorman/gcp-host.ts';
import { createGithubUserLink } from '../cloud/doorman/github-user.ts';
import { createFileTenantRecordStore } from '../cloud/doorman/tenant-record-store.ts';
import { ensureDoorman, localDoormanUrl, whenLocalDoormanStops } from '../cloud/doorman/ensure-doorman.ts';
import { loadOrCreateLinkSecret } from '../cloud/link/link-secret.ts';
import { createRemoteWatcherStarter } from '../cloud/link/remote-watcher-starter.ts';
import { createWatcherLink } from '../cloud/link/watcher-link.ts';
import { createNudgeSender, createProbeRunner } from '../cloud/watcher/probe-runner.ts';
import { createWatcherHome, watcherFilesInFolder } from '../cloud/watcher/watcher-home.ts';
import { createWatcherListener } from '../cloud/watcher/watcher-listener.ts';
import { createGithubStorePoller } from '../server/github/github-store-poller.ts';
import { githubStoreProbes, watchProbeId } from '../server/github/github-store-probes.ts';
import { createGithubStoreWiring } from '../server/github/github-store-wiring.ts';
import { createPrGh } from '../server/github/pr-gh.ts';
import { startIdleStop } from '../server/idle-stop-wiring.ts';
import { laneAccessConfigFor, laneAccessConfigOf } from '../server/lanes/core/lane-permissions-core.ts';
import { startGithubConnectionAlerts } from '../server/github-connection-alerts.ts';
import { STATES } from '../shared/states.ts';
import type { SessionState } from '../shared/states.ts';
import { DoormanFailureKind, DoormanWakeStatus } from '../shared/contracts/doorman.ts';
import { DEVICE_PAIRING_PATH, OWNER_LINK_PATH, GITHUB_CONNECT_PATH, GITHUB_CONNECTION_PATH, GITHUB_TOKEN_PATH, GithubConnectionAnswer, GithubTokenAnswer, githubApiOrigin, HEALTH_PATH, HOST_STOP_PATH, NUDGES_PATH, Probe as ProbeSchema, STATUS_PATH } from '../shared/contracts/watcher-link.ts';
import type { GithubConnection, Nudge, Probe } from '../shared/contracts/watcher-link.ts';

const QUIET_LOG = { log: () => {}, warn: () => {} };
const LIGHT_PROBE: Probe = { id: 'github:light:0', laneId: 'test-lane', everyMs: 60_000, method: 'POST', url: 'https://api.github.com/graphql', body: '{"query":"query { viewer { login } }"}', credential: 'github' };

async function eventually<Value>(read: () => Value | undefined | Promise<Value | undefined>, timeoutMs = 10_000): Promise<Value> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('condition never held');
}

async function startLinkedWatcher(t: test.TestContext, probe: Probe = LIGHT_PROBE, { githubToken = 'read-token' as string | null, log = QUIET_LOG }: { githubToken?: string | null; log?: Pick<Console, 'log' | 'warn'> } = {}) {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-watcher-link-'));
  const linkSecret = crypto.randomBytes(32);
  const clock = { nowMs: Date.now() };
  const now = () => clock.nowMs;
  const github = { body: '{"data":{"viewer":{"login":"first"}}}', status: 200, requests: [] as string[] };
  const githubFetch: typeof fetch = async (_input, init) => {
    github.requests.push(new Headers(init?.headers).get('authorization') ?? '');
    return new Response(github.body, { status: github.status, headers: { 'content-type': 'application/json' } });
  };
  const nudges: Nudge[] = [];
  const capturedEvents: { event: string; properties: unknown }[] = [];
  const coveredProbeCounts: number[] = [];
  const watcherProblems: (string | null)[] = [];
  const linkCredentials: { github: string | null } = { github: githubToken };
  const watcher: { runner: ReturnType<typeof createProbeRunner> | null; url: string | null; nudgeUrl: string | null } = { runner: null, url: null, nudgeUrl: null };
  let answerNudge: http.RequestListener = (_request, response) => response.writeHead(503).end();
  const nudgeListener = http.createServer((request, response) => answerNudge(request, response));
  await new Promise<void>((resolve) => nudgeListener.listen(0, '127.0.0.1', resolve));
  const nudgeAddress = nudgeListener.address();
  assert.ok(nudgeAddress !== null && typeof nudgeAddress === 'object');
  const serverUrl = `http://127.0.0.1:${nudgeAddress.port}`;
  const link = createWatcherLink({
    linkSecret,
    now,
    log,
    telemetry: { capture: (event, properties) => capturedEvents.push({ event, properties }) },
    credentials: () => ({ github: linkCredentials.github, posthog: { host: 'https://us.posthog.com', apiKey: 'posthog-read-key' } }),
    startWatcher: ({ onListening }) => {
      const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
      const sender = createNudgeSender({ serverUrl, signingKey: directionKey(linkSecret, 'watcher-to-server'), now, log: QUIET_LOG });
      const runner = createProbeRunner({ home, nudges: sender, fetchFn: githubFetch, now, log: QUIET_LOG });
      const listener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), now, log: QUIET_LOG });
      watcher.runner = runner;
      watcher.nudgeUrl = serverUrl;
      t.after(async () => {
        runner.stop();
        sender.stop();
        await listener.close();
      });
      return {
        start: () => {
          void runner.start().then(() => listener.listen(0)).then((port) => {
            watcher.url = `http://127.0.0.1:${port}`;
            onListening(watcher.url);
          });
        },
        stop: () => {},
        checkNow: () => {},
      };
    },
  });
  const refusedNudges = { remaining: 0 };
  answerNudge = (request, response) => {
    if (refusedNudges.remaining === 0) return link.answerNudgeRequest(request, response);
    refusedNudges.remaining -= 1;
    response.writeHead(503).end();
  };
  link.registerProbeSource({ laneId: 'test-lane', credential: 'github', probes: () => [probe], onNudge: (nudge) => nudges.push(nudge), onCoverageChange: (coveredProbes) => coveredProbeCounts.push(coveredProbes.length), onWatcherProblem: (problem) => watcherProblems.push(problem) });
  t.after(async () => {
    link.stop();
    await new Promise((resolve) => nudgeListener.close(resolve));
    await fsp.rm(watcherHome, { recursive: true, force: true });
  });
  await link.start();
  return { linkSecret, clock, github, nudges, coveredProbeCounts, watcherProblems, linkCredentials, link, watcher, capturedEvents, refusedNudges };
}

test('a probe whose GitHub answer changes nudges its lane, and the lane hears the watcher covers that probe', async (t) => {
  const { clock, github, nudges, coveredProbeCounts, watcher } = await startLinkedWatcher(t);
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);
  await eventually(() => github.requests.length >= 1 ? true : undefined);
  assert.deepEqual(github.requests, ['Bearer read-token']);
  assert.equal(nudges.length, 0);

  github.body = '{"data":{"viewer":{"login":"second"}}}';
  clock.nowMs += 61_000;
  await watcher.runner?.applyCredentials({ github: 'read-token', posthog: null });
  const nudge = await eventually(() => nudges[0]);
  assert.equal(nudge.probeId, LIGHT_PROBE.id);
  assert.equal(nudge.kind, 'changed');
});

test('alarms from every source reach the watcher soonest first within the alarm cap and come back once each, two minutes before they are due, as an alarm nudge that rechecks every source, sent again while the server refuses it', async (t) => {
  const { clock, link, watcher, refusedNudges } = await startLinkedWatcher(t);
  const rechecks: string[] = [];
  const wakeAlarm = { id: 'wake:w1', at: new Date(clock.nowMs + 10 * 60_000).toISOString() };
  const packAlarm = { id: 'pack:p1', at: new Date(clock.nowMs + 5 * 60_000).toISOString() };
  const distantAlarms = Array.from({ length: 250 }, (_unused, index) => ({ id: `pack:far${index}`, at: new Date(clock.nowMs + 24 * 60 * 60_000 + index).toISOString() }));
  link.registerAlarmSource({ alarms: () => [wakeAlarm], onAlarm: () => rechecks.push('wakes') });
  link.registerAlarmSource({ alarms: () => [...distantAlarms, packAlarm], onAlarm: () => rechecks.push('packs') });
  assert.equal(link.nextAlarmDueAt(), Date.parse(packAlarm.at));
  const runAlarmsAt = async (minutesFromStart: number) => {
    clock.nowMs = Date.parse(packAlarm.at) - 5 * 60_000 + minutesFromStart * 60_000;
    await watcher.runner?.applyCredentials({ github: 'read-token', posthog: null });
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  await eventually(() => watcher.runner?.status().probeSetRevision?.length ? true : undefined);
  await runAlarmsAt(2);
  assert.deepEqual(rechecks, []);

  refusedNudges.remaining = 1;
  await runAlarmsAt(3);
  await eventually(() => rechecks.length > 0 ? true : undefined);
  await runAlarmsAt(3);
  assert.equal(refusedNudges.remaining, 0);
  assert.deepEqual(rechecks, ['wakes', 'packs']);

  await runAlarmsAt(8);
  await eventually(() => rechecks.length > 2 ? true : undefined);
  await runAlarmsAt(9);
  assert.deepEqual(rechecks, ['wakes', 'packs', 'wakes', 'packs']);
});

test('a probe GitHub refuses by status or by a GraphQL error shows on its lane as a watcher problem, leaves watcher coverage until it recovers, and runs again at once on a new token', async (t) => {
  const { clock, github, nudges, coveredProbeCounts, watcherProblems, linkCredentials, link, watcher, capturedEvents } = await startLinkedWatcher(t);
  const runProbeAgain = async () => {
    const requestCount = github.requests.length;
    clock.nowMs += 61_000;
    await watcher.runner?.applyCredentials({ github: 'read-token', posthog: null });
    await eventually(() => github.requests.length > requestCount ? true : undefined);
  };
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);
  await eventually(() => github.requests.length >= 1 ? true : undefined);

  github.status = 401;
  await runProbeAgain();
  await eventually(() => watcherProblems.at(-1) === 'Watcher cannot read GitHub: 401' ? true : undefined);
  assert.equal(coveredProbeCounts.at(-1), 0);
  assert.equal(nudges.length, 0);

  github.status = 200;
  github.body = '{"data":{"viewer":{"login":"back"}}}';
  await runProbeAgain();
  await eventually(() => watcherProblems.at(-1) === null && watcherProblems.length > 1 ? true : undefined);
  assert.equal(coveredProbeCounts.at(-1), 1);
  assert.equal((await eventually(() => nudges[0])).kind, 'recovered');
  assert.deepEqual(capturedEvents.map(({ event, properties }) => [event, properties]), [
    ['watcher_probe_failing', { lane: 'other', credential: 'github', failure_kind: 'unauthorized' }],
    ['watcher_probe_recovered', { lane: 'other', credential: 'github', failing_seconds: 61 }],
    ['watcher_nudge_received', { lane: 'other', kind: 'recovered' }],
  ]);

  github.body = '{"data":null,"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a Repository"}]}';
  await runProbeAgain();
  await eventually(() => watcherProblems.at(-1) === 'Watcher cannot read GitHub: GraphQL error NOT_FOUND' ? true : undefined);
  assert.equal(coveredProbeCounts.at(-1), 0);

  github.body = '{"data":{"viewer":{"login":"granted"}}}';
  const requestCountBeforeNewToken = github.requests.length;
  await watcher.runner?.applyCredentials({ github: 'new-read-token', posthog: null });
  await eventually(() => github.requests.length > requestCountBeforeNewToken ? true : undefined);
  assert.equal(github.requests.at(-1), 'Bearer new-read-token');
  await eventually(() => watcherProblems.at(-1) === null ? true : undefined);
  assert.equal(coveredProbeCounts.at(-1), 1);

  github.status = 401;
  await runProbeAgain();
  await eventually(() => watcherProblems.at(-1) === 'Watcher cannot read GitHub: 401' ? true : undefined);
  linkCredentials.github = null;
  link.credentialsMayHaveChanged();
  await eventually(() => watcherProblems.at(-1) === null ? true : undefined);
});

test('with no GitHub read token the watcher runs no GitHub probe, the log says once why, and a token set later starts it at once, the last of two quick changes winning', async (t) => {
  const logLines: string[] = [];
  const log = { log: (line: string) => logLines.push(line), warn: (line: string) => logLines.push(line) };
  const { github, linkCredentials, link, watcher, coveredProbeCounts } = await startLinkedWatcher(t, LIGHT_PROBE, { githubToken: null, log });
  await eventually(() => watcher.url ?? undefined);
  link.probesMayHaveChanged();
  await eventually(() => logLines.some((line) => line.includes('delivered probe set')) ? true : undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(github.requests, []);
  assert.deepEqual(logLines.filter((line) => line.includes('no GitHub read token')), ['[watcher] no GitHub read token: test-lane polls on its own timer until one is set in Settings']);

  const runner = watcher.runner;
  assert.ok(runner !== null);
  const appliedTokens: (string | null)[] = [];
  const applyCredentials = runner.applyCredentials;
  runner.applyCredentials = (credentials) => {
    appliedTokens.push(credentials.github);
    return applyCredentials(credentials);
  };
  linkCredentials.github = 'first-token';
  link.credentialsMayHaveChanged();
  linkCredentials.github = 'read-token';
  link.credentialsMayHaveChanged();
  await eventually(() => appliedTokens.at(-1) === 'read-token' ? true : undefined);
  assert.deepEqual(appliedTokens, ['first-token', 'read-token'], 'a credential change is delivered at once, never merged by a debounce, and a change made while a delivery is in flight is delivered right after it');
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);
  await eventually(() => github.requests.length >= 1 ? true : undefined);
});

test('a GraphQL rate limit answered with 200 waits for its reset even when the same token is delivered again or the probe request changes', async (t) => {
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-watcher-runner-'));
  t.after(() => fsp.rm(homeDir, { recursive: true, force: true }));
  const clock = { nowMs: Date.now() };
  const sentTokens: string[] = [];
  const resetEpochSeconds = Math.ceil(clock.nowMs / 1000) + 3600;
  const fetchFn: typeof fetch = async (_input, init) => {
    sentTokens.push(new Headers(init?.headers).get('authorization') ?? '');
    return new Response('{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', { status: 200, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetEpochSeconds) } });
  };
  const runner = createProbeRunner({
    home: createWatcherHome({ files: watcherFilesInFolder(homeDir), credentialKey: crypto.randomBytes(32), log: QUIET_LOG }),
    nudges: { send: () => {}, failingForMs: () => null },
    fetchFn,
    now: () => clock.nowMs,
    log: QUIET_LOG,
  });
  t.after(() => runner.stop());
  await runner.start();
  await runner.applyCredentials({ github: 'read-token', posthog: null });
  await runner.applyProbeSet({ revision: 'one-probe', probes: [LIGHT_PROBE] });
  await eventually(() => runner.status().probes[0]?.status === 'failing' ? true : undefined);

  await runner.applyProbeSet({ revision: 'changed-request', probes: [{ ...LIGHT_PROBE, body: '{"query":"query { viewer { id } }"}' }] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(sentTokens.length, 1);

  clock.nowMs += 61_000;
  await runner.applyCredentials({ github: 'read-token', posthog: null });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(sentTokens.length, 1);
});

test('an answer to a request sent with the old token is dropped once a new token arrives', async (t) => {
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-watcher-runner-'));
  t.after(() => fsp.rm(homeDir, { recursive: true, force: true }));
  const clock = { nowMs: Date.now() };
  const sentTokens: string[] = [];
  const heldAnswer: { release: (response: Response) => void } = { release: () => {} };
  const fetchFn: typeof fetch = async (_input, init) => {
    sentTokens.push(new Headers(init?.headers).get('authorization') ?? '');
    if (sentTokens.length !== 2) return new Response('{"data":{"viewer":{"login":"first"}}}', { status: 200 });
    return new Promise<Response>((resolve) => { heldAnswer.release = resolve; });
  };
  const nudgeKinds: string[] = [];
  const runner = createProbeRunner({
    home: createWatcherHome({ files: watcherFilesInFolder(homeDir), credentialKey: crypto.randomBytes(32), log: QUIET_LOG }),
    nudges: { send: (kind) => { nudgeKinds.push(kind); }, failingForMs: () => null },
    fetchFn,
    now: () => clock.nowMs,
    log: QUIET_LOG,
  });
  t.after(() => runner.stop());
  await runner.start();
  await runner.applyCredentials({ github: 'old-read-token', posthog: null });
  await runner.applyProbeSet({ revision: 'one-probe', probes: [LIGHT_PROBE] });
  await eventually(() => runner.status().probes[0]?.status === 'ok' ? true : undefined);

  clock.nowMs += 61_000;
  await runner.applyCredentials({ github: 'old-read-token', posthog: null });
  await eventually(() => sentTokens.length === 2 ? true : undefined);
  await runner.applyCredentials({ github: 'new-read-token', posthog: null });
  heldAnswer.release(new Response('{"message":"Bad credentials"}', { status: 401 }));
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(runner.status().probes[0]?.status, 'ok');
  assert.deepEqual(nudgeKinds, []);
});

test('a probe naming an answer field nudges only when that field changes, never on per-run fields beside it', async (t) => {
  const posthogProbe: Probe = { id: 'radar:1', laneId: 'test-lane', everyMs: 60_000, method: 'POST', url: 'https://us.posthog.com/api/projects/1/query/', body: '{"query":{"kind":"HogQLQuery","query":"SELECT 1"}}', credential: 'posthog', answerField: 'results' };
  const { clock, github, nudges, coveredProbeCounts, watcher } = await startLinkedWatcher(t, posthogProbe);
  const runProbeAgain = async (body: string) => {
    const requestCount = github.requests.length;
    github.body = body;
    clock.nowMs += 61_000;
    await watcher.runner?.applyCredentials({ github: 'read-token', posthog: { host: 'https://us.posthog.com', apiKey: 'posthog-read-key' } });
    await eventually(() => github.requests.length > requestCount ? true : undefined);
  };
  await eventually(() => coveredProbeCounts.at(-1) === 1 && watcher.runner?.status().probes[0]?.lastRunAt ? true : undefined);
  await runProbeAgain('{"results":[["2026-11-07"]],"timings":[{"t":0.1}]}');
  await eventually(() => nudges.length === 1 ? true : undefined);
  nudges.length = 0;
  await runProbeAgain('{"results":[["2026-11-07"]],"timings":[{"t":0.2}]}');
  assert.equal(github.requests.at(-1), 'Bearer posthog-read-key');
  assert.equal(nudges.length, 0);

  await runProbeAgain('{"results":[["2026-11-08"]],"timings":[{"t":0.3}]}');
  const nudge = await eventually(() => nudges[0]);
  assert.equal(nudge.probeId, 'radar:1');
  assert.equal(nudge.kind, 'changed');
});

test('the server refuses a nudge that is forged, stale, replayed or signed with the other direction key, and the watcher health check needs no signature', async (t) => {
  const { linkSecret, clock, nudges, coveredProbeCounts, watcher } = await startLinkedWatcher(t);
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);
  const nudgeUrl = new URL(NUDGES_PATH, watcher.nudgeUrl ?? '');
  const body = JSON.stringify({ nudgeId: crypto.randomUUID(), probeId: LIGHT_PROBE.id, kind: 'changed', failure: null, at: new Date(clock.nowMs).toISOString() });
  const post = (headers: Record<string, string>) => fetch(nudgeUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }).then((response) => response.status);
  const nudgeKey = directionKey(linkSecret, 'watcher-to-server');
  const validHeaders = signedHeaders(nudgeKey, { method: 'POST', path: NUDGES_PATH, body }, clock.nowMs);

  assert.equal(await post({ ...validHeaders, 'x-glimmervoid-signature': 'ab'.repeat(32) }), 401);
  assert.equal(await post(signedHeaders(nudgeKey, { method: 'POST', path: NUDGES_PATH, body }, clock.nowMs - 10 * 60_000)), 401);
  assert.equal(await post(signedHeaders(directionKey(linkSecret, 'server-to-watcher'), { method: 'POST', path: NUDGES_PATH, body }, clock.nowMs)), 401);
  assert.equal(await post(validHeaders), 200);
  assert.equal(await post(validHeaders), 401);
  assert.equal(nudges.length, 1);

  const health = await fetch(new URL(HEALTH_PATH, watcher.url ?? ''));
  assert.equal(health.status, 200);
});

test('a server asks its doorman to stop its host once, after 20 awake minutes with no agent working, running background work, waiting on a wakeup or a wake due inside those minutes, never counts suspended time, and reports the request with the background work left unfinished past its limit', async (t) => {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-idle-stop-'));
  const linkSecret = crypto.randomBytes(32);
  const stopRequests: string[] = [];
  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: 'http://127.0.0.1:9', signingKey: directionKey(linkSecret, 'watcher-to-server'), log: QUIET_LOG });
  const runner = createProbeRunner({ home, nudges: sender, log: QUIET_LOG });
  const watcherListener = createWatcherListener({
    runner,
    signingKey: directionKey(linkSecret, 'server-to-watcher'),
    stopHost: async () => {
      stopRequests.push('stop');
      return 'stopping';
    },
    log: QUIET_LOG,
  });
  await runner.start();
  const watcherPort = await watcherListener.listen(0);
  const link = createWatcherLink({
    linkSecret,
    log: QUIET_LOG,
    credentials: () => ({ github: null, posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${watcherPort}`, statusCheckMs: 50 }),
  });
  t.after(async () => {
    link.stop();
    runner.stop();
    sender.stop();
    await watcherListener.close();
    await fsp.rm(watcherHome, { recursive: true, force: true });
  });
  await link.start();
  await eventually(async () => (await link.requestHostStop()) === 'stopping' ? true : undefined);
  stopRequests.length = 0;

  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { nowMs: 0 };
  const noExpiredWork = { subagent: 0, shell: 0 };
  let liveSessions: { state: SessionState; hasBackgroundWork: boolean; expiredOpenWork: typeof noExpiredWork }[] = [];
  const stopReports: unknown[] = [];
  let nextWakeAt: number | null = null;
  const idleStop = startIdleStop({
    liveSessions: () => liveSessions,
    requestHostStop: link.requestHostStop,
    reportStopRequested: (report) => stopReports.push(report),
    nextWakeAt: () => nextWakeAt,
    now: () => clock.nowMs,
    log: QUIET_LOG,
  });
  try {
    const passAwakeMinutes = (minutes: number) => {
      for (let quarter = 0; quarter < minutes * 4; quarter += 1) {
        clock.nowMs += 15_000;
        t.mock.timers.tick(15_000);
      }
    };

    liveSessions = [{ state: STATES.RUNNING, hasBackgroundWork: false, expiredOpenWork: noExpiredWork }, { state: STATES.IDLE, hasBackgroundWork: false, expiredOpenWork: noExpiredWork }];
    passAwakeMinutes(30);
    liveSessions = [{ state: STATES.IDLE, hasBackgroundWork: true, expiredOpenWork: noExpiredWork }];
    passAwakeMinutes(30);
    liveSessions = [{ state: STATES.IDLE, hasBackgroundWork: false, expiredOpenWork: noExpiredWork }];
    nextWakeAt = clock.nowMs + 25 * 60_000;
    passAwakeMinutes(24);
    nextWakeAt = null;
    liveSessions = [{ state: STATES.STARTING, hasBackgroundWork: false, expiredOpenWork: noExpiredWork }];
    passAwakeMinutes(1);
    liveSessions = [
      { state: STATES.IDLE, hasBackgroundWork: false, expiredOpenWork: { subagent: 1, shell: 2 } },
      { state: STATES.IDLE, hasBackgroundWork: false, expiredOpenWork: noExpiredWork },
    ];
    nextWakeAt = clock.nowMs + 3 * 60 * 60_000;
    passAwakeMinutes(19.75);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(stopRequests, []);

    passAwakeMinutes(0.25);
    await eventually(() => stopRequests.length === 1 ? true : undefined);
    clock.nowMs += 3 * 60 * 60_000;
    passAwakeMinutes(19.5);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    idleStop.stop();
    t.mock.timers.reset();
  }
  assert.deepEqual(stopRequests, ['stop']);
  assert.deepEqual(stopReports, [{ outcome: 'stopping', sessions_with_expired_work: 1, expired_subagent_count: 1, expired_shell_count: 2 }]);
});

test('a server rechecks its watcher at once when its local doorman stops or when it wakes from a sleep longer than 30 s, instead of waiting out the status timer, and a steady tick never does', async (t) => {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-host-wake-'));
  const linkSecret = crypto.randomBytes(32);
  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: 'http://127.0.0.1:9', signingKey: directionKey(linkSecret, 'watcher-to-server'), log: QUIET_LOG });
  const runner = createProbeRunner({ home, nudges: sender, log: QUIET_LOG });
  const watcherListener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), log: QUIET_LOG });
  await runner.start();
  const watcherPort = await watcherListener.listen(0);
  let statusCheckCount = 0;
  let stopFirstDoorman: () => void = () => {};
  const doormanStops = [new Promise<void>((resolve) => { stopFirstDoorman = resolve; })];
  const countingFetch: typeof fetch = (input, init) => {
    if (String(input).endsWith(STATUS_PATH)) statusCheckCount += 1;
    return fetch(input, init);
  };
  const link = createWatcherLink({
    linkSecret,
    log: QUIET_LOG,
    credentials: () => ({ github: null, posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${watcherPort}`, fetchFn: countingFetch, whenDoormanStops: () => doormanStops.shift() ?? null }),
  });
  t.after(async () => {
    link.stop();
    runner.stop();
    sender.stop();
    await watcherListener.close();
    await fsp.rm(watcherHome, { recursive: true, force: true });
  });
  await link.start();
  await eventually(() => statusCheckCount === 1 ? true : undefined);
  stopFirstDoorman();
  await eventually(() => statusCheckCount === 2 ? true : undefined);

  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { nowMs: 0 };
  const sleptReports: number[] = [];
  const idleStop = startIdleStop({
    liveSessions: () => [],
    requestHostStop: link.requestHostStop,
    reportStopRequested: () => {},
    onHostWoke: (sleptMs) => {
      sleptReports.push(sleptMs);
      link.hostWoke();
    },
    now: () => clock.nowMs,
    log: QUIET_LOG,
  });
  try {
    for (let tick = 0; tick < 8; tick += 1) {
      clock.nowMs += 15_000;
      t.mock.timers.tick(15_000);
    }
    clock.nowMs += 15_000 + 29_000;
    t.mock.timers.tick(15_000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(sleptReports, []);
    assert.equal(statusCheckCount, 2);

    clock.nowMs += 15_000 + 3 * 60 * 60_000;
    t.mock.timers.tick(15_000);
    await eventually(() => statusCheckCount === 3 ? true : undefined);
  } finally {
    idleStop.stop();
    t.mock.timers.reset();
  }
  assert.deepEqual(sleptReports, [3 * 60 * 60_000]);
});

test('after a host wake whose network stays dark for a while, the watcher link comes back within one short retry of the network returning', async (t) => {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wake-relink-'));
  const linkSecret = crypto.randomBytes(32);
  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: 'http://127.0.0.1:9', signingKey: directionKey(linkSecret, 'watcher-to-server'), log: QUIET_LOG });
  const githubFetch: typeof fetch = async () => new Response('{"data":{"viewer":{"login":"awake"}}}', { status: 200, headers: { 'content-type': 'application/json' } });
  const runner = createProbeRunner({ home, nudges: sender, fetchFn: githubFetch, log: QUIET_LOG });
  const watcherListener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), log: QUIET_LOG });
  await runner.start();
  const watcherPort = await watcherListener.listen(0);
  const network = { isDark: false };
  let darkStatusCheckCount = 0;
  const blackHoledFetch: typeof fetch = (input, init) => {
    if (!network.isDark) return fetch(input, init);
    darkStatusCheckCount += 1;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
  };
  const coveredProbeCounts: number[] = [];
  const link = createWatcherLink({
    linkSecret,
    log: QUIET_LOG,
    credentials: () => ({ github: 'read-token', posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${watcherPort}`, wakeRetryMs: 100, wakeStatusTimeoutMs: 200, fetchFn: blackHoledFetch }),
  });
  link.registerProbeSource({ laneId: 'test-lane', credential: 'github', probes: () => [LIGHT_PROBE], onNudge: () => {}, onCoverageChange: (coveredProbes) => coveredProbeCounts.push(coveredProbes.length), onWatcherProblem: () => {} });
  t.after(async () => {
    link.stop();
    runner.stop();
    sender.stop();
    await watcherListener.close();
    await fsp.rm(watcherHome, { recursive: true, force: true });
  });
  await link.start();
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);

  network.isDark = true;
  link.hostWoke();
  await eventually(() => coveredProbeCounts.at(-1) === 0 ? true : undefined, 2_000);
  await eventually(() => darkStatusCheckCount >= 4 ? true : undefined, 5_000);
  network.isDark = false;
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined, 5_000);
});

test('a remote watcher links by URL and nudges its lane, and a watcher that stops answering or cannot nudge the server hands lanes back to their timers until it recovers', async (t) => {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-remote-watcher-'));
  const linkSecret = crypto.randomBytes(32);
  const clock = { nowMs: Date.now() };
  const now = () => clock.nowMs;
  const github = { body: '{"data":{"viewer":{"login":"first"}}}', requestCount: 0 };
  const githubFetch: typeof fetch = async () => {
    github.requestCount += 1;
    return new Response(github.body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const nudges: Nudge[] = [];
  const coveredProbeCounts: number[] = [];
  const network = { isWatcherReachable: true, isDoormanForwarding: true, refusedNudgeCount: 0 };
  const partitionableFetch: typeof fetch = (input, init) => network.isWatcherReachable ? fetch(input, init) : Promise.reject(new TypeError('fetch failed'));

  let link: ReturnType<typeof createWatcherLink> | null = null;
  const serverListener = http.createServer((request, response) => {
    if (network.isDoormanForwarding) return link?.answerNudgeRequest(request, response);
    network.refusedNudgeCount += 1;
    response.writeHead(502).end();
  });
  await new Promise<void>((resolve) => serverListener.listen(0, '127.0.0.1', resolve));
  const serverAddress = serverListener.address();
  assert.ok(serverAddress !== null && typeof serverAddress === 'object');

  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: `http://127.0.0.1:${serverAddress.port}`, signingKey: directionKey(linkSecret, 'watcher-to-server'), now, log: QUIET_LOG });
  const runner = createProbeRunner({ home, nudges: sender, fetchFn: githubFetch, now, log: QUIET_LOG });
  const watcherListener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), now, log: QUIET_LOG });
  await runner.start();
  const watcherPort = await watcherListener.listen(0);

  link = createWatcherLink({
    linkSecret,
    now,
    log: QUIET_LOG,
    credentials: () => ({ github: 'read-token', posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${watcherPort}`, statusCheckMs: 50, fetchFn: partitionableFetch, now }),
  });
  link.registerProbeSource({ laneId: 'test-lane', credential: 'github', probes: () => [LIGHT_PROBE], onNudge: (nudge) => nudges.push(nudge), onCoverageChange: (coveredProbes) => coveredProbeCounts.push(coveredProbes.length), onWatcherProblem: () => {} });
  t.after(async () => {
    link?.stop();
    runner.stop();
    sender.stop();
    await watcherListener.close();
    await new Promise((resolve) => serverListener.close(resolve));
    await fsp.rm(watcherHome, { recursive: true, force: true });
  });
  await link.start();

  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);
  await eventually(() => github.requestCount >= 1 ? true : undefined);
  github.body = '{"data":{"viewer":{"login":"second"}}}';
  clock.nowMs += 61_000;
  await runner.applyCredentials({ github: 'read-token', posthog: null });
  const nudge = await eventually(() => nudges[0]);
  assert.equal(nudge.probeId, LIGHT_PROBE.id);

  network.isWatcherReachable = false;
  await eventually(() => coveredProbeCounts.at(-1) === 0 ? true : undefined);
  network.isWatcherReachable = true;
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined);

  network.isDoormanForwarding = false;
  github.body = '{"data":{"viewer":{"login":"third"}}}';
  clock.nowMs += 61_000;
  await runner.applyCredentials({ github: 'read-token', posthog: null });
  await eventually(() => network.refusedNudgeCount >= 1 ? true : undefined);
  clock.nowMs += 1_000;
  await eventually(() => coveredProbeCounts.at(-1) === 0 ? true : undefined);
  network.isDoormanForwarding = true;
  await eventually(() => coveredProbeCounts.at(-1) === 1 ? true : undefined, 20_000);
});

test('a timer tick still searches a watch the watcher does not cover yet, and leaves a covered, loaded watch to nudges', async () => {
  const searchedQualifiers: string[] = [];
  const unusedRead = async () => { throw new Error('not read in this test'); };
  const store = createGithubStorePoller({
    github: {
      searchPrsLight: async (qualifiers) => {
        searchedQualifiers.push(qualifiers);
        return { ok: true, items: [], isComplete: true, totalCount: 0, error: '' };
      },
      prsLightByKey: async () => ({ byKey: new Map(), goneKeys: new Set() }),
      prDetails: unusedRead, reviewThreadsBatch: unusedRead,
      behindCounts: async () => new Map(),
      notificationsSince: async () => ({ kind: 'unchanged' }),
      rateLimitWaitMs: async () => null,
    },
    now: Date.now,
    isDashboardConnected: () => true,
    exclusive: async (work) => work(),
    setTimeoutFn: setTimeout,
    log: QUIET_LOG,
  });
  store.registerWatch({ name: 'covered', qualifiers: 'repo:a/b', needsDetail: false, intervalMs: 60_000 });
  await store.tick(['covered']);
  store.setCoveredProbes(githubStoreProbes(store.probeInputs()));
  store.registerWatch({ name: 'new', qualifiers: 'repo:c/d', needsDetail: false, intervalMs: 60_000 });
  searchedQualifiers.length = 0;
  await store.tick();
  assert.deepEqual(searchedQualifiers, ['repo:c/d']);
});

test('a nudge on one watch of a group searches the whole group, so a PR that merges never drops out of the my-prs list', async () => {
  let isMerged = false;
  const searchedQualifiers: string[] = [];
  const unusedRead = async () => { throw new Error('not read in this test'); };
  const mergingPr = (state: 'OPEN' | 'MERGED') => ({ repository: { nameWithOwner: 'a/b' }, number: 7, updatedAt: state === 'OPEN' ? '2026-12-01T00:00:00Z' : '2026-12-02T00:00:00Z', headRefOid: 'abc', state, commits: { nodes: [] }, reviewDecision: null, mergeable: 'MERGEABLE' as const });
  const store = createGithubStorePoller({
    github: {
      searchPrsLight: async (qualifiers) => {
        searchedQualifiers.push(qualifiers);
        const isOpenSearch = qualifiers.startsWith('is:open');
        const items = isOpenSearch === isMerged ? [] : [mergingPr(isMerged ? 'MERGED' : 'OPEN')];
        return { ok: true, items, isComplete: true, totalCount: items.length, error: '' };
      },
      prsLightByKey: async () => ({ byKey: new Map([['a/b#7', mergingPr(isMerged ? 'MERGED' : 'OPEN')]]), goneKeys: new Set() }),
      prDetails: unusedRead, reviewThreadsBatch: unusedRead,
      behindCounts: async () => new Map(),
      notificationsSince: async () => ({ kind: 'unchanged' }),
      rateLimitWaitMs: async () => null,
    },
    now: Date.now,
    isDashboardConnected: () => true,
    exclusive: async (work) => work(),
    setTimeoutFn: setTimeout,
    log: QUIET_LOG,
  });
  store.registerWatch({ name: 'my-prs-open', qualifiers: 'is:open author:@me', needsDetail: false, group: 'my-prs' });
  store.registerWatch({ name: 'my-prs-merged', qualifiers: 'is:merged author:@me', needsDetail: false, group: 'my-prs' });
  store.registerWatch({ name: 'elsewhere', qualifiers: 'repo:c/d', needsDetail: false });
  await store.tick(['my-prs-open', 'my-prs-merged', 'elsewhere']);
  isMerged = true;
  searchedQualifiers.length = 0;
  await store.tick(['my-prs-open']);
  const { watches } = store.getSnapshot();
  assert.deepEqual([...watches['my-prs-open'].keys, ...watches['my-prs-merged'].keys], ['a/b#7']);
  assert.deepEqual(searchedQualifiers.sort(), ['is:merged author:@me', 'is:open author:@me']);
});

test('a PR read once on request stays out of the probe set', async () => {
  const unusedRead = async () => { throw new Error('not read in this test'); };
  const refreshTimers: (() => void)[] = [];
  const detailReads: string[] = [];
  const refreshedNode = { repository: { nameWithOwner: 'a/b' }, number: 7, updatedAt: '2026-11-12T00:00:00Z', headRefOid: 'abc', state: 'OPEN' as const, commits: { nodes: [] }, reviewDecision: null, mergeable: 'MERGEABLE' as const };
  const store = createGithubStorePoller({
    github: {
      searchPrsLight: async () => ({ ok: true, items: [], isComplete: true, totalCount: 0, error: '' }),
      prsLightByKey: async () => ({ byKey: new Map([['a/b#7', refreshedNode]]), goneKeys: new Set() }),
      prDetails: async () => {
        detailReads.push('a/b#7');
        return { byKey: new Map(), goneKeys: new Set(['a/b#7']) };
      },
      reviewThreadsBatch: unusedRead,
      behindCounts: async () => new Map(),
      notificationsSince: async () => ({ kind: 'unchanged' }),
      rateLimitWaitMs: async () => null,
    },
    now: Date.now,
    isDashboardConnected: () => true,
    exclusive: async (work) => work(),
    setTimeoutFn: (run) => {
      refreshTimers.push(run);
      return { unref() {} } as NodeJS.Timeout;
    },
    log: QUIET_LOG,
  });
  store.requestRefresh('a/b#7');
  for (const run of refreshTimers.splice(0)) run();
  await eventually(() => detailReads.length === 1 ? true : undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(store.probeInputs().knownPrs, []);
});

function storeWiringWithSearches(t: test.TestContext, searchAnswers: ('ok' | 'bad-gateway')[]) {
  const searchedQualifiers: string[] = [];
  const pendingTimers: (() => void)[] = [];
  const github = {
    ...createPrGh(os.tmpdir()),
    searchPrsLight: async (qualifiers: string) => {
      searchedQualifiers.push(qualifiers);
      const answer = searchAnswers.shift() ?? 'ok';
      if (answer === 'bad-gateway') return { ok: false as const, items: [], isComplete: false, error: 'HTTP 502 from GitHub' };
      return { ok: true as const, items: [], isComplete: true, totalCount: 0, error: '' };
    },
    prsLightByKey: async () => ({ byKey: new Map(), goneKeys: new Set<string>() }),
    rateLimitWaitMs: async () => null,
  };
  const wiring = createGithubStoreWiring({
    github,
    clock: { exclusive: async (work) => work(), schedule: () => () => {} },
    isDashboardConnected: () => true,
    broadcast: () => {},
    log: QUIET_LOG,
    setTimeoutFn: (run) => {
      pendingTimers.push(run);
      return { unref() {} } as NodeJS.Timeout;
    },
  });
  t.after(() => { pendingTimers.length = 0; });
  async function settle(): Promise<void> {
    for (let round = 0; round < 10; round += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  async function firePendingTimers(): Promise<number> {
    const timersToFire = pendingTimers.splice(0);
    for (const run of timersToFire) run();
    await settle();
    return timersToFire.length;
  }
  return { wiring, searchedQualifiers, settle, firePendingTimers };
}

test('a nudged store poll that fails runs again until it succeeds, then stops', async (t) => {
  const { wiring, searchedQualifiers, settle, firePendingTimers } = storeWiringWithSearches(t, ['bad-gateway', 'bad-gateway']);
  wiring.laneStore.registerWatch({ name: 'repo-watch', qualifiers: 'repo:a/b', needsDetail: false });
  wiring.probeSource.onNudge({ nudgeId: crypto.randomUUID(), probeId: watchProbeId('repo-watch'), kind: 'changed', failure: null, at: new Date().toISOString() });
  await settle();
  assert.equal(searchedQualifiers.length, 1);
  assert.equal(await firePendingTimers(), 1);
  assert.equal(searchedQualifiers.length, 2);
  assert.equal(await firePendingTimers(), 1);
  assert.equal(searchedQualifiers.length, 3);
  assert.equal(await firePendingTimers(), 0);
  assert.equal(wiring.getFreshness().error, null);
});

test('a probe the watcher newly covers gets one catch-up read, and the same coverage again gets none', async (t) => {
  const { wiring, searchedQualifiers, firePendingTimers } = storeWiringWithSearches(t, []);
  wiring.laneStore.registerWatch({ name: 'repo-watch', qualifiers: 'repo:a/b', needsDetail: false });
  const coveredProbes = wiring.probeSource.probes().filter((probe) => probe.id === watchProbeId('repo-watch'));
  assert.equal(coveredProbes.length, 1);
  wiring.probeSource.onCoverageChange(coveredProbes);
  assert.equal(await firePendingTimers(), 1);
  assert.deepEqual(searchedQualifiers, ['repo:a/b']);
  wiring.probeSource.onCoverageChange(coveredProbes);
  assert.equal(await firePendingTimers(), 0);
  assert.equal(searchedQualifiers.length, 1);
});

test('a GitHub API override moves probes only to a loopback address, and a plain http probe is refused anywhere else', () => {
  const overrides = ['http://127.0.0.1:4010', 'http://[::1]:4010', 'https://evil.example', 'http://127.0.0.1.evil.example', 'not a url', ''];
  assert.deepEqual(overrides.map((override) => githubApiOrigin({ GLIMMERVOID_GITHUB_API_BASE: override })), [
    'http://127.0.0.1:4010', 'http://[::1]:4010', 'https://api.github.com', 'https://api.github.com', 'https://api.github.com', 'https://api.github.com',
  ]);
  const probeUrls = ['http://127.0.0.1:4010/notifications', 'http://api.github.com/notifications', 'https://api.github.com/notifications', 'not a url', 'http://'];
  assert.deepEqual(probeUrls.map((url) => ProbeSchema.safeParse({ ...LIGHT_PROBE, url }).success), [true, false, true, false, false]);
});

async function listenOnLoopback(server: http.Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

function requestThroughDoorman(doormanPort: number, { host, method = 'GET', path: requestPath, headers = {}, body }: { host: string; method?: string; path: string; headers?: http.OutgoingHttpHeaders; body?: string }): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: doormanPort, method, path: requestPath, headers: { ...headers, host } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: response.headers }));
    }).on('error', reject).end(body);
  });
}

async function statusAndBodyThroughDoorman(...requestArguments: Parameters<typeof requestThroughDoorman>) {
  const { status, body } = await requestThroughDoorman(...requestArguments);
  return { status, body };
}

function requestHostStop(doormanPort: number, host: string, key: Buffer) {
  return requestThroughDoorman(doormanPort, { host, method: 'POST', path: HOST_STOP_PATH, headers: signedHeaders(key, { method: 'POST', path: HOST_STOP_PATH, body: '' }, Date.now()) });
}

const TEST_GCP_HOST = { kind: 'gcp', project: 'tenant-project', zone: 'us-central1-a', instance: 'tenant-vm' } as const;

async function doormanTenant(t: test.TestContext, slug: string, serverUrl: string) {
  const tenantHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-doorman-'));
  t.after(() => fsp.rm(tenantHome, { recursive: true, force: true }));
  const linkSecret = crypto.randomBytes(32);
  const linkSecretPath = path.join(tenantHome, 'watcher-link.key');
  await fsp.writeFile(linkSecretPath, `${linkSecret.toString('hex')}\n`, { mode: 0o600 });
  return { linkSecret, linkSecretPath, tenant: { slug, serverUrl, linkSecret: { kind: 'file', path: linkSecretPath } as const, watcherHome: path.join(tenantHome, 'watcher'), awakeHoursPerMonth: null } };
}

test('a self-host doorman forwards pages and WebSockets with its own forwarding headers, serves its tenant watcher under the tenant key only, refuses outside nudges, answers a signed host stop that it has no adapter, and answers 502 at once when the server is down', async (t) => {
  const seenHeaders: http.IncomingHttpHeaders[] = [];
  const tenantServer = http.createServer((request, response) => {
    seenHeaders.push(request.headers);
    response.end('dashboard');
  });
  const echoSockets = new WebSocketServer({ server: tenantServer });
  echoSockets.on('connection', (socket) => socket.on('message', (message) => socket.send(`echo ${String(message)}`)));
  const serverPort = await listenOnLoopback(tenantServer);
  const { linkSecret, linkSecretPath, tenant } = await doormanTenant(t, 'selfhosttenant01', `http://127.0.0.1:${serverPort}`);
  const linkSecretText = await fsp.readFile(linkSecretPath, 'utf8');
  await fsp.rm(linkSecretPath);
  const doorman = createDoorman({ table: { tenantDomain: null, tenants: [tenant] }, log: QUIET_LOG });
  const doormanPort = await doorman.listen(0);
  assert.equal((await requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, path: HEALTH_PATH })).status, 503);
  await fsp.writeFile(linkSecretPath, linkSecretText, { mode: 0o600 });
  const movedLinkSecret = loadOrCreateLinkSecret(path.join(path.dirname(linkSecretPath), 'secrets', 'watcher-link.key'), linkSecretPath);
  assert.deepEqual(movedLinkSecret, linkSecret, 'the server keeps its key when it moves it into the secrets folder');
  await fsp.writeFile(linkSecretPath, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  t.after(async () => {
    await doorman.close();
    echoSockets.close();
    tenantServer.closeAllConnections();
    await new Promise((resolve) => tenantServer.close(resolve));
  });

  const page = await requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, path: '/', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.9', 'tailscale-user-login': 'forged-owner@github' } });
  assert.deepEqual([page.status, page.body], [200, 'dashboard']);
  assert.equal(seenHeaders[0]['x-forwarded-proto'], 'http');
  assert.equal(seenHeaders[0]['x-forwarded-for'], undefined);
  assert.equal(seenHeaders[0]['tailscale-user-login'], undefined);

  const malformedAnswer = await new Promise<string>((resolve) => {
    const rawSocket = net.connect(doormanPort, '127.0.0.1', () => rawSocket.write('GET http://[ HTTP/1.1\r\nhost: localhost\r\n\r\n'));
    rawSocket.on('data', (chunk) => resolve(chunk.toString('utf8').split('\r\n')[0]));
  });
  assert.equal(malformedAnswer, 'HTTP/1.1 400 Bad Request');

  const socket = new WebSocket(`ws://127.0.0.1:${doormanPort}/terminals/one`);
  const echoed = await new Promise<string>((resolve, reject) => {
    socket.on('open', () => socket.send('hello'));
    socket.on('message', (message) => resolve(String(message)));
    socket.on('error', reject);
  });
  socket.close();
  assert.equal(echoed, 'echo hello');

  assert.equal((await requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, path: NUDGES_PATH })).status, 404);
  assert.equal((await requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, method: 'POST', path: DEVICE_PAIRING_PATH })).status, 404);
  assert.equal((await requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, path: HEALTH_PATH })).status, 200);
  const signedStatus = (key: Buffer) => requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, path: STATUS_PATH, headers: signedHeaders(key, { method: 'GET', path: STATUS_PATH, body: '' }, Date.now()) });
  assert.equal((await signedStatus(directionKey(linkSecret, 'server-to-watcher'))).status, 200);
  assert.equal((await signedStatus(directionKey(crypto.randomBytes(32), 'server-to-watcher'))).status, 401);
  const selfHostStop = await requestHostStop(doormanPort, `127.0.0.1:${doormanPort}`, directionKey(linkSecret, 'server-to-watcher'));
  assert.deepEqual([selfHostStop.status, JSON.parse(selfHostStop.body)], [200, { outcome: 'no-adapter' }]);

  echoSockets.close();
  tenantServer.closeAllConnections();
  await new Promise((resolve) => tenantServer.close(resolve));
  assert.equal((await requestThroughDoorman(doormanPort, { host: `127.0.0.1:${doormanPort}`, path: '/' })).status, 502);
});

test('a doorman with a WebSocket open through it finishes closing and ends that socket', async (t) => {
  const tenantServer = http.createServer((_request, response) => response.end('dashboard'));
  const echoSockets = new WebSocketServer({ server: tenantServer });
  echoSockets.on('connection', (socket) => socket.on('message', (message) => socket.send(`echo ${String(message)}`)));
  const serverPort = await listenOnLoopback(tenantServer);
  const { tenant } = await doormanTenant(t, 'selfhosttenant02', `http://127.0.0.1:${serverPort}`);
  const doorman = createDoorman({ table: { tenantDomain: null, tenants: [tenant] }, log: QUIET_LOG });
  const doormanPort = await doorman.listen(0);
  const socket = new WebSocket(`ws://127.0.0.1:${doormanPort}/terminals/one`);
  t.after(async () => {
    socket.terminate();
    for (const tenantSocket of echoSockets.clients) tenantSocket.terminate();
    echoSockets.close();
    tenantServer.closeAllConnections();
    await new Promise((resolve) => tenantServer.close(resolve));
  });
  await new Promise<void>((resolve, reject) => {
    socket.on('open', () => socket.send('hello'));
    socket.on('message', () => resolve());
    socket.on('error', reject);
  });
  const socketEnded = new Promise<string>((resolve) => socket.once('close', () => resolve('ended')));
  const closedInTime = new Promise<string>((resolve) => setTimeout(() => resolve('still open'), 1000));

  assert.equal(await Promise.race([doorman.close().then(() => 'closed'), closedInTime]), 'closed');
  assert.equal(await Promise.race([socketEnded, closedInTime]), 'ended');
});

test('a hosted doorman refuses an unknown tenant host, passes the TLS edge headers, wakes a sleeping tenant server once for every request held on it, and stops it only on a host stop signed with its key after its watcher started', async (t) => {
  const seenProtosByPath = new Map<string, string | string[] | undefined>();
  const sleepingServer = http.createServer((request, response) => {
    seenProtosByPath.set(request.url ?? '', request.headers['x-forwarded-proto']);
    response.end(`served ${request.url}`);
  });
  const sleepingPort = await listenOnLoopback(sleepingServer);
  await new Promise((resolve) => sleepingServer.close(resolve));
  const { linkSecret, tenant } = await doormanTenant(t, 'hostedtenant0001', `http://127.0.0.1:${sleepingPort}`);
  const wakeCalls: string[] = [];
  const stopCalls: string[] = [];
  const hostAdapter = {
    wake: async ({ slug }: { slug: string }) => {
      wakeCalls.push(slug);
      await listenOnLoopback(sleepingServer, sleepingPort);
    },
    stop: async ({ slug }: { slug: string }) => {
      stopCalls.push(slug);
    },
  };
  const doorman = createDoorman({ table: { tenantDomain: 'tenants.example', tenants: [{ ...tenant, host: TEST_GCP_HOST }] }, hostAdapter, tunables: { holdTimeoutMs: 5000, wakeCooldownMs: 30_000, maxHeldPerTenant: 8, readinessPollMs: 20, meterTickMs: 60_000, maxEdgeWakesPerHour: 4 }, log: QUIET_LOG });
  const doormanPort = await doorman.listen(0);
  t.after(async () => {
    await doorman.close();
    sleepingServer.closeAllConnections();
    await new Promise((resolve) => sleepingServer.close(resolve));
  });

  assert.equal((await requestThroughDoorman(doormanPort, { host: 'someoneelse0001.tenants.example', path: '/' })).status, 421);
  assert.equal(wakeCalls.length, 0);

  const tenantHost = 'hostedtenant0001.tenants.example';
  const answers = await Promise.all(['/first', '/second', '/third'].map((requestPath) => requestThroughDoorman(doormanPort, { host: tenantHost, path: requestPath, headers: { 'x-forwarded-proto': 'https' } })));
  assert.deepEqual(answers.map((answer) => [answer.status, answer.body]), [[200, 'served /first'], [200, 'served /second'], [200, 'served /third']]);
  assert.deepEqual(wakeCalls, ['hostedtenant0001']);
  assert.deepEqual(['/first', '/second', '/third'].map((requestPath) => seenProtosByPath.get(requestPath)), ['https', 'https', 'https']);

  const serverKey = directionKey(linkSecret, 'server-to-watcher');
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, method: 'POST', path: HOST_STOP_PATH })).status, 401);
  assert.equal((await requestHostStop(doormanPort, tenantHost, directionKey(crypto.randomBytes(32), 'server-to-watcher'))).status, 401);
  const signedBeforeWatcherStarted = signedHeaders(serverKey, { method: 'POST', path: HOST_STOP_PATH, body: '' }, Date.now() - 60_000);
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, method: 'POST', path: HOST_STOP_PATH, headers: signedBeforeWatcherStarted })).status, 401);
  const replayedHeaders = signedHeaders(serverKey, { method: 'POST', path: HOST_STOP_PATH, body: '' }, Date.now());
  const accepted = await requestThroughDoorman(doormanPort, { host: tenantHost, method: 'POST', path: HOST_STOP_PATH, headers: replayedHeaders });
  assert.deepEqual([accepted.status, JSON.parse(accepted.body)], [202, { outcome: 'stopping' }]);
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, method: 'POST', path: HOST_STOP_PATH, headers: replayedHeaders })).status, 401);
  assert.deepEqual(stopCalls, ['hostedtenant0001']);
});

test('a hosted doorman meters awake time in the tenant ledger, stops a host that reaches its monthly awake hours even when the first stop call hangs, and refuses to wake it again, even after a doorman restart', async (t) => {
  const tenantServer = http.createServer((_request, response) => response.end('awake'));
  const tenantPort = await listenOnLoopback(tenantServer);
  await new Promise((resolve) => tenantServer.close(resolve));
  const { tenant } = await doormanTenant(t, 'cappedtenant0001', `http://127.0.0.1:${tenantPort}`);
  const cappedTenant = { ...tenant, awakeHoursPerMonth: 0.0001, host: TEST_GCP_HOST };
  const wakeCalls: string[] = [];
  const stopCalls: string[] = [];
  const hostAdapter = {
    wake: async ({ slug }: { slug: string }) => {
      wakeCalls.push(slug);
      await listenOnLoopback(tenantServer, tenantPort);
    },
    stop: async ({ slug }: { slug: string }) => {
      stopCalls.push(slug);
      if (stopCalls.length === 1) return new Promise<void>(() => {});
      tenantServer.closeAllConnections();
      await new Promise((resolve) => tenantServer.close(resolve));
    },
  };
  const tunables = { holdTimeoutMs: 5000, wakeCooldownMs: 0, maxHeldPerTenant: 8, readinessPollMs: 20, meterTickMs: 20, maxEdgeWakesPerHour: 4 };
  const table = { tenantDomain: 'tenants.example', tenants: [cappedTenant] };
  const tenantHost = 'cappedtenant0001.tenants.example';
  const firstDoorman = createDoorman({ table, hostAdapter, tunables, log: QUIET_LOG });
  const firstPort = await firstDoorman.listen(0);

  assert.deepEqual(await statusAndBodyThroughDoorman(firstPort, { host: tenantHost, path: '/' }), { status: 200, body: 'awake' });
  await eventually(() => stopCalls.length === 2 ? true : undefined);
  await eventually(async () => (await fsp.readFile(path.join(tenant.watcherHome, 'awake-ledger.jsonl'), 'utf8').catch(() => '')).includes('slept') ? true : undefined);
  const refused = await requestThroughDoorman(firstPort, { host: tenantHost, path: '/' });
  assert.equal(refused.status, 503);
  assert.match(refused.body, /^This Glimmervoid has been awake for its 0\.0001 hours this month, so it stays asleep\. It can wake again at \d{4}-\d{2}-01T00:00:00\.000Z\.\n$/);
  const refusedPage = await requestThroughDoorman(firstPort, { host: tenantHost, path: '/', headers: { accept: 'text/html' } });
  assert.equal(refusedPage.status, 503);
  assert.match(refusedPage.body, /<h1>Asleep until [A-Z][a-z]{2} 1<\/h1>/);
  assert.doesNotMatch(refusedPage.body, /awake hours/);
  assert.deepEqual(wakeCalls, ['cappedtenant0001']);
  await firstDoorman.close();

  const ledgerEvents = (await fsp.readFile(path.join(tenant.watcherHome, 'awake-ledger.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line).event);
  assert.deepEqual(ledgerEvents, ['woke', 'slept']);

  const restartedDoorman = createDoorman({ table, hostAdapter, tunables, log: QUIET_LOG });
  const restartedPort = await restartedDoorman.listen(0);
  t.after(() => restartedDoorman.close());
  assert.equal((await requestThroughDoorman(restartedPort, { host: tenantHost, path: '/' })).status, 503);
  assert.deepEqual(wakeCalls, ['cappedtenant0001']);
});

test('a hosted doorman answers a browser opening a sleeping tenant with a waking page at once, holds the page\'s own poll until the wake settles, counts only wakes that started the host, and past the edge wake limit leaves the host asleep with a Retry-After an hour out, even after a doorman restart', async (t) => {
  const tenantServer = http.createServer((_request, response) => response.end('awake'));
  const tenantPort = await listenOnLoopback(tenantServer);
  await new Promise((resolve) => tenantServer.close(resolve));
  const { linkSecret, tenant } = await doormanTenant(t, 'limitedtenant001', `http://127.0.0.1:${tenantPort}`);
  const wakeCalls: string[] = [];
  const hostAdapter = {
    wake: async ({ slug }: { slug: string }) => {
      wakeCalls.push(slug);
      if (wakeCalls.length === 1) throw new Error('ZONE_RESOURCE_POOL_EXHAUSTED');
      await listenOnLoopback(tenantServer, tenantPort);
    },
    stop: async () => {
      tenantServer.closeAllConnections();
      await new Promise((resolve) => tenantServer.close(resolve));
    },
  };
  const tunables = { holdTimeoutMs: 300, wakeCooldownMs: 0, maxHeldPerTenant: 8, readinessPollMs: 20, meterTickMs: 60_000, maxEdgeWakesPerHour: 1 };
  const warnLines: string[] = [];
  const doorman = createDoorman({ table: { tenantDomain: 'tenants.example', tenants: [{ ...tenant, host: TEST_GCP_HOST }] }, hostAdapter, tunables, log: { log: () => {}, warn: (line: string) => warnLines.push(line) } });
  const doormanPort = await doorman.listen(0);
  t.after(async () => {
    await doorman.close();
    tenantServer.closeAllConnections();
    await new Promise((resolve) => tenantServer.close(resolve));
  });
  const tenantHost = 'limitedtenant001.tenants.example';
  const browserHeaders = { accept: 'text/html,application/xhtml+xml' };

  const wakingPage = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: browserHeaders });
  assert.equal(wakingPage.status, 503);
  assert.match(wakingPage.body, /Waking your Glimmervoid/);
  assert.match(wakingPage.body, /http-equiv="refresh"/);
  const polledPage = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { ...browserHeaders, 'x-glimmervoid-wake-poll': '1' } });
  assert.equal(polledPage.status, 202, 'the page\'s own poll gets no error status, so the browser console stays quiet while the host sleeps');
  assert.match(polledPage.body, /id="wake"/);
  assert.match(polledPage.body, /data-light="failed"|data-phase="holding"/, 'the page\'s own poll is held until the wake it waits on settles, here failing, not answered on a timer');
  assert.deepEqual(wakeCalls, ['limitedtenant001']);
  const dashboardPoll = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { accept: 'application/json', 'x-glimmervoid-wake-poll': '1' } });
  assert.equal(dashboardPoll.status, 202, 'an open dashboard\'s poll is answered at once, never held until the host wakes');
  assert.deepEqual(DoormanWakeStatus.parse(JSON.parse(dashboardPoll.body)), { state: 'waking' });
  const pageScript = /<script>([\s\S]*)<\/script>/.exec(wakingPage.body)?.[1] ?? '';
  const pagePolicy = await new Promise<string>((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: doormanPort, path: '/', headers: { ...browserHeaders, host: tenantHost } }, (response) => {
      response.resume();
      resolve(String(response.headers['content-security-policy']));
    }).on('error', reject).end();
  });
  assert.ok(pagePolicy.includes(`script-src 'sha256-${crypto.createHash('sha256').update(pageScript).digest('base64')}'`), 'the policy admits exactly the script the page carries');
  assert.deepEqual(await eventually(async () => {
    const answer = await statusAndBodyThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: browserHeaders });
    return answer.status === 200 ? answer : undefined;
  }), { status: 200, body: 'awake' });
  assert.deepEqual(await statusAndBodyThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { ...browserHeaders, 'x-glimmervoid-wake-poll': '1' } }), { status: 204, body: '' }, 'the page\'s own poll never reaches the awake server, so a one-use link is spent only by the operator\'s navigation');
  assert.deepEqual(await statusAndBodyThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { accept: 'application/json', 'x-glimmervoid-wake-poll': '1' } }), { status: 204, body: '' }, 'an open dashboard\'s poll learns the host answers without reaching it');

  const stopped = await requestHostStop(doormanPort, tenantHost, directionKey(linkSecret, 'server-to-watcher'));
  assert.equal(stopped.status, 202);
  await eventually(async () => (await fsp.readFile(path.join(tenant.watcherHome, 'awake-ledger.jsonl'), 'utf8').catch(() => '')).includes('slept') ? true : undefined);

  const limited = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/api/state' });
  assert.equal(limited.status, 503);
  const limitedPage = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: browserHeaders });
  assert.match(limitedPage.body, /Woken too often this hour/);
  assert.doesNotMatch(limitedPage.body, /http-equiv="refresh"/);
  assert.deepEqual(wakeCalls, ['limitedtenant001', 'limitedtenant001']);
  assert.deepEqual(warnLines, ['[doorman] kind=wake-failed waking limitedtenant001 failed: ZONE_RESOURCE_POOL_EXHAUSTED'], 'a failed wake call is one failure line, never a second timed-out line');

  const restartedDoorman = createDoorman({ table: { tenantDomain: 'tenants.example', tenants: [{ ...tenant, host: TEST_GCP_HOST }] }, hostAdapter, tunables, log: QUIET_LOG });
  const restartedPort = await restartedDoorman.listen(0);
  t.after(() => restartedDoorman.close());
  assert.match((await requestThroughDoorman(restartedPort, { host: tenantHost, path: '/', headers: browserHeaders })).body, /Woken too often this hour/);
  assert.deepEqual(wakeCalls, ['limitedtenant001', 'limitedtenant001']);
});

test('a woken host that never answers logs kind=wake-timed-out, and the failure kinds the cloud doorman health alert matches stay exactly these', async (t) => {
  assert.deepEqual(DoormanFailureKind.options, ['wake-failed', 'wake-timed-out', 'forward-after-wake-failed', 'github-token-refused', 'github-token-mint-failed', 'github-token-repos-dropped']);
  const silentServer = http.createServer();
  const silentPort = await listenOnLoopback(silentServer);
  await new Promise((resolve) => silentServer.close(resolve));
  const { tenant } = await doormanTenant(t, 'silenttenant001', `http://127.0.0.1:${silentPort}`);
  const warnLines: string[] = [];
  const hostAdapter = { wake: async () => {}, stop: async () => {} };
  const tunables = { holdTimeoutMs: 200, wakeCooldownMs: 30_000, maxHeldPerTenant: 8, readinessPollMs: 20, meterTickMs: 60_000, maxEdgeWakesPerHour: 4 };
  const doorman = createDoorman({ table: { tenantDomain: 'tenants.example', tenants: [{ ...tenant, host: TEST_GCP_HOST }] }, hostAdapter, tunables, log: { log: () => {}, warn: (line: string) => warnLines.push(line) } });
  const doormanPort = await doorman.listen(0);
  t.after(() => doorman.close());

  assert.equal((await requestThroughDoorman(doormanPort, { host: 'silenttenant001.tenants.example', path: '/api/state' })).status, 503);
  assert.deepEqual(warnLines, ['[doorman] kind=wake-timed-out tenant silenttenant001 did not answer within 200 ms of waking it']);
});

test('a listening doorman logs the alive line the cloud doorman health alert silence check waits for every hour, and stops once closed', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { tenant } = await doormanTenant(t, 'alivetenant0001', 'http://127.0.0.1:9');
  const logLines: string[] = [];
  const doorman = createDoorman({ table: { tenantDomain: null, tenants: [tenant] }, log: { log: (line: string) => logLines.push(line), warn: () => {} } });
  await doorman.listen(0);
  t.after(() => doorman.close());
  logLines.length = 0;

  t.mock.timers.tick(60 * 60 * 1000);
  assert.deepEqual(logLines, ['[doorman] alive, 1 tenant(s)']);

  await doorman.close();
  t.mock.timers.tick(2 * 60 * 60 * 1000);
  assert.deepEqual(logLines, ['[doorman] alive, 1 tenant(s)'], 'a closed doorman logs no further alive line');
});

function fakeWorkos(authkitClientId: string) {
  const signingKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const strangerKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  let keySetFetchCount = 0;
  let failingFetchesLeft = 0;
  const authkitFetch: typeof fetch = async (input) => {
    assert.equal(String(input), `https://api.workos.com/sso/jwks/${authkitClientId}`);
    keySetFetchCount += 1;
    if (failingFetchesLeft > 0) {
      failingFetchesLeft -= 1;
      throw new TypeError('fetch failed');
    }
    return Response.json({ keys: [{ ...signingKeys.publicKey.export({ format: 'jwk' }), kid: 'workos-key-1', alg: 'RS256', use: 'sig' }] });
  };
  const accessToken = (claims: { sub: string; exp: number; iss?: string }, privateKey = signingKeys.privateKey) => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signedPart = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'workos-key-1' })}.${encode({ iss: `https://api.workos.com/user_management/${authkitClientId}`, ...claims })}`;
    return `${signedPart}.${crypto.sign('sha256', Buffer.from(signedPart), privateKey).toString('base64url')}`;
  };
  const failNextKeySetFetch = () => {
    failingFetchesLeft = 1;
  };
  return { authkitFetch, accessToken, failNextKeySetFetch, strangerPrivateKey: strangerKeys.privateKey, keySetFetchCount: () => keySetFetchCount };
}

async function assertSigningKeyBlipIsRetriedSoon(owner: { workosUserId: string; authkitClientId: string; accountPageUrl: string }, unexpiredSeconds: number) {
  const workos = fakeWorkos(owner.authkitClientId);
  let nowMs = Date.now();
  const verifier = createAuthkitVerifier({ fetchFn: workos.authkitFetch, now: () => nowMs, log: QUIET_LOG });
  const ownerToken = workos.accessToken({ sub: owner.workosUserId, exp: unexpiredSeconds });
  workos.failNextKeySetFetch();
  assert.equal(await verifier.accessTokenVerdict(ownerToken, owner), 'keys-unavailable');
  nowMs += 11_000;
  assert.equal(await verifier.accessTokenVerdict(ownerToken, owner), 'owner');
}

test('a hosted doorman keeps a tenant with an owner asleep for every request and upgrade without its edge cookie, signs the owner in from an AuthKit access token posted by the account page, and opens the tenant by waking it and pairing the device through the signed link', async (t) => {
  const owner = { workosUserId: 'user_01OWNER', authkitClientId: 'client_01ACCOUNTS', accountPageUrl: 'https://accounts.example/' };
  const workos = fakeWorkos(owner.authkitClientId);
  const presentedCookieHeaders: (string | null)[] = [];
  const linkedOwners: string[] = [];
  const mintedPath = `/pair/${'m'.repeat(43)}`;
  const tenantServer = http.createServer();
  const tenantPort = await listenOnLoopback(tenantServer);
  await new Promise((resolve) => tenantServer.close(resolve));
  const { linkSecret, tenant } = await doormanTenant(t, 'ownedtenant00001', `http://127.0.0.1:${tenantPort}`);
  const link = createWatcherLink({ linkSecret, log: QUIET_LOG, credentials: () => ({ github: null, posthog: null }), startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => 'http://127.0.0.1:9' }) });
  tenantServer.on('request', (request: http.IncomingMessage, response: http.ServerResponse) => {
    if (request.url === OWNER_LINK_PATH) {
      link.answerOwnerLinkRequest(request, response, (workosUserId) => linkedOwners.push(workosUserId));
      return;
    }
    if (request.url !== DEVICE_PAIRING_PATH) {
      response.end('dashboard');
      return;
    }
    link.answerDevicePairingRequest(request, response, (presentedCookieHeader) => {
      presentedCookieHeaders.push(presentedCookieHeader);
      return presentedCookieHeader?.includes('glimmervoid_device=paired.device') ? { state: 'paired' } : { state: 'minted', path: mintedPath };
    });
  });
  const wakeCalls: string[] = [];
  const hostAdapter = {
    wake: async ({ slug }: { slug: string }) => {
      wakeCalls.push(slug);
      await listenOnLoopback(tenantServer, tenantPort);
    },
    stop: async () => {},
  };
  const tunables = { holdTimeoutMs: 5000, wakeCooldownMs: 0, maxHeldPerTenant: 8, readinessPollMs: 20, meterTickMs: 60_000, maxEdgeWakesPerHour: 10 };
  const doorman = createDoorman({ table: { tenantDomain: 'tenants.example', tenants: [{ ...tenant, host: TEST_GCP_HOST, owner }] }, hostAdapter, tunables, authkitFetch: workos.authkitFetch, log: QUIET_LOG });
  const doormanPort = await doorman.listen(0);
  t.after(async () => {
    link.stop();
    await doorman.close();
    tenantServer.closeAllConnections();
    await new Promise((resolve) => tenantServer.close(resolve));
  });
  const tenantHost = 'ownedtenant00001.tenants.example';
  const browserHeaders = { accept: 'text/html' };
  const signIn = (accessToken: string, origin = 'https://accounts.example') => requestThroughDoorman(doormanPort, { host: tenantHost, method: 'POST', path: '/doorman/sign-in', headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...browserHeaders }, body: new URLSearchParams({ access_token: accessToken }).toString() });
  const unexpiredSeconds = Math.floor(Date.now() / 1000) + 300;

  const strangerPage = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: browserHeaders });
  assert.equal(strangerPage.status, 401);
  assert.match(strangerPage.body, /href="https:\/\/accounts\.example\/">Sign in</);
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/api/sessions' })).status, 401);
  const strangerSocket = new WebSocket(`ws://127.0.0.1:${doormanPort}/terminals/one`, { headers: { host: tenantHost } });
  assert.match(await new Promise<string>((resolve) => strangerSocket.on('error', (socketError) => resolve(socketError.message))), /401/);
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/doorman/open', headers: browserHeaders })).status, 401);

  assert.equal((await signIn(workos.accessToken({ sub: owner.workosUserId, exp: unexpiredSeconds }), 'https://evil.example')).status, 403);
  assert.equal((await signIn(workos.accessToken({ sub: 'user_01STRANGER', exp: unexpiredSeconds }))).status, 401);
  assert.equal((await signIn(workos.accessToken({ sub: owner.workosUserId, exp: unexpiredSeconds - 600 }))).status, 401);
  assert.equal((await signIn(workos.accessToken({ sub: owner.workosUserId, exp: unexpiredSeconds, iss: 'https://api.workos.com/user_management/client_01OTHER' }))).status, 401);
  assert.equal((await signIn(workos.accessToken({ sub: owner.workosUserId, exp: unexpiredSeconds }, workos.strangerPrivateKey))).status, 401);
  assert.equal(workos.keySetFetchCount(), 1);
  await assertSigningKeyBlipIsRetriedSoon(owner, unexpiredSeconds);
  const signedIn = await signIn(workos.accessToken({ sub: owner.workosUserId, exp: unexpiredSeconds }));
  assert.deepEqual([signedIn.status, signedIn.headers.location], [303, '/doorman/open']);
  const edgeSetCookie = signedIn.headers['set-cookie']?.[0] ?? '';
  assert.match(edgeSetCookie, /^glimmervoid_edge=v1\.\d+\.[\w-]+; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax$/);
  assert.deepEqual(wakeCalls, [], 'no request before the edge cookie woke the host');
  const edgeCookie = edgeSetCookie.split(';')[0];
  const forgedCookie = edgeCookie.replace(/\.[\w-]+$/, `.${'A'.repeat(43)}`);
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { cookie: forgedCookie } })).status, 401);

  const openWhileAsleep = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/doorman/open', headers: { cookie: edgeCookie, ...browserHeaders } });
  assert.equal(openWhileAsleep.status, 503);
  assert.match(openWhileAsleep.body, /Waking your Glimmervoid/);
  await eventually(async () => (await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/doorman/open', headers: { cookie: edgeCookie, accept: 'text/html', 'x-glimmervoid-wake-poll': '1' } })).status === 204 || undefined);
  const openedNewDevice = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/doorman/open', headers: { cookie: edgeCookie, ...browserHeaders } });
  assert.deepEqual([openedNewDevice.status, openedNewDevice.headers.location], [303, mintedPath]);
  const openedPairedDevice = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/doorman/open', headers: { cookie: `${edgeCookie}; glimmervoid_device=paired.device`, ...browserHeaders } });
  assert.deepEqual([openedPairedDevice.status, openedPairedDevice.headers.location], [303, '/']);
  assert.deepEqual(presentedCookieHeaders, [edgeCookie, `${edgeCookie}; glimmervoid_device=paired.device`]);
  await eventually(() => linkedOwners.length === 2 || undefined);
  assert.deepEqual(linkedOwners, [owner.workosUserId, owner.workosUserId], 'each open tells the woken tenant its edge-verified owner over the signed link');
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, method: 'POST', path: OWNER_LINK_PATH, headers: { cookie: edgeCookie }, body: JSON.stringify({ workosUserId: 'user_01STRANGER' }) })).status, 404, 'the public side never reaches the owner link');
  assert.deepEqual((await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { cookie: edgeCookie } })).body, 'dashboard');
  const pageLoadNewDevice = await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { cookie: edgeCookie, ...browserHeaders } });
  assert.deepEqual([pageLoadNewDevice.status, pageLoadNewDevice.headers.location], [303, mintedPath], 'a signed-in page load with no device is paired, not left at Pairing required');
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, path: '/', headers: { cookie: `${edgeCookie}; glimmervoid_device=paired.device`, ...browserHeaders } })).body, 'dashboard');
  assert.equal((await requestThroughDoorman(doormanPort, { host: tenantHost, path: mintedPath, headers: { cookie: edgeCookie, ...browserHeaders } })).body, 'dashboard', 'the pairing link itself reaches the tenant');
  assert.deepEqual(wakeCalls, ['ownedtenant00001']);
});

test('the GCE host adapter resumes a suspended instance, starts a terminated one, awaits the pending operation of a suspend in progress, waits out one with no operation and a passing 503, suspends only a running one, refuses to call an instance in repair stopped, and fails on a refused call', async () => {
  const instanceUrl = 'https://compute.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/instances/tenant-vm';
  const operationsUrl = 'https://compute.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/operations';
  const pendingSuspend = { status: 'RUNNING', selfLink: `${operationsUrl}/operation-suspend`, targetLink: 'https://www.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/instances/tenant-vm' };
  const otherInstanceOperation = { status: 'RUNNING', selfLink: `${operationsUrl}/operation-other`, targetLink: 'https://www.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/instances/other-vm' };
  const statusReads: string[] = [];
  const calls: string[] = [];
  const awaitedOperations: string[] = [];
  let isSuspendPending = false;
  let refusesWith: number | null = null;
  const fakeGoogle: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('http://metadata.google.internal/')) return Response.json({ access_token: 'metadata-token', expires_in: 3599 });
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer metadata-token');
    if (refusesWith !== null) return new Response('denied', { status: refusesWith });
    if (url === instanceUrl) {
      const status = statusReads.shift() ?? 'RUNNING';
      return status === 'BUSY' ? new Response('backend error', { status: 503 }) : Response.json({ status });
    }
    if (url === `${operationsUrl}?filter=${encodeURIComponent('status != "DONE"')}`) return Response.json({ items: isSuspendPending ? [otherInstanceOperation, pendingSuspend] : [otherInstanceOperation] });
    if (url.startsWith(`${operationsUrl}/`)) {
      assert.equal(url, `${pendingSuspend.selfLink}/wait`, 'only the instance\'s own pending operation is awaited, through zoneOperations.wait');
      awaitedOperations.push(url);
      isSuspendPending = false;
      return Response.json({ ...pendingSuspend, status: 'DONE' });
    }
    calls.push(`${init?.method} ${url.slice(instanceUrl.length)}`);
    return Response.json({ kind: 'compute#operation' });
  };
  const adapter = createGcpHostAdapter({ fetchFn: fakeGoogle, settleTimeoutMs: 1000, settlePollMs: 1 });
  const tenant = { slug: 'gcptenant0001', serverUrl: 'http://10.0.0.2:8080', linkSecret: { kind: 'file', path: '/unused' } as const, watcherHome: '/unused', awakeHoursPerMonth: null, host: TEST_GCP_HOST, owner: null };

  statusReads.push('SUSPENDED');
  await adapter.wake(tenant);
  statusReads.push('TERMINATED');
  await adapter.wake(tenant);
  isSuspendPending = true;
  statusReads.push('SUSPENDING', 'SUSPENDED');
  await adapter.wake(tenant);
  assert.deepEqual(awaitedOperations, [`${pendingSuspend.selfLink}/wait`]);
  statusReads.push('SUSPENDING', 'BUSY', 'SUSPENDED');
  await adapter.wake(tenant);
  statusReads.push('RUNNING');
  await adapter.wake(tenant);
  statusReads.push('REPAIRING');
  await assert.rejects(adapter.stop(tenant), /REPAIRING, so it was not suspended/);
  statusReads.push('SUSPENDED');
  await adapter.stop(tenant);
  statusReads.push('RUNNING');
  await adapter.stop(tenant);
  assert.deepEqual(calls, ['POST /resume', 'POST /start', 'POST /resume', 'POST /resume', 'POST /suspend']);

  refusesWith = 403;
  await assert.rejects(adapter.wake(tenant), /answered 403/);
});

test('the GCE host adapter starts a suspended instance fresh on the next machine type with room when its zone has no room to resume it, and never on a failure that is not a stockout, awaiting each operation with zoneOperations.wait', async () => {
  const instanceUrl = 'https://compute.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/instances/tenant-vm';
  const operationUrl = 'https://compute.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/operations/operation-1';
  const instance = { status: 'SUSPENDED', machineType: 'n2d-standard-2' };
  const stockedOutMachineTypes = new Set(['n2d-standard-2', 't2d-standard-2']);
  const calls: string[] = [];
  let pendingOperationErrorCode: string | null = null;
  let resumeErrorCode = 'ZONE_RESOURCE_POOL_EXHAUSTED';
  const fakeGoogle: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('http://metadata.google.internal/')) return Response.json({ access_token: 'metadata-token', expires_in: 3599 });
    if (url === instanceUrl) return Response.json({ status: instance.status, machineType: `https://compute.googleapis.com/compute/v1/projects/tenant-project/zones/us-central1-a/machineTypes/${instance.machineType}` });
    assert.notEqual(url, operationUrl, 'an operation is awaited through zoneOperations.wait, never polled');
    if (url === `${operationUrl}/wait`) {
      assert.equal(init?.method, 'POST');
      return Response.json({ status: 'DONE', selfLink: operationUrl, ...(pendingOperationErrorCode === null ? {} : { error: { errors: [{ code: pendingOperationErrorCode }] } }) });
    }
    const action = url.slice(instanceUrl.length + 1);
    calls.push(action === 'setMachineType' ? `setMachineType ${JSON.parse(String(init?.body)).machineType}` : action);
    pendingOperationErrorCode = null;
    if (action === 'resume') pendingOperationErrorCode = resumeErrorCode;
    if (action === 'stop') instance.status = 'TERMINATED';
    if (action === 'setMachineType') instance.machineType = String(JSON.parse(String(init?.body)).machineType).split('/').pop() ?? '';
    if (action === 'start' && stockedOutMachineTypes.has(instance.machineType)) pendingOperationErrorCode = 'ZONE_RESOURCE_POOL_EXHAUSTED';
    if (action === 'start' && pendingOperationErrorCode === null) instance.status = 'RUNNING';
    return Response.json({ status: 'RUNNING', selfLink: operationUrl });
  };
  const adapter = createGcpHostAdapter({ fetchFn: fakeGoogle, settleTimeoutMs: 1000, settlePollMs: 1 });
  const tenant = { slug: 'gcptenant0001', serverUrl: 'http://10.0.0.2:8080', linkSecret: { kind: 'file', path: '/unused' } as const, watcherHome: '/unused', awakeHoursPerMonth: null, host: TEST_GCP_HOST, owner: null };
  const reported: string[] = [];

  await adapter.wake(tenant, { onColdStart: () => reported.push('cold start'), onStartedOn: (machineType) => reported.push(`started on ${machineType}`) });

  assert.deepEqual(calls, ['resume', 'stop', 'start', 'setMachineType zones/us-central1-a/machineTypes/t2d-standard-2', 'start', 'setMachineType zones/us-central1-a/machineTypes/n2-standard-2', 'start']);
  assert.deepEqual(reported, ['cold start', 'started on n2-standard-2']);
  assert.equal(instance.status, 'RUNNING');

  instance.status = 'SUSPENDED';
  resumeErrorCode = 'QUOTA_EXCEEDED';
  calls.length = 0;
  await assert.rejects(adapter.wake(tenant), /resume of instance tenant-vm failed: QUOTA_EXCEEDED/);
  assert.deepEqual(calls, ['resume']);
});

test('a server starts one local doorman found by its port file, replaces it when Glimmervoid changes version, and hears the doorman stop through its lock once its Glimmervoid home is moved to the Trash', async (t) => {
  const glimmervoidHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-local-doorman-'));
  const trashedHome = `${glimmervoidHome}-trashed`;
  const stateDir = path.join(glimmervoidHome, 'doorman', '4999');
  const tablePath = path.join(stateDir, 'tenants.json');
  t.after(async () => {
    await fsp.rm(tablePath, { force: true });
    await eventually(async () => await localDoormanUrl(glimmervoidHome, 4999) === null ? true : undefined, 20_000).catch(() => {});
    await fsp.rm(glimmervoidHome, { recursive: true, force: true });
    await fsp.rm(trashedHome, { recursive: true, force: true });
  });
  await fsp.mkdir(path.join(glimmervoidHome, 'watcher'));
  await fsp.writeFile(path.join(glimmervoidHome, 'watcher', 'probe-set.json'), '{}');
  const ensureAt = (version: string) => ensureDoorman({ glimmervoidHome, localPort: 4999, bindHost: '127.0.0.1', remoteListenerPort: 4998, version });
  const answeringUrl = async () => {
    const doormanUrl = await localDoormanUrl(glimmervoidHome, 4999);
    if (doormanUrl === null) return undefined;
    return fetch(new URL(HEALTH_PATH, doormanUrl)).then(() => doormanUrl, () => undefined);
  };
  const listeningLineCount = async () => (await fsp.readFile(path.join(stateDir, 'doorman.log'), 'utf8').catch(() => '')).split('\n').filter((line) => line.includes('[doorman] listening on')).length;

  await ensureAt('1.0.0');
  const firstUrl = await eventually(answeringUrl, 20_000);
  assert.equal(await fsp.readFile(path.join(stateDir, 'watcher', 'probe-set.json'), 'utf8'), '{}');
  assert.equal(JSON.parse(await fsp.readFile(tablePath, 'utf8')).tenants[0].serverUrl, 'http://127.0.0.1:4998');
  await ensureAt('1.0.0');
  assert.equal(await answeringUrl(), firstUrl);
  assert.equal(await listeningLineCount(), 1);

  await ensureAt('1.0.1');
  const replacementUrl = await eventually(async () => await listeningLineCount() === 2 ? answeringUrl() : undefined, 20_000);
  assert.match(await fsp.readFile(path.join(stateDir, 'doorman.log'), 'utf8'), /tenants\.json is gone, stopping/);

  const replacementStop = whenLocalDoormanStops(glimmervoidHome, 4999);
  assert.ok(replacementStop !== null);
  await fsp.rename(glimmervoidHome, trashedHome);
  await replacementStop;
  await eventually(async () => fetch(new URL(HEALTH_PATH, replacementUrl)).then(() => undefined, () => true), 20_000);
  const trashedLog = await fsp.readFile(path.join(trashedHome, 'doorman', '4999', 'doorman.log'), 'utf8');
  assert.match(trashedLog.slice(trashedLog.lastIndexOf('[doorman] listening on')), /tenants\.json is gone, stopping/);
});

const webhookSecretHeld = { value: 'whsec-test' };

function fakeGithubApp(clock: { nowMs: number }, tokenLifetimesMs: number[], { personalRepositories = [], orgRepositories = ['site', 'glimmervoid'], orgInstallationReaches = orgRepositories }: { personalRepositories?: string[]; orgRepositories?: string[]; orgInstallationReaches?: string[] } = {}) {
  const appKey = { pem: '', publicKey: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey };
  function rotateKey() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    appKey.pem = String(privateKey.export({ type: 'pkcs1', format: 'pem' }));
    appKey.publicKey = publicKey;
  }
  rotateKey();
  const secretName = 'projects/glimmervoid-test/secrets/github-app-private-key';
  const mints: { claims: { iat: number; exp: number; iss: string }; body: { repositories?: string[]; permissions: Record<string, string> }; atMs: number }[] = [];
  const secretReads: string[] = [];
  const user = { isAuthorized: false, issued: 0, liveAccessTokens: new Set<string>(), liveRefreshToken: null as string | null, refreshesWith: [] as string[], deviceFlowEnabled: true, userReads: 0, userReadGate: null as Promise<void> | null, installationReads: 0, isInstallationListFailing: false, installations: [{ id: 4242, account: { login: 'octo-org' } }, { id: 5151, account: { login: 'octo' } }] };
  function issueUserTokens() {
    user.issued += 1;
    const accessToken = `ghu_user${user.issued}`;
    user.liveAccessTokens = new Set([accessToken]);
    user.liveRefreshToken = `ghr_user${user.issued}`;
    return Response.json({ access_token: accessToken, expires_in: 28_800, refresh_token: user.liveRefreshToken, refresh_token_expires_in: 15_897_600, token_type: 'bearer' });
  }
  const appFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.startsWith('http://metadata.google.internal/')) {
      assert.equal(headers.get('metadata-flavor'), 'Google');
      return Response.json({ access_token: 'metadata-token', expires_in: 3599 });
    }
    if (url.startsWith('https://secretmanager.googleapis.com/')) {
      assert.equal(headers.get('authorization'), 'Bearer metadata-token');
      if (url.includes('/secrets/github-app-webhook-secret/')) return Response.json({ name: 'webhook', payload: { data: Buffer.from(`${webhookSecretHeld.value}\n`).toString('base64') } });
      secretReads.push(url);
      return Response.json({ name: `${secretName}/versions/3`, payload: { data: Buffer.from(appKey.pem).toString('base64') } });
    }
    if (url === 'https://github.com/login/device/code') {
      assert.equal(new URLSearchParams(String(init?.body)).get('client_id'), 'Iv23liTestClient');
      if (!user.deviceFlowEnabled) return Response.json({ error: 'device_flow_disabled' }, { status: 400 });
      return Response.json({ device_code: 'device-code-1', user_code: 'WDJB-MJHT', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1 });
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get('client_id'), 'Iv23liTestClient');
      assert.equal(form.get('client_secret'), null, 'device-flow tokens refresh without the client secret');
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') return user.isAuthorized ? issueUserTokens() : Response.json({ error: 'authorization_pending' });
      assert.equal(form.get('grant_type'), 'refresh_token');
      const refreshToken = form.get('refresh_token') ?? '';
      user.refreshesWith.push(refreshToken);
      if (refreshToken !== user.liveRefreshToken) return Response.json({ error: 'bad_refresh_token' });
      return issueUserTokens();
    }
    if (url.startsWith('https://api.github.com/user')) {
      const accessToken = (headers.get('authorization') ?? '').replace('Bearer ', '');
      if (!user.liveAccessTokens.has(accessToken)) return Response.json({ message: 'Bad credentials' }, { status: 401 });
      const pathname = new URL(url).pathname;
      if (pathname === '/user') {
        user.userReads += 1;
        await user.userReadGate;
        return Response.json({ id: 7, login: 'octo' });
      }
      if (pathname === '/user/installations') {
        user.installationReads += 1;
        if (user.isInstallationListFailing) return Response.json({ message: 'Server Error' }, { status: 502 });
        return Response.json({ total_count: user.installations.length, installations: user.installations });
      }
      if (pathname === '/user/installations/4242/repositories') return Response.json({ total_count: orgRepositories.length, repositories: orgRepositories.map((name) => ({ name })) });
      if (pathname === '/user/installations/5151/repositories') return Response.json({ total_count: personalRepositories.length, repositories: personalRepositories.map((name) => ({ name })) });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    if (url.startsWith('https://api.github.com/installation/repositories?')) {
      assert.equal(headers.get('authorization'), 'Bearer ghs_listing');
      return Response.json({ total_count: orgInstallationReaches.length, repositories: orgInstallationReaches.map((name) => ({ name })) });
    }
    const mintedInstallations = personalRepositories.length > 0 ? ['4242', '5151'] : ['4242'];
    const mintedInstallation = /^https:\/\/api\.github\.com\/app\/installations\/(\d+)\/access_tokens$/.exec(url)?.[1] ?? '';
    assert.ok(mintedInstallations.includes(mintedInstallation), 'only an installation the user token reaches with at least one repository is minted');
    const [header, payload, signature] = (headers.get('authorization') ?? '').replace('Bearer ', '').split('.');
    if (!crypto.verify('sha256', Buffer.from(`${header}.${payload}`), appKey.publicKey, Buffer.from(signature, 'base64url'))) return Response.json({ message: 'A JSON web token could not be decoded' }, { status: 401 });
    const mintBody = JSON.parse(String(init?.body));
    mints.push({ claims: JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), body: mintBody, atMs: clock.nowMs });
    if (mintBody.repositories === undefined) return Response.json({ token: 'ghs_listing', expires_at: new Date(clock.nowMs + 60 * 60_000).toISOString() }, { status: 201 });
    if (mintedInstallation === '4242' && mintBody.repositories.some((name: string) => !orgInstallationReaches.includes(name))) return Response.json({ message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' }, { status: 422 });
    const lifetimeMs = tokenLifetimesMs[mints.length - 1] ?? 60 * 60_000;
    return Response.json({ token: mintedInstallation === '5151' ? `ghs_personal${mints.length}` : `ghs_minted${mints.length}`, expires_at: new Date(clock.nowMs + lifetimeMs).toISOString() }, { status: 201 });
  };
  return { appFetch, mints, secretReads, user, rotateKey, githubApp: { clientId: 'Iv23liTestClient', slug: 'glimmervoid-test', privateKeySecret: secretName } };
}

async function signedWatcherCall(doormanPort: number, linkSecret: Buffer, method: 'GET' | 'POST', path: string, nowMs: number): Promise<GithubConnection> {
  const headers = signedHeaders(directionKey(linkSecret, 'server-to-watcher'), { method, path, body: '' }, nowMs);
  const response = await fetch(`http://127.0.0.1:${doormanPort}${path}`, { method, headers, body: method === 'POST' ? '' : undefined });
  assert.equal(response.status, 200);
  return GithubConnectionAnswer.parse(await response.json()).connection;
}

test('a doorman with a GitHub App binds the installation its tenant connected through the device flow, mints a read-only installation token scoped to the repositories the user reaches, probes with it while the server sends no read token, re-mints before the hour ends, hands the awake server that token and the connected user token over the signed link, leaves an operator read token in charge, and stops handing out the user token once the tenant disconnects', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, [10 * 60_000 + 200]);
  const nudgeTakingServer = http.createServer((_request, response) => response.writeHead(204).end());
  const nudgeTakingServerPort = await listenOnLoopback(nudgeTakingServer);
  t.after(() => new Promise((resolve) => nudgeTakingServer.close(resolve)));
  const { linkSecret, tenant } = await doormanTenant(t, 'apptenant000001', `http://127.0.0.1:${nudgeTakingServerPort}`);
  const probeAuthorizations: string[] = [];
  const probeFetch: typeof fetch = async (_input, init) => {
    probeAuthorizations.push(new Headers(init?.headers).get('authorization') ?? '');
    return Response.json({ data: { viewer: { login: 'tenant' } } });
  };
  const doorman = createDoorman({
    table: { tenantDomain: null, githubApp: app.githubApp, tenants: [tenant] },
    probeFetch, githubAppFetch: app.appFetch, now: () => clock.nowMs, log: QUIET_LOG,
  });
  const doormanPort = await doorman.listen(0);
  assert.deepEqual(await signedWatcherCall(doormanPort, linkSecret, 'GET', GITHUB_CONNECTION_PATH, clock.nowMs), { state: 'disconnected' });
  const awaiting = await signedWatcherCall(doormanPort, linkSecret, 'POST', GITHUB_CONNECT_PATH, clock.nowMs);
  assert.deepEqual(awaiting, { state: 'awaiting-code', userCode: 'WDJB-MJHT', verificationUri: 'https://github.com/login/device', expiresAtMs: clock.nowMs + 900_000 });
  app.user.isAuthorized = true;
  const connected = await eventually(async () => {
    const connection = await signedWatcherCall(doormanPort, linkSecret, 'GET', GITHUB_CONNECTION_PATH, clock.nowMs);
    return connection.state === 'connected' ? connection : undefined;
  });
  assert.deepEqual(connected, { state: 'connected', login: 'octo', accounts: ['octo-org'], refreshTokenExpiresAtMs: connected.refreshTokenExpiresAtMs, installUrl: 'https://github.com/apps/glimmervoid-test/installations/new' }, 'an installation where the user reaches no repository is never bound');
  const sealedRecord = await fsp.readFile(path.join(tenant.watcherHome, 'records', 'github-user'));
  assert.ok(!sealedRecord.includes('ghr_user'), 'the refresh token is sealed at rest');
  const linkCredentials: { github: string | null } = { github: null };
  const coveredProbeCounts: number[] = [];
  let githubAppTokenChanges = 0;
  const link = createWatcherLink({
    linkSecret, now: () => clock.nowMs, log: QUIET_LOG,
    credentials: () => ({ github: linkCredentials.github, posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${doormanPort}`, statusCheckMs: 50 }),
    onGithubAppTokenChange: () => { githubAppTokenChanges += 1; },
  });
  link.registerProbeSource({ laneId: 'test-lane', credential: 'github', probes: () => [LIGHT_PROBE], onNudge: () => {}, onCoverageChange: (coveredProbes) => coveredProbeCounts.push(coveredProbes.length), onWatcherProblem: () => {} });
  t.after(async () => {
    link.stop();
    await doorman.close();
  });
  await link.start();

  await eventually(() => (coveredProbeCounts.at(-1) === 1 && link.githubAppTokenFor('octo-org') !== null ? true : undefined));
  assert.deepEqual(await link.githubConnection('read'), connected, 'the server reads the tenant connection over the signed link');
  const serverToken = link.githubAppTokenFor('octo-org');
  assert.match(serverToken ?? '', /^ghs_minted[23]$/, 'the server gets a fresh mint, never the token with ten minutes left');
  assert.equal(githubAppTokenChanges, 1);
  assert.equal(laneAccessConfigOf({}, serverToken).readToken, serverToken, 'lanes read GitHub with the App token when no read token is set');
  assert.match(probeAuthorizations[0] ?? '', /^Bearer ghs_minted\d$/, 'the first probe already carries a minted token');

  await eventually(() => (app.mints.length >= 2 ? true : undefined));

  assert.deepEqual(app.mints[0].body, { repositories: ['glimmervoid', 'site'], permissions: { actions: 'read', checks: 'read', contents: 'read', issues: 'read', metadata: 'read', pull_requests: 'read', statuses: 'read' } });
  for (const mint of app.mints) {
    assert.equal(mint.claims.iss, 'Iv23liTestClient');
    assert.ok(mint.claims.iat <= Math.floor(mint.atMs / 1000) - 60 && mint.claims.exp - mint.claims.iat <= 600, 'the JWT is backdated a minute and lives at most ten');
  }
  assert.deepEqual(app.secretReads, ['https://secretmanager.googleapis.com/v1/projects/glimmervoid-test/secrets/github-app-private-key/versions/current:access'], 'the key is read once and kept');
  assert.ok(app.mints.length > 0, 'every mint so far was signed with the App key');

  clock.nowMs += 61_000;
  linkCredentials.github = 'operator-read-token';
  link.credentialsMayHaveChanged();
  await eventually(() => (probeAuthorizations.at(-1) === 'Bearer operator-read-token' ? true : undefined));
  assert.equal(laneAccessConfigOf({ github: { readToken: 'operator-read-token' } }, link.githubAppTokenFor('octo-org')).readToken, 'operator-read-token');

  assert.equal((await link.githubUserCredential())?.login, 'octo', 'git gets the connected user token while an operator read token is set');
  assert.deepEqual(await link.githubConnection('disconnect'), { state: 'disconnected' });
  clock.nowMs += 60 * 60_000;
  assert.equal(await link.githubUserCredential(), null, 'a disconnected tenant hands git no user token');
});

test('a server linked before its tenant connects GitHub asks for App grants as soon as its doorman nudges that the connection changed, and a reconnect-needed notice comes again after the connection leaves that state', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, []);
  let answerNudge: http.RequestListener = (_request, response) => response.writeHead(503).end();
  const nudgeListener = http.createServer((request, response) => answerNudge(request, response));
  const nudgePort = await listenOnLoopback(nudgeListener);
  t.after(() => new Promise((resolve) => nudgeListener.close(resolve)));
  const { linkSecret, tenant } = await doormanTenant(t, 'lateconnect0001', `http://127.0.0.1:${nudgePort}`);
  const doorman = createDoorman({
    table: { tenantDomain: null, githubApp: app.githubApp, tenants: [tenant] },
    probeFetch: async () => Response.json({ data: { viewer: { login: 'tenant' } } }), githubAppFetch: app.appFetch, now: () => clock.nowMs, log: QUIET_LOG,
  });
  const doormanPort = await doorman.listen(0);
  const linkLines: string[] = [];
  const link = createWatcherLink({
    linkSecret, now: () => clock.nowMs, log: { log: (line: string) => linkLines.push(line), warn: () => {} },
    credentials: () => ({ github: null, posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${doormanPort}`, statusCheckMs: 50 }),
  });
  answerNudge = (request, response) => link.answerNudgeRequest(request, response);
  t.after(async () => {
    link.stop();
    await doorman.close();
  });
  await link.start();
  await eventually(async () => ((await link.githubConnection('read'))?.state === 'disconnected' ? true : undefined));
  assert.equal((await link.githubConnection('connect'))?.state, 'awaiting-code');
  app.user.isAuthorized = true;
  await eventually(() => (link.githubAppTokens().length > 0 ? true : undefined), 5_000);
  assert.equal((await link.githubConnection('read'))?.state, 'connected', 'the grants came from the doorman nudge, before the server read the connection again');
  const stopLinesBefore = linkLines.filter((line) => line.includes('has no GitHub App tokens')).length;
  assert.equal((await link.githubConnection('disconnect'))?.state, 'disconnected');
  await eventually(() => (linkLines.filter((line) => line.includes('has no GitHub App tokens')).length > stopLinesBefore ? true : undefined), 5_000);

  const scriptedConnections: GithubConnection[] = [
    { state: 'reconnect-needed', login: 'octo', reason: 'revoked' },
    { state: 'disconnected' },
    { state: 'reconnect-needed', login: 'octo', reason: 'expired' },
  ];
  const notices: string[] = [];
  const alerts = startGithubConnectionAlerts({ githubConnection: async () => scriptedConnections.shift() ?? null, notify: (_name, _category, message) => notices.push(message), statePath: null, log: QUIET_LOG });
  t.after(() => alerts.stop());
  alerts.check();
  alerts.check();
  await alerts.checked();
  assert.equal(notices.length, 2, 'a second refusal after a disconnect notifies again');
});

test('a GitHub token request the doorman refuses, or answers with no user grant, waits out a growing backoff and any longer Retry-After before the next one, however often callers ask, until a new GitHub connection or a fresh user grant', async (t) => {
  const clock = { nowMs: Date.now() };
  const tokenAnswers: ({ retryAfter: string | null } | GithubTokenAnswer)[] = [{ retryAfter: null }, { retryAfter: '60' }, { retryAfter: null }, { grants: [], user: null }, { grants: [], user: { login: 'octo', token: 'user-token', expiresAtMs: clock.nowMs + 60 * 60_000 } }];
  let tokenRequestCount = 0;
  const connectedAnswer: GithubConnectionAnswer = { connection: { state: 'connected', login: 'octo', accounts: ['octo'], refreshTokenExpiresAtMs: clock.nowMs + 60 * 60_000, installUrl: 'https://github.com/apps/glimmervoid/installations/new' } };
  const doormanStandIn = http.createServer((request, response) => {
    if (request.url === GITHUB_CONNECTION_PATH) return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(connectedAnswer));
    if (request.url !== GITHUB_TOKEN_PATH) return void response.writeHead(404).end();
    tokenRequestCount += 1;
    const tokenAnswer = tokenAnswers.shift();
    if (tokenAnswer !== undefined && 'grants' in tokenAnswer) return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(tokenAnswer));
    response.writeHead(503, tokenAnswer === undefined || tokenAnswer.retryAfter === null ? {} : { 'retry-after': tokenAnswer.retryAfter }).end();
  });
  const doormanPort = await listenOnLoopback(doormanStandIn);
  let resolveLinked = () => {};
  const linked = new Promise<void>((resolve) => { resolveLinked = resolve; });
  const link = createWatcherLink({
    linkSecret: crypto.randomBytes(32), now: () => clock.nowMs, log: QUIET_LOG,
    credentials: () => ({ github: 'operator-read-token', posthog: null }),
    startWatcher: ({ onListening }) => ({ start: () => onListening(`http://127.0.0.1:${doormanPort}`), stop: () => {}, checkNow: () => {} }),
  });
  link.whenLinked(() => resolveLinked());
  t.after(async () => {
    link.stop();
    await new Promise((resolve) => doormanStandIn.close(resolve));
  });
  await link.start();
  await linked;
  const askFiveTimes = async () => {
    for (let ask = 0; ask < 5; ask += 1) assert.equal(await link.githubUserCredential(), null);
  };

  await askFiveTimes();
  assert.equal(tokenRequestCount, 1, 'callers right after a refusal send no new request');
  clock.nowMs += 2_499;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 1, 'the first backoff holds at least 2.5 s');
  clock.nowMs += 2_501;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 2, 'the first backoff ends within its 5 s base');
  clock.nowMs += 59_000;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 2, 'a Retry-After longer than the backoff holds the next request');
  clock.nowMs += 1_000;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 3, 'the request goes out once the Retry-After passes');
  clock.nowMs += 9_999;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 3, 'the third backoff holds at least 10 s');
  clock.nowMs += 10_001;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 4, 'the third backoff ends within 20 s, and an answer with no user grant holds the next request');
  assert.equal((await link.githubConnection('read'))?.state, 'connected');
  assert.equal((await link.githubUserCredential())?.login, 'octo', 'a newly connected account ends the hold');
  await link.githubUserCredential();
  assert.equal(tokenRequestCount, 5, 'a fresh user grant serves later callers with no request');
});

test('a tenant whose GitHub user reaches repositories in two installations gets a read-only grant per installation; a search probe runs once per grant, a repository probe runs only with the grant of its owner, a REST probe waits for the operator read token, and a lane gets only the grant of the owner of the repository it reads', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, [], { personalRepositories: ['dotfiles'] });
  const { linkSecret, tenant } = await doormanTenant(t, 'twoinstalls0001', 'http://127.0.0.1:9');
  const probeRequests: { url: string; authorization: string; body: string }[] = [];
  const probeFetch: typeof fetch = async (input, init) => {
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const body = String(init?.body ?? '');
    probeRequests.push({ url: String(input), authorization, body });
    if (body.includes('octo/dotfiles') && !authorization.startsWith('Bearer ghs_personal')) return Response.json({ data: { r0: null }, errors: [{ type: 'NOT_FOUND' }] });
    return Response.json({ data: { viewer: { login: 'tenant' } } });
  };
  const doorman = createDoorman({
    table: { tenantDomain: null, githubApp: app.githubApp, tenants: [tenant] },
    probeFetch, githubAppFetch: app.appFetch, now: () => clock.nowMs, log: QUIET_LOG,
  });
  const doormanPort = await doorman.listen(0);
  await signedWatcherCall(doormanPort, linkSecret, 'POST', GITHUB_CONNECT_PATH, clock.nowMs);
  app.user.isAuthorized = true;
  await eventually(async () => ((await signedWatcherCall(doormanPort, linkSecret, 'GET', GITHUB_CONNECTION_PATH, clock.nowMs)).state === 'connected' ? true : undefined));
  const ownedProbe: Probe = { ...LIGHT_PROBE, id: 'github:light:1', body: '{"query":"query { r0: repository(owner: \\"octo\\", name: \\"dotfiles\\") { id } } # octo/dotfiles"}', githubOwner: 'octo' };
  const notificationsProbe: Probe = { id: 'github:notifications:0', laneId: 'test-lane', everyMs: 60_000, method: 'GET', url: 'https://api.github.com/notifications', body: null, credential: 'github' };
  const linkLogLines: string[] = [];
  const link = createWatcherLink({
    linkSecret, now: () => clock.nowMs, log: { log: (line: string) => void linkLogLines.push(line), warn: (line: string) => void linkLogLines.push(line) },
    credentials: () => ({ github: null, posthog: null }),
    startWatcher: createRemoteWatcherStarter({ resolveWatcherUrl: async () => `http://127.0.0.1:${doormanPort}`, statusCheckMs: 50 }),
  });
  link.registerProbeSource({ laneId: 'test-lane', credential: 'github', probes: () => [LIGHT_PROBE, ownedProbe, notificationsProbe], onNudge: () => {}, onCoverageChange: () => {}, onWatcherProblem: () => {} });
  t.after(async () => {
    link.stop();
    await doorman.close();
  });
  await link.start();

  const grants = { tokenFor: link.githubAppTokenFor, tokens: link.githubAppTokens, hasAny: link.hasGithubAppGrants };
  await eventually(() => (link.githubAppTokenFor('octo') !== null && link.githubAppTokenFor('octo-org') !== null ? true : undefined));
  assert.match(link.githubAppTokenFor('OCTO-ORG') ?? '', /^ghs_minted\d$/, 'an owner matches its grant case-insensitively');
  assert.match(link.githubAppTokenFor('octo') ?? '', /^ghs_personal\d$/);
  assert.equal(link.githubAppTokenFor('someone-else'), null);
  assert.equal(link.githubAppTokenFor(null), null);
  assert.equal(laneAccessConfigFor({}, grants, 'octo/dotfiles').readToken, link.githubAppTokenFor('octo'), 'a lane reads with the grant of its repository owner');
  assert.equal(laneAccessConfigFor({}, grants, 'someone-else/repo').readToken, null, 'a lane never borrows an unrelated account grant');
  assert.equal(laneAccessConfigFor({}, grants, null).readToken, null, 'a lane with no repository gets no App grant');
  assert.deepEqual(app.mints.map((mint) => mint.body.repositories).toSorted(), [['dotfiles'], ['glimmervoid', 'site']], 'each grant is scoped to the repositories the user reaches in that installation');

  const searchAuthorizations = await eventually(() => {
    const authorizations = new Set(probeRequests.filter((request) => request.body === LIGHT_PROBE.body).map((request) => request.authorization.replace(/\d+$/, '')));
    return authorizations.size === 2 ? authorizations : undefined;
  });
  assert.deepEqual([...searchAuthorizations].toSorted(), ['Bearer ghs_minted', 'Bearer ghs_personal'], 'a probe with no owner runs once per grant');
  await eventually(() => (probeRequests.some((request) => request.body === ownedProbe.body) ? true : undefined));
  assert.deepEqual([...new Set(probeRequests.filter((request) => request.body === ownedProbe.body).map((request) => request.authorization.replace(/\d+$/, '')))], ['Bearer ghs_personal'], 'a repository probe runs only with the grant of its owner, so another installation never answers it NOT_FOUND');
  assert.equal(probeRequests.filter((request) => request.url.endsWith('/notifications')).length, 0, 'an App grant never reads notifications');
  assert.deepEqual(linkLogLines.filter((line) => line.includes('github:notifications:0')), ['[watcher] github:notifications:0 is not watched: a GitHub App grant reads only GraphQL'], 'the REST probe is left out of the probe set with one line, never reported failing each cycle');
});

test('a tenant record read that fails answers the server as a failed mint and retries, never as a tenant with no GitHub installation, and a rotated App key is reread the moment GitHub refuses the old one', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, [45 * 60_000, 45 * 60_000]);
  const { linkSecret, tenant } = await doormanTenant(t, 'flakytenant0001', 'http://127.0.0.1:9');
  const fileStore = createFileTenantRecordStore({ watcherHomeFor: () => tenant.watcherHome });
  const storeHealth = { isReadFailing: false };
  const doorman = createDoorman({
    table: { tenantDomain: null, githubApp: app.githubApp, tenants: [tenant] },
    recordStore: {
      read: async (slug, recordName) => {
        if (storeHealth.isReadFailing) throw new Error('storage.googleapis.com answered 503');
        return fileStore.read(slug, recordName);
      },
      write: fileStore.write,
    },
    githubAppFetch: app.appFetch, now: () => clock.nowMs, log: QUIET_LOG,
  });
  t.after(() => doorman.close());
  const doormanPort = await doorman.listen(0);
  await signedWatcherCall(doormanPort, linkSecret, 'POST', GITHUB_CONNECT_PATH, clock.nowMs);
  app.user.isAuthorized = true;
  await eventually(async () => ((await signedWatcherCall(doormanPort, linkSecret, 'GET', GITHUB_CONNECTION_PATH, clock.nowMs)).state === 'connected' ? true : undefined));
  const askForToken = () => fetch(`http://127.0.0.1:${doormanPort}${GITHUB_TOKEN_PATH}`, { method: 'POST', headers: signedHeaders(directionKey(linkSecret, 'server-to-watcher'), { method: 'POST', path: GITHUB_TOKEN_PATH, body: '' }, clock.nowMs), body: '' });

  storeHealth.isReadFailing = true;
  assert.equal((await askForToken()).status, 503, 'an unreadable record is a failed mint the server retries soon');

  storeHealth.isReadFailing = false;
  clock.nowMs += 10 * 60_000;
  const answer = await askForToken();
  assert.equal(answer.status, 200);
  assert.match(GithubTokenAnswer.parse(await answer.json()).grants[0]?.token ?? '', /^ghs_minted\d$/);

  const mintsBeforeRotation = app.mints.length;
  app.rotateKey();
  clock.nowMs += 6 * 60_000;
  const afterRotation = await askForToken();
  assert.equal(afterRotation.status, 200);
  assert.equal(app.mints.length, mintsBeforeRotation + 1, 'a 401 on the old key rereads the key and mints at once');
  assert.equal(GithubTokenAnswer.parse(await afterRotation.json()).grants[0]?.token, `ghs_minted${app.mints.length}`);
  assert.equal(app.secretReads.length, 2, 'the key is reread once, on the refusal');
});

test('a doorman stops minting for an installation the moment a signed GitHub webhook says it changed, refuses a forged or replayed delivery without rereading anything, answers 503 to one it could not act on so its redelivery acts, rereads a rotated secret, rereads the installations hourly as backstop, and marks the connection revoked on an authorization webhook', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, []);
  const { linkSecret, tenant } = await doormanTenant(t, 'hookedtenant0001', 'http://127.0.0.1:9');
  const doorman = createDoorman({ table: { tenantDomain: 'tenants.example', githubApp: app.githubApp, tenants: [tenant] }, githubAppFetch: app.appFetch, now: () => clock.nowMs, log: QUIET_LOG });
  t.after(() => doorman.close());
  const doormanPort = await doorman.listen(0);
  const tenantHost = 'hookedtenant0001.tenants.example';
  const signedCall = async (method: 'GET' | 'POST', callPath: string) => requestThroughDoorman(doormanPort, { host: tenantHost, method, path: callPath, headers: signedHeaders(directionKey(linkSecret, 'server-to-watcher'), { method, path: callPath, body: '' }, clock.nowMs), body: '' });
  const connectionState = async () => GithubConnectionAnswer.parse(JSON.parse((await signedCall('GET', GITHUB_CONNECTION_PATH)).body)).connection.state;
  const grantedAccounts = async () => GithubTokenAnswer.parse(JSON.parse((await signedCall('POST', GITHUB_TOKEN_PATH)).body)).grants.map((grant) => grant.accountLogin);
  const deliver = (eventName: string, payload: object, { deliveryId = crypto.randomUUID(), secret = webhookSecretHeld.value } = {}) => {
    const body = JSON.stringify(payload);
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    return requestThroughDoorman(doormanPort, { host: 'hooks.tenants.example', method: 'POST', path: '/github', headers: { 'content-type': 'application/json', 'x-github-event': eventName, 'x-github-delivery': deliveryId, 'x-hub-signature-256': signature }, body });
  };

  await signedCall('POST', GITHUB_CONNECT_PATH);
  app.user.isAuthorized = true;
  await eventually(async () => (await connectionState() === 'connected' ? true : undefined));
  assert.deepEqual(await grantedAccounts(), ['octo-org']);

  app.user.installations = [{ id: 5151, account: { login: 'octo' } }];
  const readsBeforeHooks = app.user.installationReads;
  assert.equal((await deliver('installation', { action: 'deleted', installation: { id: 4242 }, sender: { id: 99 } }, { secret: 'not-the-secret' })).status, 401);
  assert.equal(app.user.installationReads, readsBeforeHooks, 'a forged delivery rereads nothing');
  const deliveryId = crypto.randomUUID();
  assert.equal((await deliver('installation', { action: 'deleted', installation: { id: 4242 }, sender: { id: 99 } }, { deliveryId })).status, 204);
  assert.equal(app.user.installationReads, readsBeforeHooks + 1, 'the delivery rereads the installations through the tenant\'s own user token before it is answered');
  assert.deepEqual(await grantedAccounts(), [], 'the removed installation gets no token, without waiting out a cache');
  assert.equal((await deliver('installation', { action: 'deleted', installation: { id: 4242 }, sender: { id: 99 } }, { deliveryId })).status, 204);
  assert.equal(app.user.installationReads, readsBeforeHooks + 1, 'a replayed delivery acts on nothing');

  app.user.installations = [{ id: 4242, account: { login: 'octo-org' } }];
  clock.nowMs += 61 * 60_000;
  assert.deepEqual(await grantedAccounts(), ['octo-org'], 'a lost webhook is caught by the hourly reread of the installations');

  const failingReads = app.user.installationReads;
  app.user.isInstallationListFailing = true;
  const failedDeliveryId = crypto.randomUUID();
  assert.equal((await deliver('installation_repositories', { action: 'removed', installation: { id: 4242 }, sender: { id: 99 } }, { deliveryId: failedDeliveryId })).status, 503, 'a delivery the doorman could not act on is not answered as handled');
  assert.ok(app.user.installationReads > failingReads);
  app.user.isInstallationListFailing = false;
  app.user.installations = [];
  assert.equal((await deliver('installation_repositories', { action: 'removed', installation: { id: 4242 }, sender: { id: 99 } }, { deliveryId: failedDeliveryId })).status, 204, 'GitHub\'s redelivery of it is acted on, not taken for a replay');
  assert.deepEqual(await grantedAccounts(), []);

  const rotatedFrom = webhookSecretHeld.value;
  webhookSecretHeld.value = 'whsec-rotated';
  clock.nowMs += 61_000;
  t.after(() => {
    webhookSecretHeld.value = rotatedFrom;
  });
  assert.equal((await deliver('github_app_authorization', { action: 'revoked', sender: { id: 7 } })).status, 204, 'a rotated webhook secret is reread when a delivery fails against the kept one');
  assert.equal(await connectionState(), 'reconnect-needed');
});

test('a stored repository the installation no longer reaches is dropped from the mint and named in the doorman log, so the tenant still gets its token', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, [], { orgRepositories: ['site', 'glimmervoid', 'renamed-away'], orgInstallationReaches: ['site', 'glimmervoid'] });
  const { linkSecret, tenant } = await doormanTenant(t, 'staletenant0001', 'http://127.0.0.1:9');
  const warnLines: string[] = [];
  const doorman = createDoorman({
    table: { tenantDomain: null, githubApp: app.githubApp, tenants: [tenant] },
    githubAppFetch: app.appFetch, now: () => clock.nowMs, log: { log: () => {}, warn: (line: string) => warnLines.push(line) },
  });
  t.after(() => doorman.close());
  const doormanPort = await doorman.listen(0);
  await signedWatcherCall(doormanPort, linkSecret, 'POST', GITHUB_CONNECT_PATH, clock.nowMs);
  app.user.isAuthorized = true;
  await eventually(async () => ((await signedWatcherCall(doormanPort, linkSecret, 'GET', GITHUB_CONNECTION_PATH, clock.nowMs)).state === 'connected' ? true : undefined));

  const answer = await fetch(`http://127.0.0.1:${doormanPort}${GITHUB_TOKEN_PATH}`, { method: 'POST', headers: signedHeaders(directionKey(linkSecret, 'server-to-watcher'), { method: 'POST', path: GITHUB_TOKEN_PATH, body: '' }, clock.nowMs), body: '' });
  assert.equal(answer.status, 200);
  assert.match(GithubTokenAnswer.parse(await answer.json()).grants[0]?.token ?? '', /^ghs_minted\d$/);
  assert.deepEqual(app.mints.map((mint) => mint.body.repositories ?? null), [['glimmervoid', 'renamed-away', 'site'], null, ['glimmervoid', 'site']]);
  assert.deepEqual(app.mints[1].body.permissions, { metadata: 'read' }, 'the listing token reads metadata only');
  assert.deepEqual(warnLines.filter((line) => line.startsWith('[doorman]')), ['[doorman] kind=github-token-repos-dropped tenant staletenant0001 GitHub installation 4242 (octo-org) no longer reaches renamed-away; minted for the other 2 repositories']);
});

test('only one refresh of a tenant GitHub user token runs at a time, a doorman restart refreshes from the newest stored refresh token, the server notifies once two weeks before the connection ends and once when a refused refresh asks for a reconnect, a disconnect outlasts a sign-in still finishing, and a disabled device flow reads as unavailable', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp(clock, []);
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-github-user-'));
  t.after(() => fsp.rm(watcherHome, { recursive: true, force: true }));
  const store = createFileTenantRecordStore({ watcherHomeFor: (slug) => (slug === 'usertenant00001' ? watcherHome : null) });
  const sealKey = credentialStoreKey(crypto.randomBytes(32));
  const changes: string[] = [];
  const logLines: string[] = [];
  const recordingLog = { log: (line: string) => logLines.push(line), warn: (line: string) => logLines.push(line) };
  const openLink = () => createGithubUserLink({ slug: 'usertenant00001', app: () => app.githubApp, store, sealKey, fetchFn: app.appFetch, now: () => clock.nowMs, log: recordingLog, onChange: () => changes.push('changed') });
  const firstDoorman = openLink();
  t.after(() => firstDoorman.stop());

  app.user.isAuthorized = true;
  assert.equal((await firstDoorman.connect()).state, 'awaiting-code');
  await eventually(async () => ((await firstDoorman.connection()).state === 'connected' ? true : undefined));
  assert.deepEqual(await firstDoorman.bindings(), [{ installationId: 4242, accountLogin: 'octo-org', repositories: ['glimmervoid', 'site'] }]);

  clock.nowMs += 9 * 60 * 60_000;
  const [firstGrant, secondGrant] = await Promise.all([firstDoorman.userAccessGrant(), firstDoorman.userAccessGrant()]);
  assert.deepEqual(app.user.refreshesWith, ['ghr_user1'], 'two callers share one refresh');
  assert.equal(firstGrant?.token, 'ghu_user2');
  assert.equal(secondGrant?.token, 'ghu_user2');
  assert.equal(firstGrant?.login, 'octo');

  clock.nowMs += 9 * 60 * 60_000;
  const restartedDoorman = openLink();
  t.after(() => restartedDoorman.stop());
  const [stoppingGrant, restartedGrant] = await Promise.all([firstDoorman.userAccessGrant(), restartedDoorman.userAccessGrant()]);
  firstDoorman.stop();
  assert.equal(stoppingGrant?.token, 'ghu_user3');
  assert.equal(restartedGrant?.token, 'ghu_user4');
  assert.deepEqual(app.user.refreshesWith, ['ghr_user1', 'ghr_user2', 'ghr_user3'], 'a restarted doorman never reuses a refresh token its predecessor is spending');

  const connectionNotices: string[] = [];
  const connectionAlerts = startGithubConnectionAlerts({
    githubConnection: () => restartedDoorman.connection(),
    notify: (_name, _category, message) => connectionNotices.push(message),
    statePath: path.join(watcherHome, 'github-connection-alerts.json'),
    now: () => clock.nowMs,
    log: QUIET_LOG,
  });
  t.after(() => connectionAlerts.stop());
  await connectionAlerts.checked();
  assert.deepEqual(connectionNotices, [], 'a connection months from its end notifies nothing');
  clock.nowMs += 171 * 24 * 60 * 60_000;
  connectionAlerts.check();
  connectionAlerts.check();
  await connectionAlerts.checked();
  assert.equal(connectionNotices.length, 1);
  assert.match(connectionNotices[0] ?? '', /^The GitHub connection for octo ends on \d{4}-\d{2}-\d{2}\./);

  app.user.liveRefreshToken = null;
  clock.nowMs += 9 * 60 * 60_000;
  assert.equal(await restartedDoorman.userAccessGrant(), null);
  assert.deepEqual(await restartedDoorman.connection(), { state: 'reconnect-needed', login: 'octo', reason: 'revoked' });
  connectionAlerts.check();
  connectionAlerts.check();
  await connectionAlerts.checked();
  assert.equal(connectionNotices.length, 2, 'a refused refresh notifies once');
  assert.match(connectionNotices[1] ?? '', /^The GitHub connection for octo was refused by GitHub/);
  assert.deepEqual(await restartedDoorman.bindings(), [], 'a connection waiting for a reconnect binds nothing');
  assert.ok(changes.length > 0);

  assert.deepEqual(await restartedDoorman.disconnect(), { state: 'disconnected' });
  let releaseUserRead = () => {};
  app.user.userReadGate = new Promise((resolve) => {
    releaseUserRead = resolve;
  });
  const userReadsBefore = app.user.userReads;
  assert.equal((await restartedDoorman.connect()).state, 'awaiting-code');
  await eventually(() => (app.user.userReads > userReadsBefore ? true : undefined));
  assert.deepEqual(await restartedDoorman.disconnect(), { state: 'disconnected' });
  releaseUserRead();
  await eventually(() => (logLines.some((line) => line.includes('sign-in finished after a disconnect')) ? true : undefined));
  assert.deepEqual(await restartedDoorman.connection(), { state: 'disconnected' }, 'a sign-in that finishes after a disconnect binds nothing');
  assert.deepEqual(await restartedDoorman.bindings(), []);
  app.user.userReadGate = null;

  app.user.deviceFlowEnabled = false;
  assert.deepEqual(await restartedDoorman.connect(), { state: 'unavailable', reason: 'device-flow-off' });
});
