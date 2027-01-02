import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import type { Session } from '../session/sessions.ts';
import { GROUPED_TOOLS, routeToolCall } from '../mcp/core/tools.ts';
import { describeWakeTime } from '../public/session-card/wake-time-core.ts';
import { WAKES_HINT, wakeRowOf } from '../public/session-card/session-wakes-core.ts';
import { afterFire, applySourcePoll, DEFAULT_WAKE_LIMITS, isWakeHelpArgs, parseWakeCliArgs } from '../server/core/wake-core.ts';
import { maskSecrets, maskSecretsInJson } from '../server/packs/core/pack-core.ts';
import { PACKS_DIR_NAME, packsStatePath } from '../server/packs/pack-files.ts';
import { createPackStore } from '../server/packs/pack-store.ts';
import { createWakeWiring } from '../server/wakes/wake-wiring.ts';
import { LauncherEvent } from '../shared/contracts/pack-events.ts';
import { PackJob, type PackOnDisk } from '../shared/contracts/pack.ts';
import { AGENT_URL_ENV } from '../shared/contracts/session.ts';
import { AgentWakeRequest, MAX_WAKE_TEXT_CHARS, parseStoredWakeFile, WakeStoreFile, type SourceWakeSchedule, type Wake } from '../shared/contracts/wakes.ts';
import { packWarnings } from '../shared/pack-approval.ts';
import { maskSecretStrings } from '../shared/secret-patterns.ts';
import { STATES, type SessionState } from '../shared/states.ts';
import type { ClearTimeoutFn, SetTimeoutFn, TimerHandle } from '../shared/timer-deps.ts';
import { waitFor } from './helpers/wait-for.ts';

const BASE_NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

function createHandle(id: number): TimerHandle {
  const handle: TimerHandle = {
    ref: () => handle,
    unref: () => handle,
    hasRef: () => false,
    refresh: () => handle,
    close: () => handle,
    _onTimeout: () => {},
    [Symbol.toPrimitive]: () => id,
    [Symbol.dispose]: () => {},
  };
  return handle;
}

function createTimers(initialNow = BASE_NOW) {
  let currentNow = initialNow;
  let nextId = 1;
  const scheduled = new Map<TimerHandle, { callback: () => void; fireAt: number }>();
  const scheduleTimeout: SetTimeoutFn = (callback, delayMs) => {
    const handle = createHandle(nextId++);
    scheduled.set(handle, { callback, fireAt: currentNow + delayMs });
    return handle;
  };
  const cancelTimeout: ClearTimeoutFn = (handle) => { scheduled.delete(handle); };
  return {
    now: () => currentNow,
    setNow: (timestampMs: number) => { currentNow = timestampMs; },
    scheduleTimeout,
    cancelTimeout,
    fireDue() {
      const due = [...scheduled.entries()].filter(([, entry]) => entry.fireAt <= currentNow);
      for (const [handle, entry] of due) {
        scheduled.delete(handle);
        entry.callback();
      }
    },
  };
}

function createSessionStub(options: { id: string; state: SessionState; resumeSessionId: string | null; deliversResumePrompt?: boolean; isWaitingOnRateLimit?: boolean; resetsAtMs?: number | null; startLeavesInitializing?: boolean }) {
  const emitter = new EventEmitter();
  const restarts: { heldPrompt: string | null }[] = [];
  const attentions: { kind: string; note: string }[] = [];
  let heldResumePrompt: string | null = null;
  const stub = Object.assign(emitter, {
    id: options.id,
    name: 'Worker',
    state: options.state,
    _destroyed: false,
    _resumeSessionId: options.resumeSessionId,
    _usageLimit: options.resetsAtMs !== undefined && options.resetsAtMs !== null ? { resetsAtMs: options.resetsAtMs } : null,
    _startPending: null as Promise<void> | null,
    isWaitingOnRateLimit: options.isWaitingOnRateLimit ?? false,
    parent: null,
    isBetweenTurns() {
      return this.state === STATES.IDLE || this.state === STATES.COMPLETE;
    },
    holdResumePromptForNextStart(prompt: string | null) {
      heldResumePrompt = prompt;
    },
    async start() {
      this.state = options.startLeavesInitializing ? STATES.INITIALIZING : STATES.RUNNING;
    },
    restart() {
      const prompt = heldResumePrompt;
      restarts.push({ heldPrompt: prompt });
      heldResumePrompt = null;
      this.state = STATES.RUNNING;
      this._startPending = Promise.resolve().then(() => {
        if (options.deliversResumePrompt && prompt) emitter.emit('delivered-input');
      });
      return true;
    },
    raiseAttention(kind: string, note: string) {
      attentions.push({ kind, note });
      return { ok: true };
    },
  });
  return { session: stub as Session, restarts, attentions };
}

