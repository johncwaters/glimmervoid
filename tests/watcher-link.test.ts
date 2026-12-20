import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { credentialStoreKey, directionKey, signedHeaders } from '../cloud/link/core/link-signing-core.ts';
import { createDoorman } from '../cloud/doorman/doorman.ts';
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
import { startIdleRestart } from '../server/idle-restart-wiring.ts';
import { startGithubConnectionAlerts } from '../server/github-connection-alerts.ts';
import { OFFICIAL_GITHUB_APP } from '../shared/contracts/doorman.ts';
import { GITHUB_CONNECTION_PATH, GITHUB_TOKEN_PATH, githubApiOrigin, HEALTH_PATH, NUDGES_PATH, Probe as ProbeSchema, STATUS_PATH } from '../shared/contracts/watcher-link.ts';
import type { GithubConnection, GithubConnectionAnswer, GithubTokenAnswer, Nudge, Probe } from '../shared/contracts/watcher-link.ts';

const QUIET_LOG = { log: () => {}, warn: () => {} };
const DISCONNECTED = async (): Promise<GithubConnection> => ({ state: 'disconnected' });
const NO_GITHUB_CONNECTION = { githubToken: async () => ({ user: null }), githubConnection: { connect: DISCONNECTED, connection: DISCONNECTED, disconnect: DISCONNECTED } };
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
    telemetry: { capture: (event, properties) => capturedEvents.push({ event, properties }) > 0 },
    credentials: () => ({ github: linkCredentials.github, posthog: { host: 'https://us.posthog.com', apiKey: 'posthog-read-key' } }),
    startWatcher: ({ onListening }) => {
      const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
      const sender = createNudgeSender({ serverUrl, signingKey: directionKey(linkSecret, 'watcher-to-server'), now, log: QUIET_LOG });
      const runner = createProbeRunner({ home, nudges: sender, fetchFn: githubFetch, now, log: QUIET_LOG });
      const listener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), ...NO_GITHUB_CONNECTION, now, log: QUIET_LOG });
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
    ['watcher_probe_failing', { lane: 'other', failure_kind: 'unauthorized' }],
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
  assert.deepEqual(capturedEvents.map(({ properties }) => properties), [
    { lane: 'other', failure_kind: 'unauthorized' },
    { lane: 'other', failure_kind: 'graphql_error' },
  ]);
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

test('a server rechecks its watcher at once when its local doorman stops or when it wakes from a sleep longer than 30 s, instead of waiting out the status timer, and a steady tick never does', async (t) => {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-host-wake-'));
  const linkSecret = crypto.randomBytes(32);
  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: 'http://127.0.0.1:9', signingKey: directionKey(linkSecret, 'watcher-to-server'), log: QUIET_LOG });
  const runner = createProbeRunner({ home, nudges: sender, log: QUIET_LOG });
  const watcherListener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), ...NO_GITHUB_CONNECTION, log: QUIET_LOG });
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
  let wakeCount = 0;
  const idleRestart = startIdleRestart({
    liveSessions: () => [],
    openDashboardCount: () => 1,
    restartOntoReadyUpdate: () => false,
    onHostWoke: () => {
      wakeCount += 1;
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
    assert.equal(wakeCount, 0);
    assert.equal(statusCheckCount, 2);

    clock.nowMs += 15_000 + 3 * 60 * 60_000;
    t.mock.timers.tick(15_000);
    await eventually(() => statusCheckCount === 3 ? true : undefined);
  } finally {
    idleRestart.stop();
    t.mock.timers.reset();
  }
  assert.equal(wakeCount, 1);
});