test('wake-only pack loads from disk, approves, surfaces untrusted-input warning, and hardens secret masking and event parsing', async (context) => {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wake-pack-'));
  context.after(() => fs.rm(homeDir, { recursive: true, force: true, maxRetries: 5 }));
  const packDir = path.join(homeDir, PACKS_DIR_NAME, 'pr-watch');
  await fs.mkdir(packDir, { recursive: true });
  await fs.writeFile(path.join(packDir, 'poll.mjs'), 'process.stdout.write(JSON.stringify({ events: [] }));\n', 'utf8');
  await fs.writeFile(path.join(packDir, 'pack.json'), JSON.stringify({
    name: 'pr-watch',
    version: 1,
    jobs: [{ id: 'pr-comments', label: 'PR comments', command: [process.execPath, '{packDir}/poll.mjs'], wake: { description: 'Watch PR comments', intervalSeconds: 30 } }],
  }), 'utf8');

  const store = createPackStore({ homeDir, statePath: packsStatePath(homeDir), env: process.env, log: { warn() {} }, reloadDebounceMs: 10 });
  context.after(() => store.stop());
  await store.start();
  const pendingRow = store.statusFrame().packs.find((row) => row.name === 'pr-watch');
  assert.ok(pendingRow, 'wake-only pack is listed');
  assert.deepEqual(pendingRow.errors, [], 'wake-only pack has zero validation errors');
  assert.ok(pendingRow.jobs[0]?.wake !== null, 'pack row includes wake trigger');
  assert.ok(packWarnings(pendingRow).some((warning) => /come from outside/i.test(warning)), 'wake-only pack warns about untrusted input');

  assert.ok(pendingRow.fingerprint !== null, 'pack has a fingerprint');
  const approved = await store.approve(pendingRow.fingerprint);
  assert.equal(approved.ok, true);
  assert.ok(store.packInUse('pr-watch') !== null, 'approved wake-only pack is active in use');

  const maskedRecord = maskSecretStrings({ ghp_1234567890abcdef123456: 'safe' }) as Record<string, string>;
  assert.equal(Object.keys(maskedRecord)[0]?.includes('ghp_1234567890abcdef123456'), false, 'secret-shaped object keys are masked');
  let deepSecret: unknown = { token: 'VAULT_CANARY_999', ghp_1234567890abcdef123456: 'ghp_1234567890abcdef123456' };
  for (let depth = 0; depth < 70; depth += 1) deepSecret = [deepSecret];
  const serializedMasked = JSON.stringify(maskSecretStrings(deepSecret, ['VAULT_CANARY_999']));
  assert.equal(serializedMasked.includes('VAULT_CANARY_999'), false, 'depth-64+ vault secret fails closed');
  assert.equal(serializedMasked.includes('ghp_1234567890abcdef123456'), false, 'depth-64+ secret key fails closed');
  let deeplyNested: unknown = 'leaf';
  for (let depth = 0; depth < 12_000; depth += 1) deeplyNested = [deeplyNested];
  assert.doesNotThrow(() => JSON.stringify(maskSecretStrings(deeplyNested)), '12k nested array stays bounded for JSON.stringify');
  assert.doesNotThrow(() => JSON.stringify(maskSecretsInJson(deeplyNested, ['secret123'])), 'pack maskSecretsInJson handles deep nesting');

  const multiLineSecret = 'secret-line-alpha\nsecret-line-beta';
  assert.equal(maskSecrets('leaked secret-line-beta here', [multiLineSecret]).includes('secret-line-beta'), false, 'multi-line vault secret lines are masked individually');
  assert.equal(maskSecrets('val=abcdefghi', ['abcdef', 'defghi']), 'val=[secret]', 'overlapping vault secrets merge without leaking tails');

  const cleanedEvent = LauncherEvent.parse({ id: 'e1', title: `${'\u0000'.repeat(4000)}Clean Title`, text: 'safe\u202ebody', url: 'https://github.com/org/repo/pull/1' });
  assert.equal(cleanedEvent.title, 'Clean Title', 'control characters are stripped before clipping');
  assert.equal(cleanedEvent.text, 'safebody', 'bidi override characters are stripped');
  assert.equal(LauncherEvent.parse({ id: 'e2', title: 'Bad URL', url: 'javascript:alert(1)' }).url, undefined, 'javascript URLs are stripped');
  assert.equal(LauncherEvent.parse({ id: 'e3', title: 'Dirty URL', url: '\u0000\u001bhttps://example.test/\u001b[31m\u202e\r\ncanary' }).url, undefined, 'control and bidi URLs are stripped');
});

test('source wakes persist recentDelivered across restart, avoid batch shadowing and busy poll spam, and stay out of watcher alarms', async (context) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wake-persist-'));
  context.after(() => fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5 }));
  const wakesFilePath = path.join(tempDir, 'wakes.json');
  const timers = createTimers(BASE_NOW);
  const worker = createSessionStub({ id: 'sess-src', state: STATES.IDLE, resumeSessionId: 'conv-1' });
  const submittedLines: string[] = [];
  let pollCalls = 0;

  const stubJob = PackJob.parse({ id: 'pr-comments', label: 'PR comments', command: [process.execPath], wake: { description: 'Watch', intervalSeconds: 30 } });
  const stubPack: PackOnDisk = { dir: tempDir, header: { name: 'pr-watch', version: 1, requires: { env: [], programs: [] } }, fingerprint: 'fp', filesByPath: new Map(), prFlows: null, ui: null, launchers: null, sessions: null, status: null, agent: null, agentClis: null, mcp: null, hooks: null, settings: null, engine: null, workers: null, jobs: { ok: true, value: [stubJob] }, missingRequires: [] };
  const sourcePort = {
    listSources: () => [],
    findSource: () => ({
      pack: stubPack,
      job: stubJob,
      wake: stubJob.wake ?? { description: 'Watch', intervalSeconds: 30 },
    }),
    runSource: async () => {
      pollCalls += 1;
      const events = pollCalls === 1 ? [{ id: 'e0', title: 'seed' }] : [{ id: 'e0', title: 'seed' }, { id: 'e1', title: 'delivered batch' }];
      return { ok: true as const, output: { events }, sourceDigest: 'digest' };
    },
  };

  const makeWiring = () => createWakeWiring({
    filePath: wakesFilePath,
    findLiveSession: (sessionId) => (sessionId === worker.session.id ? worker.session : null),
    wakeLines: {
      watchOperatorInput() {}, msSinceOperatorInputOf: () => 60_000, hasOperatorDraftOf: () => false, isWakeLineInFlight: () => false,
      submitWakeLine(_target, line, onDone) { submittedLines.push(line); onDone(true); return true; },
    },
    wakeSources: sourcePort,
    setTimeoutFn: timers.scheduleTimeout,
    clearTimeoutFn: timers.cancelTimeout,
    now: timers.now,
    logger: { warn() {} },
  });

  const firstWiring = makeWiring();
  const onReply = await firstWiring.handleAgent(worker.session, { sub: 'on', source: 'pr-watch/pr-comments', text: 'check PR' });
  assert.ok(onReply.body.ok && 'wake' in onReply.body && typeof onReply.body.wake === 'object');
  const wakeId = onReply.body.wake.id;
  await firstWiring.handleAgent(worker.session, { sub: 'in', when: '10m', text: 'timed check' });
  assert.equal(firstWiring.alarms().length, 1, 'alarms() includes only timed wakes and excludes source wakes');

  timers.fireDue();
  await new Promise((resolve) => setImmediate(resolve));
  timers.setNow(BASE_NOW + 30_000);
  timers.fireDue();
  await new Promise((resolve) => setImmediate(resolve));
  timers.fireDue();
  assert.equal(submittedLines.length, 1, 'unseen event batch e1 delivered');

  worker.session.state = STATES.RUNNING;
  const pollsBeforeBusy = pollCalls;
  timers.setNow(BASE_NOW + 60_000);
  timers.fireDue();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pollCalls, pollsBeforeBusy, 'already-seeded source wake skips polling while session is busy');

  await waitFor(async () => {
    const stored = WakeStoreFile.safeParse(JSON.parse(await fs.readFile(wakesFilePath, 'utf8')));
    return stored.success && stored.data.recentDelivered !== undefined;
  }, 'recentDelivered written to wakes.json');

  const restartedWiring = makeWiring();
  await restartedWiring.start();
  const readAfterRestart = await restartedWiring.handleAgent(worker.session, { sub: 'read', wake: wakeId });
  assert.equal(readAfterRestart.status, 200);
  assert.ok(readAfterRestart.body.ok && 'events' in readAfterRestart.body);
  assert.equal(readAfterRestart.body.events[0]?.id, 'e1', 'delivered events survive server restart via v3 store');

  const parsedStore = WakeStoreFile.parse(JSON.parse(await fs.readFile(wakesFilePath, 'utf8')));
  delete parsedStore.recentDelivered;
  const firstWake = parsedStore.wakes[0];
  assert.ok(firstWake && firstWake.schedule.kind === 'source');
  firstWake.schedule.pendingEvents = [{ id: 'e2', title: 'queued undelivered' }];
  await fs.writeFile(wakesFilePath, JSON.stringify(parsedStore), 'utf8');
  const shadowWiring = makeWiring();
  await shadowWiring.start();
  const shadowRead = await shadowWiring.handleAgent(worker.session, { sub: 'read', wake: wakeId });
  assert.ok(shadowRead.body.ok && 'events' in shadowRead.body);
  assert.equal(shadowRead.body.events[0]?.id, 'e1', 'lastDeliveredEvents takes precedence over undelivered pendingEvents');

  assert.equal((await restartedWiring.handleAgent(worker.session, { sub: 'cancel', wake: wakeId })).status, 200);
  const afterCancelWiring = makeWiring();
  await afterCancelWiring.start();
  assert.equal((await afterCancelWiring.handleAgent(worker.session, { sub: 'read', wake: wakeId })).status, 404, 'cancelled wake recentDelivered stays deleted after restart');
});