test('after a host wake whose network stays dark for a while, the watcher link comes back within one short retry of the network returning', async (t) => {
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wake-relink-'));
  const linkSecret = crypto.randomBytes(32);
  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: 'http://127.0.0.1:9', signingKey: directionKey(linkSecret, 'watcher-to-server'), log: QUIET_LOG });
  const githubFetch: typeof fetch = async () => new Response('{"data":{"viewer":{"login":"awake"}}}', { status: 200, headers: { 'content-type': 'application/json' } });
  const runner = createProbeRunner({ home, nudges: sender, fetchFn: githubFetch, log: QUIET_LOG });
  const watcherListener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), ...NO_GITHUB_CONNECTION, log: QUIET_LOG });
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
  const network = { isWatcherReachable: true, isServerAnswering: true, refusedNudgeCount: 0 };
  const partitionableFetch: typeof fetch = (input, init) => network.isWatcherReachable ? fetch(input, init) : Promise.reject(new TypeError('fetch failed'));

  let link: ReturnType<typeof createWatcherLink> | null = null;
  const serverListener = http.createServer((request, response) => {
    if (network.isServerAnswering) return link?.answerNudgeRequest(request, response);
    network.refusedNudgeCount += 1;
    response.writeHead(502).end();
  });
  await new Promise<void>((resolve) => serverListener.listen(0, '127.0.0.1', resolve));
  const serverAddress = serverListener.address();
  assert.ok(serverAddress !== null && typeof serverAddress === 'object');

  const home = createWatcherHome({ files: watcherFilesInFolder(watcherHome), credentialKey: credentialStoreKey(linkSecret), log: QUIET_LOG });
  const sender = createNudgeSender({ serverUrl: `http://127.0.0.1:${serverAddress.port}`, signingKey: directionKey(linkSecret, 'watcher-to-server'), now, log: QUIET_LOG });
  const runner = createProbeRunner({ home, nudges: sender, fetchFn: githubFetch, now, log: QUIET_LOG });
  const watcherListener = createWatcherListener({ runner, signingKey: directionKey(linkSecret, 'server-to-watcher'), ...NO_GITHUB_CONNECTION, now, log: QUIET_LOG });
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

  network.isServerAnswering = false;
  github.body = '{"data":{"viewer":{"login":"third"}}}';
  clock.nowMs += 61_000;
  await runner.applyCredentials({ github: 'read-token', posthog: null });
  await eventually(() => network.refusedNudgeCount >= 1 ? true : undefined);
  clock.nowMs += 1_000;
  await eventually(() => coveredProbeCounts.at(-1) === 0 ? true : undefined);
  network.isServerAnswering = true;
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

async function doormanTenant(t: test.TestContext, slug: string, serverUrl: string) {
  const tenantHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-doorman-'));
  t.after(() => fsp.rm(tenantHome, { recursive: true, force: true }));
  const linkSecret = crypto.randomBytes(32);
  const linkSecretPath = path.join(tenantHome, 'watcher-link.key');
  await fsp.writeFile(linkSecretPath, `${linkSecret.toString('hex')}\n`, { mode: 0o600 });
  return { linkSecret, linkSecretPath, tenant: { slug, serverUrl, linkSecretPath, watcherHome: path.join(tenantHome, 'watcher') } };
}

test('a doorman waits for its server key, keeps the same key when the server moves it, serves the watcher only under that key, and answers nothing else', async (t) => {
  const { linkSecret, linkSecretPath, tenant } = await doormanTenant(t, 'localtenant00001', 'http://127.0.0.1:9');
  const linkSecretText = await fsp.readFile(linkSecretPath, 'utf8');
  await fsp.rm(linkSecretPath);
  const doorman = createDoorman({ table: { githubApp: OFFICIAL_GITHUB_APP, tenant }, log: QUIET_LOG });
  t.after(() => doorman.close());
  const doormanPort = await doorman.listen(0);
  const statusOf = async (requestPath: string, headers: Record<string, string> = {}) => (await fetch(`http://127.0.0.1:${doormanPort}${requestPath}`, { headers })).status;
  const signedStatusUnder = (key: Buffer) => statusOf(STATUS_PATH, signedHeaders(directionKey(key, 'server-to-watcher'), { method: 'GET', path: STATUS_PATH, body: '' }, Date.now()));

  assert.equal(await statusOf(HEALTH_PATH), 503);
  await fsp.writeFile(linkSecretPath, linkSecretText, { mode: 0o600 });
  const movedLinkSecret = loadOrCreateLinkSecret(path.join(path.dirname(linkSecretPath), 'secrets', 'watcher-link.key'), linkSecretPath);
  assert.deepEqual(movedLinkSecret, linkSecret, 'the server keeps its key when it moves it into the secrets folder');
  await fsp.writeFile(linkSecretPath, linkSecretText, { mode: 0o600 });
  assert.equal(await statusOf(HEALTH_PATH), 200);
  assert.equal(await signedStatusUnder(linkSecret), 200);
  assert.equal(await signedStatusUnder(crypto.randomBytes(32)), 401);
  assert.deepEqual([await statusOf('/'), await statusOf(NUDGES_PATH)], [404, 404]);
});