test('lifecycle hardening salvages partial stores, keeps stale resumes pending, holds unknown rate limits, stops FAILED spam, retries interrupted in wakes, and handles backward clocks', async (context) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wake-life-'));
  context.after(() => fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5 }));
  const wakesFilePath = path.join(tempDir, 'wakes.json');
  await fs.writeFile(wakesFilePath, JSON.stringify({
    version: 3,
    lastWakeNumber: 2,
    wakes: [
      { id: 'bad-id', sessionId: 'sess-stale', schedule: { kind: 'in', fireAt: BASE_NOW + 10_000 }, text: 'corrupt', setAt: BASE_NOW, nextFireAt: BASE_NOW + 10_000, status: 'pending', origin: 'agent' },
      { id: 'w1', sessionId: 'sess-stale', schedule: { kind: 'in', fireAt: BASE_NOW + 60_000 }, text: 'salvaged wake', setAt: BASE_NOW, nextFireAt: BASE_NOW + 60_000, status: 'pending', origin: 'agent' },
    ],
  }), 'utf8');

  const timers = createTimers(BASE_NOW);
  const staleResume = createSessionStub({ id: 'sess-stale', state: STATES.DONE, resumeSessionId: 'stale-conv', deliversResumePrompt: false });
  const rateLimited = createSessionStub({ id: 'sess-limit', state: STATES.IDLE, resumeSessionId: 'conv-limit', isWaitingOnRateLimit: true });
  const failedSession = createSessionStub({ id: 'sess-fail', state: STATES.FAILED, resumeSessionId: 'conv-fail' });
  const retrySession = createSessionStub({ id: 'sess-retry', state: STATES.IDLE, resumeSessionId: 'conv-retry' });
  const heldPackMcp = createSessionStub({ id: 'sess-init', state: STATES.DORMANT, resumeSessionId: 'conv-init', startLeavesInitializing: true });
  const liveById = new Map<string, Session>([
    [staleResume.session.id, staleResume.session],
    [rateLimited.session.id, rateLimited.session],
    [failedSession.session.id, failedSession.session],
    [retrySession.session.id, retrySession.session],
    [heldPackMcp.session.id, heldPackMcp.session],
  ]);

  let shouldAllowSubmit = false;
  let isBudgetHeld = false;
  const submittedBySession: string[] = [];
  const wiring = createWakeWiring({
    filePath: wakesFilePath,
    findLiveSession: (sessionId) => liveById.get(sessionId) ?? null,
    wakeLines: {
      watchOperatorInput() {}, msSinceOperatorInputOf: () => 60_000, hasOperatorDraftOf: () => false, isWakeLineInFlight: () => false,
      submitWakeLine(target, _line, onDone) { if (shouldAllowSubmit) submittedBySession.push(target.id); onDone(shouldAllowSubmit); return true; },
    },
    budgetHoldReason: () => (isBudgetHeld ? 'budget reached' : null),
    setTimeoutFn: timers.scheduleTimeout,
    clearTimeoutFn: timers.cancelTimeout,
    now: timers.now,
    logger: { warn() {} },
  });
  await wiring.start();
  assert.equal(wiring.pendingWakesBySession().find((entry) => entry.sessionId === 'sess-stale')?.wakes.length, 1, 'valid wake salvaged alongside corrupted entry');

  await wiring.handleAgent(rateLimited.session, { sub: 'in', when: '30s', text: 'wait for reset' });
  await wiring.handleAgent(failedSession.session, { sub: 'cron', when: '*/5 * * * *', text: 'do not spam failed' });
  await wiring.handleAgent(retrySession.session, { sub: 'in', when: '30s', text: 'retry on interrupt' });
  await wiring.handleAgent(heldPackMcp.session, { sub: 'cron', when: '*/5 * * * *', text: 'held pack mcp launch' });

  isBudgetHeld = true;
  timers.setNow(BASE_NOW + 10 * 60_000);
  timers.fireDue();
  isBudgetHeld = false;
  timers.setNow(BASE_NOW + 60_000);
  wiring.noteBudgetHoldReleased();
  timers.fireDue();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(staleResume.restarts.length, 1, 'stale DONE session restarted');
  assert.equal(wiring.pendingWakesBySession().some((entry) => entry.sessionId === 'sess-stale'), true, 'non-delivering resume keeps wake pending until IDLE');
  assert.equal(heldPackMcp.attentions.length, 0, 'held pack-MCP INITIALIZING launch does not fail wake');
  assert.equal(submittedBySession.includes('sess-limit'), false, 'rate-limited session with null resetsAt holds wake');
  assert.equal(wiring.pendingWakesBySession().some((entry) => entry.sessionId === 'sess-retry'), true, 'interrupted in-wake stays pending for retry');

  shouldAllowSubmit = true;
  isBudgetHeld = true;
  timers.setNow(BASE_NOW + 20 * 60_000);
  await wiring.handleAgent(retrySession.session, { sub: 'in', when: '30s', text: 'sets future anchor' });
  timers.setNow(BASE_NOW + 20 * 60_000 + 30_000);
  timers.fireDue();
  isBudgetHeld = false;
  timers.setNow(BASE_NOW + 6 * 60_000);
  staleResume.session.state = STATES.IDLE;
  staleResume.session.emit('state-change');
  heldPackMcp.session.state = STATES.IDLE;
  heldPackMcp.session.emit('state-change');
  retrySession.session.emit('state-change');
  timers.fireDue();
  assert.equal(submittedBySession.includes('sess-stale'), true, 'stale resume delivers immediately at +6m despite +20m30s budget anchor');
  wiring.noteBudgetHoldReleased();
  timers.setNow(BASE_NOW + 12 * 60_000);
  timers.fireDue();

  assert.equal(submittedBySession.includes('sess-init'), true, 'held pack-MCP wake delivers once IDLE');
  assert.equal(submittedBySession.includes('sess-retry'), true, 'interrupted in-wake delivers on retry');
  assert.equal(failedSession.attentions.length, 1, 'FAILED session cron wake settles terminally after one attention');
});

test('CLI arg rejection, wake read CLI stdout, WakeInput bounds, MCP wake routing, and cross-year UI time formatting stay enforced', async (context) => {
  assert.equal(parseWakeCliArgs(['in', '5m', '--child', 'a', '--child', 'b', 'ping']), null);
  assert.equal(parseWakeCliArgs(['on', 'p/j', '--input', '{}', '--input', '{}', 'ping']), null);
  assert.equal(parseWakeCliArgs(['cancel', 'w1', 'extra']), null);
  assert.equal(parseWakeCliArgs(['list', '--unknown']), null);
  assert.equal(isWakeHelpArgs('wake', ['in', '15m', 'run', 'df', '-h', 'on', 'host']), false, 'mid-prompt -h does not print help');
  assert.equal(isWakeHelpArgs('wake', ['on', 'pr-watch/ci', 'check', '--help', 'output']), false, 'mid-prompt --help does not print help');
  assert.equal(isWakeHelpArgs('wake', ['--help']), true);
  assert.equal(isWakeHelpArgs('wake', ['in', '--help']), true);

  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, wake: 'w1', source: 'pr/watch', events: [{ id: 'e1', title: 'hi' }], text: 'FENCED_READ_BODY\n' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const cliRun = await promisify(execFile)(process.execPath, [path.resolve('bin/glimmervoid.ts'), 'wake', 'read', 'w1'], {
    env: { ...process.env, [AGENT_URL_ENV]: `http://127.0.0.1:${address.port}/agent/sess-1/token-1` },
  });
  assert.equal(cliRun.stdout, 'FENCED_READ_BODY\n', 'CLI wake read writes fenced text only and exits 0');

  const hugeInput = { text: 'x'.repeat(5000) };
  assert.equal(AgentWakeRequest.safeParse({ sub: 'on', source: 'pr/watch', input: hugeInput, text: 'go' }).success, false, 'input over 4096 bytes is rejected');
  let tooDeep: unknown = 1;
  for (let depth = 0; depth < 40; depth += 1) tooDeep = [tooDeep];
  assert.equal(AgentWakeRequest.safeParse({ sub: 'on', source: 'pr/watch', input: tooDeep, text: 'go' }).success, false, 'input deeper than 32 levels is rejected');
  assert.equal(AgentWakeRequest.safeParse({ sub: 'in', when: '5m', text: 'hi\u202ethere' }).success, false, 'bidi control char in wake text is rejected');

  const wakeTool = GROUPED_TOOLS.find((tool) => tool.name === 'wake');
  assert.ok(wakeTool);
  const readRoute = routeToolCall(wakeTool, { action: 'read', wake: 'w1' }, { ownsSpawnedSessions: true, resolveSessionPath: (requestedPath) => requestedPath });
  assert.equal(readRoute.ok, true);
  assert.equal(readRoute.ok ? readRoute.presenter : null, 'reply-text', 'MCP wake read uses reply-text presenter');
  const childDeny = routeToolCall(wakeTool, { action: 'list', child: 'c1' }, { ownsSpawnedSessions: false, resolveSessionPath: (requestedPath) => requestedPath });
  assert.equal(childDeny.ok, false);
  assert.match(childDeny.ok ? '' : childDeny.error, /manage its own wakes/);

  const format = {
    dayKeyOf: (ms: number) => new Date(ms).toISOString().slice(0, 10),
    shiftDayKey: (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10),
    hourMinuteOf: () => '09:00',
    monthDayOf: () => 'Feb 14',
  };
  assert.equal(describeWakeTime(Date.UTC(2027, 1, 14, 9, 0), Date.UTC(2026, 5, 1, 12, 0), format), 'Feb 14, 2027 09:00');
  assert.equal(describeWakeTime(Date.UTC(2026, 7, 14, 9, 0), Date.UTC(2026, 5, 1, 12, 0), format), 'Feb 14 09:00');
  assert.match(WAKES_HINT, /pack/i);
  assert.equal(wakeRowOf({ id: 'w1', kind: 'source', pattern: 'pr/comments', text: 'check', nextFireAt: BASE_NOW, nextFire: 'now' }, 'watching').timeText, 'watching');
});