test('a server starts one local doorman found by its port file, replaces it when Glimmervoid changes version, retires the doormen of stopped servers on other ports, and hears the doorman stop through its lock once its Glimmervoid home is moved to the Trash', async (t) => {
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
  assert.equal(JSON.parse(await fsp.readFile(tablePath, 'utf8')).tenant.serverUrl, 'http://127.0.0.1:4998');
  await ensureAt('1.0.0');
  assert.equal(await answeringUrl(), firstUrl);
  assert.equal(await listeningLineCount(), 1);

  const { tenant } = JSON.parse(await fsp.readFile(tablePath, 'utf8'));
  const stoppedServerTables = [
    { port: '4997', table: { githubApp: OFFICIAL_GITHUB_APP, tenant } },
    { port: '4996', table: { tenantDomain: null, tenants: [{ slug: tenant.slug, serverUrl: tenant.serverUrl, linkSecret: { kind: 'file', path: tenant.linkSecretPath }, watcherHome: tenant.watcherHome, awakeHoursPerMonth: null }] } },
  ];
  for (const { port, table } of stoppedServerTables) {
    await fsp.mkdir(path.join(glimmervoidHome, 'doorman', port));
    await fsp.writeFile(path.join(glimmervoidHome, 'doorman', port, 'tenants.json'), JSON.stringify(table));
  }
  await ensureAt('1.0.1');
  for (const { port } of stoppedServerTables) await assert.rejects(fsp.access(path.join(glimmervoidHome, 'doorman', port, 'tenants.json')), `the doorman of the stopped server on ${port} is retired`);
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

function fakeGithubApp() {
  const user = { isAuthorized: false, issued: 0, liveAccessTokens: new Set<string>(), liveRefreshToken: null as string | null, refreshesWith: [] as string[], deviceFlowEnabled: true, userReads: 0, userReadGate: null as Promise<void> | null };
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
      if (pathname === '/user/installations') return Response.json({ total_count: 2, installations: [{ id: 4242, account: { login: 'octo-org' } }, { id: 5151, account: { login: 'octo' } }] });
      if (pathname === '/user/installations/4242/repositories') return Response.json({ total_count: 2, repositories: [{ name: 'site' }, { name: 'glimmervoid' }] });
      if (pathname === '/user/installations/5151/repositories') return Response.json({ total_count: 0, repositories: [] });
    }
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
  return { appFetch, user, githubApp: { clientId: 'Iv23liTestClient', slug: 'glimmervoid-test' } };
}

test('a server linked before its tenant connects GitHub asks for the user token again as soon as its doorman nudges that the connection changed, and a reconnect-needed notice comes again after the connection leaves that state', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp();
  let answerNudge: http.RequestListener = (_request, response) => response.writeHead(503).end();
  const nudgeListener = http.createServer((request, response) => answerNudge(request, response));
  const nudgePort = await listenOnLoopback(nudgeListener);
  t.after(() => new Promise((resolve) => nudgeListener.close(resolve)));
  const { linkSecret, tenant } = await doormanTenant(t, 'lateconnect0001', `http://127.0.0.1:${nudgePort}`);
  const doorman = createDoorman({
    table: { githubApp: app.githubApp, tenant },
    githubFetch: app.appFetch, now: () => clock.nowMs, log: QUIET_LOG,
  });
  const doormanPort = await doorman.listen(0);
  let connectionChangeCount = 0;
  const link = createWatcherLink({
    linkSecret, now: () => clock.nowMs, log: QUIET_LOG,
    onGithubConnectionChange: () => { connectionChangeCount += 1; },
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
  await eventually(() => (connectionChangeCount > 0 ? true : undefined), 5_000);
  assert.equal((await link.githubUserCredential())?.login, 'octo', 'the doorman nudge ended the hold, before the server read the connection again');
  const connected = await link.githubConnection('read');
  assert.ok(connected?.state === 'connected');
  assert.deepEqual([connected.login, connected.accounts], ['octo', ['octo-org']], 'an installation where the user reaches no repository is never listed');
  const sealedRecord = await fsp.readFile(path.join(tenant.watcherHome, 'records', 'github-user'));
  assert.ok(!sealedRecord.includes('ghr_user'), 'the refresh token is sealed at rest');
  assert.equal((await link.githubConnection('disconnect'))?.state, 'disconnected');
  assert.equal(await link.githubUserCredential(), null, 'a disconnected server hands git no user token');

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

test('a GitHub token request the doorman refuses, or answers with no user grant, waits out a growing backoff before the next one, however often callers ask, until a new GitHub connection or a fresh user grant', async (t) => {
  const clock = { nowMs: Date.now() };
  const tokenAnswers: ('refused' | GithubTokenAnswer)[] = ['refused', 'refused', 'refused', { user: null }, { user: { login: 'octo', token: 'user-token', expiresAtMs: clock.nowMs + 60 * 60_000 } }];
  let tokenRequestCount = 0;
  const connectedAnswer: GithubConnectionAnswer = { connection: { state: 'connected', login: 'octo', accounts: ['octo'], refreshTokenExpiresAtMs: clock.nowMs + 60 * 60_000, installUrl: 'https://github.com/apps/glimmervoid/installations/new' } };
  const doormanStandIn = http.createServer((request, response) => {
    if (request.url === GITHUB_CONNECTION_PATH) return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(connectedAnswer));
    if (request.url !== GITHUB_TOKEN_PATH) return void response.writeHead(404).end();
    tokenRequestCount += 1;
    const tokenAnswer = tokenAnswers.shift();
    if (tokenAnswer === undefined || tokenAnswer === 'refused') return void response.writeHead(503).end();
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(tokenAnswer));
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
  clock.nowMs += 4_999;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 2, 'the second backoff holds at least 5 s');
  clock.nowMs += 5_001;
  await askFiveTimes();
  assert.equal(tokenRequestCount, 3, 'the second backoff ends within 10 s');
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

test('only one refresh of a tenant GitHub user token runs at a time, a doorman restart refreshes from the newest stored refresh token, the server notifies once two weeks before the connection ends and once when a refused refresh asks for a reconnect, a disconnect outlasts a sign-in still finishing, and a disabled device flow reads as unavailable', async (t) => {
  const clock = { nowMs: Date.now() };
  const app = fakeGithubApp();
  const watcherHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-github-user-'));
  t.after(() => fsp.rm(watcherHome, { recursive: true, force: true }));
  const store = createFileTenantRecordStore({ watcherHomeFor: (slug) => (slug === 'usertenant00001' ? watcherHome : null) });
  const sealKey = credentialStoreKey(crypto.randomBytes(32));
  const changes: string[] = [];
  const logLines: string[] = [];
  const recordingLog = { log: (line: string) => logLines.push(line), warn: (line: string) => logLines.push(line) };
  const openLink = () => createGithubUserLink({ slug: 'usertenant00001', app: app.githubApp, store, sealKey, fetchFn: app.appFetch, now: () => clock.nowMs, log: recordingLog, onChange: () => changes.push('changed') });
  const firstDoorman = openLink();
  t.after(() => firstDoorman.stop());

  app.user.isAuthorized = true;
  assert.equal((await firstDoorman.connect()).state, 'awaiting-code');
  await eventually(async () => ((await firstDoorman.connection()).state === 'connected' ? true : undefined));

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
  app.user.userReadGate = null;

  app.user.deviceFlowEnabled = false;
  assert.deepEqual(await restartedDoorman.connect(), { state: 'unavailable', reason: 'device-flow-off' });
});