test('store compat, salvage safety, colon session isolation, rate-limit source unblocking, teardown races, and seenEventIds LRU hold', async (context) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'glimmervoid-wake-compat-'));
  context.after(() => fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5 }));

  const v2Emoji = parseStoredWakeFile({ version: 2, lastWakeNumber: 1, wakes: [{ id: 'w1', sessionId: 's1', schedule: { kind: 'in', fireAt: BASE_NOW + 60_000 }, text: 'check deploy \u26a0\ufe0f', setAt: BASE_NOW, nextFireAt: BASE_NOW + 60_000, status: 'pending', origin: 'agent' }] });
  assert.equal(v2Emoji?.wakes.length, 1, 'v0.76.0 v2 wake with emoji variation selector loads');
  assert.equal(parseStoredWakeFile({ version: 4, lastWakeNumber: 1, wakes: [] }), null, 'future v4 store returns null to quarantine safely');
  const salvaged = parseStoredWakeFile({
    version: 3, lastWakeNumber: -1,
    wakes: [{ id: 'bad' }, { id: 'w1', sessionId: 'box', schedule: { kind: 'in', fireAt: BASE_NOW + 60_000 }, text: 'ok', setAt: BASE_NOW, nextFireAt: BASE_NOW + 60_000, status: 'pending', origin: 'agent' }],
    recentDelivered: [{ sessionId: 'box:child', wakeId: 'w9', source: 'pr/watch', events: [{ id: 'ev9', title: 'kept' }] }],
  });
  assert.equal(salvaged?.lastWakeNumber, 9, 'salvage advances lastWakeNumber past salvaged wakes and recentDelivered');
  assert.equal(salvaged?.recentDelivered?.length, 1, 'salvage preserves valid recentDelivered entries');

  const wakesFilePath = path.join(tempDir, 'wakes.json');
  await fs.writeFile(wakesFilePath, JSON.stringify(salvaged), 'utf8');
  const timers = createTimers(BASE_NOW);
  const boxSession = createSessionStub({ id: 'box', state: STATES.IDLE, resumeSessionId: 'c-box' });
  const boxChild = createSessionStub({ id: 'box:child', state: STATES.IDLE, resumeSessionId: 'c-child' });
  const limitedSource = createSessionStub({ id: 'sess-rl', state: STATES.WAITING, resumeSessionId: 'c-rl', isWaitingOnRateLimit: true, resetsAtMs: BASE_NOW + 60_000 });
  const removedMidLoad = createSessionStub({ id: 'sess-gone', state: STATES.IDLE, resumeSessionId: 'c-gone' });
  const live = new Map<string, Session>([[boxSession.session.id, boxSession.session], [boxChild.session.id, boxChild.session], [limitedSource.session.id, limitedSource.session], [removedMidLoad.session.id, removedMidLoad.session]]);
  const stubJob = PackJob.parse({ id: 'watch', label: 'Watch', command: [process.execPath], wake: { description: 'Watch', intervalSeconds: 30 } });
  const stubPack: PackOnDisk = { dir: tempDir, header: { name: 'pr', version: 1, requires: { env: [], programs: [] } }, fingerprint: 'fp', filesByPath: new Map(), prFlows: null, ui: null, launchers: null, sessions: null, status: null, agent: null, agentClis: null, mcp: null, hooks: null, settings: null, engine: null, workers: null, jobs: { ok: true, value: [stubJob] }, missingRequires: [] };
  let rlPolls = 0;
  const submitted: string[] = [];
  const wiring = createWakeWiring({
    filePath: wakesFilePath, findLiveSession: (sessionId) => live.get(sessionId) ?? null,
    wakeLines: { watchOperatorInput() {}, msSinceOperatorInputOf: () => 60_000, hasOperatorDraftOf: () => false, isWakeLineInFlight: () => false, submitWakeLine(target, _line, onDone) { submitted.push(target.id); onDone(true); return true; } },
    wakeSources: { listSources: () => [], findSource: () => ({ pack: stubPack, job: stubJob, wake: stubJob.wake ?? { description: 'Watch', intervalSeconds: 30 } }), runSource: async () => { rlPolls += 1; return { ok: true, output: { events: rlPolls === 1 ? [{ id: 's0', title: 'seed' }] : [{ id: 's0', title: 'seed' }, { id: 's1', title: 'after reset' }] }, sourceDigest: 'd' }; } },
    setTimeoutFn: timers.scheduleTimeout, clearTimeoutFn: timers.cancelTimeout, now: timers.now, logger: { warn() {} },
  });
  wiring.watchSession(removedMidLoad.session);
  const ghostReplyPromise = wiring.handleAgent(removedMidLoad.session, { sub: 'in', when: '5m', text: 'ghost' });
  removedMidLoad.session.emit('teardown', { cause: 'removed' });
  assert.equal((await ghostReplyPromise).status, 409, 'session removed mid-load returns 409');
  assert.equal(WakeStoreFile.parse(JSON.parse(await fs.readFile(wakesFilePath, 'utf8'))).wakes.some((wake) => wake.sessionId === 'sess-gone'), false, 'refused wake is not persisted to disk');

  wiring.watchSession(boxSession.session);
  boxSession.session.emit('teardown', { cause: 'removed' });
  assert.equal((await wiring.handleAgent(boxChild.session, { sub: 'read', wake: 'w9' })).status, 200, 'removing session box does not purge box:child recentDelivered');

  await wiring.handleAgent(limitedSource.session, { sub: 'on', source: 'pr/watch', text: 'after limit reset' });
  timers.setNow(BASE_NOW + 120_000); timers.fireDue(); await new Promise((resolve) => setImmediate(resolve));
  timers.setNow(BASE_NOW + 160_000); timers.fireDue(); await new Promise((resolve) => setImmediate(resolve));
  timers.fireDue();
  assert.equal(submitted.includes('sess-rl'), true, 'source wake polls and delivers after rate limit resets');

  let wakeSchedule: SourceWakeSchedule = { kind: 'source', pack: 'pr', job: 'watch', once: false, intervalSeconds: 30, seeded: false, seenEventIds: [], pendingEvents: [], lastDeliveredEvents: [] };
  let wake: Wake = { id: 'w1', sessionId: 's', text: 't', setAt: BASE_NOW, nextFireAt: BASE_NOW, status: 'pending', origin: 'agent', schedule: wakeSchedule };
  wakeSchedule = applySourcePoll(wakeSchedule, [{ id: 'pinned-0', title: 'Persistent' }]).nextSchedule;
  for (let round = 0; round < 26; round += 1) {
    const fresh = Array.from({ length: 20 }, (_, index) => ({ id: `r-${round}-${index}`, title: 'fresh' }));
    const polled = applySourcePoll(wakeSchedule, [{ id: 'pinned-0', title: 'Persistent' }, ...fresh]);
    wake = afterFire({ ...wake, schedule: polled.nextSchedule }, BASE_NOW + round * 30_000, DEFAULT_WAKE_LIMITS);
    assert.equal(wake.schedule.kind, 'source');
    wakeSchedule = wake.schedule;
  }
  assert.equal(applySourcePoll(wakeSchedule, [{ id: 'pinned-0', title: 'Persistent' }]).shouldDeliver, false, 'persistent printed event stays refreshed in seenEventIds past 500 rolling events');
});

test('AgentWakeRequest accepts long orchestrator wake text up to MAX_WAKE_TEXT_CHARS and rejects over-limit text', () => {
  const longWakeText = 'r'.repeat(MAX_WAKE_TEXT_CHARS);
  assert.ok(MAX_WAKE_TEXT_CHARS >= 8000);
  const accepted = AgentWakeRequest.safeParse({ sub: 'in', when: '15m', text: longWakeText });
  assert.equal(accepted.success, true);

  const rejected = AgentWakeRequest.safeParse({ sub: 'in', when: '15m', text: `${longWakeText}r` });
  assert.equal(rejected.success, false);
});
