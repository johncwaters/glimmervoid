import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createPackJobRunner } from '../server/packs/pack-command.ts';
import { createPackData } from '../server/packs/pack-data.ts';
import { createPackEngines } from '../server/packs/pack-engine.ts';
import { PACKS_DIR_NAME, packsStatePath } from '../server/packs/pack-files.ts';
import { createPackSettings } from '../server/packs/pack-settings.ts';
import { createPackStore } from '../server/packs/pack-store.ts';
import { ENGINE_WAITING_RUNS_MAX, ENGINE_WAKE_GAP_MS } from '../shared/contracts/pack-engine.ts';
import { waitFor } from './helpers/wait-for.ts';

const HOUR_MS = 60 * 60_000;

const ENGINE_SCRIPT = `
import fs from 'node:fs';
const { event, state } = JSON.parse(fs.readFileSync(0, 'utf8'));
if (fs.existsSync(process.argv[2])) { console.error('the engine is broken'); process.exit(1); }
const next = state ?? { events: [], wanted: [], results: {}, env: {} };
next.env = { host: process.env.FEED_HOST ?? null, token: process.env.FEED_TOKEN ?? null };
next.events.push(event.type);
const answer = { state: next, start: [] };
if (event.type === 'action') {
  const { fill, want, ...rest } = event.action;
  if (fill) next.fill = 'x'.repeat(fill);
  if (want) { next.wanted.push(...want); answer.start.push(...want); }
  Object.assign(answer, rest);
}
if (event.type === 'start') answer.start = next.wanted.filter(({ key }) => !event.liveRunKeys.includes(key));
if (event.type === 'run-result') {
  next.wanted = next.wanted.filter(({ key }) => key !== event.key);
  next.results[event.key] = event.ok ? event.output : { error: event.error, isTimedOut: event.isTimedOut, missingKeys: event.missingKeys };
}
process.stdout.write(JSON.stringify(answer));
`;

const JOB_SCRIPT = `
import fs from 'node:fs';
const { echo, holdPath, statePath } = JSON.parse(fs.readFileSync(0, 'utf8'));
while (holdPath && fs.existsSync(holdPath)) await new Promise((resolve) => setTimeout(resolve, 20));
const savedKeys = JSON.parse(fs.readFileSync(statePath, 'utf8')).data['host:engine'].wanted.map(({ key }) => key);
process.stdout.write(JSON.stringify({ echo, savedKeys, isTokenReadable: process.env.FEED_TOKEN === 'tok-abcdef', token: process.env.FEED_TOKEN, quotaByToken: { [process.env.FEED_TOKEN]: 1 } }));
`;

type EngineStateView = { events: string[]; wanted: { key: string }[]; results: Record<string, Record<string, unknown>>; env: Record<string, unknown> };

async function engineFixture() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-engine-'));
  const packDir = path.join(homeDir, PACKS_DIR_NAME, 'worker');
  const brokenPath = path.join(homeDir, 'broken');
  const holdPath = path.join(homeDir, 'hold');
  const statePath = path.join(homeDir, 'pack-data', 'worker.engine.json');
  fs.mkdirSync(path.join(packDir, 'panel'), { recursive: true });
  fs.writeFileSync(path.join(packDir, 'engine.mjs'), ENGINE_SCRIPT);
  fs.writeFileSync(path.join(packDir, 'job.mjs'), JOB_SCRIPT);
  for (const panelId of ['board', 'viewer']) fs.writeFileSync(path.join(packDir, 'panel', `${panelId}.html`), '<!doctype html><title>panel</title>');
  fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify({
    name: 'worker', version: 1,
    settings: [{ key: 'FEED_HOST', label: 'Feed host' }, { key: 'FEED_TOKEN', label: 'Feed token', kind: 'secret', commands: ['job:feed'] }],
    engine: { command: [process.execPath, '{packDir}/engine.mjs', brokenPath] },
    jobs: [{ id: 'feed', label: 'Feed', command: [process.execPath, '{packDir}/job.mjs'] }],
    ui: { panels: [{ id: 'board', label: 'Board', entry: 'panel/board.html', acts: ['engine'] }, { id: 'viewer', label: 'Viewer', entry: 'panel/viewer.html' }] },
  }));
  const packStore = createPackStore({ homeDir, frameSecret: crypto.randomBytes(32), statePath: packsStatePath(homeDir), env: process.env, log: { warn: () => {} }, reloadDebounceMs: 10 });
  const vaultValues = new Map<string, string>();
  const packSettings = createPackSettings({
    homeDir, approvedPack: (packName) => packStore.approvedPack(packName),
    vault: { source: () => ({ manager: 'age' }), read: async (_source, name) => (vaultValues.has(name) ? { value: vaultValues.get(name) ?? '' } : { failure: { kind: 'not-found', message: 'missing', detail: '' } }), saveToAgeFile: async (name, value) => { vaultValues.set(name, value); return null; } },
  });
  const pushedKeys: string[] = [];
  const packData = createPackData({ homeDir, panelPackDir: (packName) => packStore.panelPackDir(packName), packDirInUse: (packName) => packStore.packDirInUse(packName), onWritten: (_packName, key) => pushedKeys.push(key) });
  const commandSettings: typeof packSettings.commandSettings = (pack, commandRef) => packSettings.commandSettings(pack, commandRef);
  const packJobs = createPackJobRunner({ homeDir, packInUse: (packName) => packStore.packInUse(packName), commandSettings, saveOutput: packData.setFromJob, log: { warn: () => {} } });
  const clock = { nowMs: Date.parse('2026-12-12T09:00:00Z') };
  const armedTimers: { fire: () => void; delayMs: number; handle: ReturnType<typeof setTimeout> }[] = [];
  const newEngines = () => createPackEngines({
    homeDir, packStore, packData, commandSettings, runOnce: packJobs.runOnce, log: { warn: () => {} }, now: () => clock.nowMs,
    setTimeoutFn: (fire, delayMs) => {
      const handle = setTimeout(() => {}, 0);
      armedTimers.push({ fire, delayMs, handle });
      return handle;
    },
    clearTimeoutFn: (handle) => {
      clearTimeout(handle);
      const timerIndex = armedTimers.findIndex((timer) => timer.handle === handle);
      if (timerIndex !== -1) armedTimers.splice(timerIndex, 1);
    },
  });
  const fireNextTimer = () => {
    const timer = armedTimers.shift();
    assert.ok(timer, 'a timer is armed');
    clock.nowMs += timer.delayMs;
    timer.fire();
    return timer.delayMs;
  };
  const storeNow = async () => {
    const read = await packData.get('worker');
    assert.ok(read.ok, read.ok ? '' : read.error);
    return read.data;
  };
  const stateNow = async () => (await storeNow())['host:engine'] as EngineStateView;
  const waitForState = async (isReached: (state: EngineStateView) => boolean, message: string) => {
    let latest = await stateNow();
    const deadline = Date.now() + 20_000;
    while (!isReached(latest)) {
      assert.ok(Date.now() < deadline, `${message}; state ${JSON.stringify(latest).slice(0, 2000)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      latest = await stateNow() ?? latest;
    }
    return latest;
  };
  const runOf = (key: string, isHeld = false) => ({ run: 'job:feed', key, input: { echo: key, statePath, ...(isHeld ? { holdPath } : {}) } });
  await packStore.start();
  const row = packStore.statusFrame().packs.find((candidate) => candidate.name === 'worker');
  assert.deepEqual(row?.errors, []);
  assert.deepEqual(await packStore.approve(row?.fingerprint ?? ''), { ok: true });
  assert.deepEqual(await packSettings.save('worker', { FEED_HOST: 'feed.example', FEED_TOKEN: 'tok-abcdef' }), { ok: true });
  const cleanUp = async (engines: ReturnType<typeof newEngines>) => {
    fs.rmSync(holdPath, { force: true });
    await engines.stop();
    packStore.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  };
  return { clock, homeDir, packDir, brokenPath, holdPath, statePath, packStore, packData, pushedKeys, armedTimers, newEngines, fireNextTimer, storeNow, waitForState, runOf, cleanUp };
}

const boardAction = (action: unknown) => ({ pack: 'worker', panelId: 'board', action });

test('an approved pack engine starts by itself, saves its state before the job it starts runs, gets the job result with the secret masked, never sees the secret, and takes clicks only from a panel approved for it', async () => {
  const fixture = await engineFixture();
  const engines = fixture.newEngines();
  try {
    engines.sync();
    await waitFor(() => fixture.pushedKeys.includes('host:engine'));
    assert.deepEqual(await engines.panelAction({ ...boardAction({}), panelId: 'viewer' }), { ok: false, error: 'panel viewer of worker is not approved with engine under acts' });
    assert.deepEqual(await engines.panelAction(boardAction({ want: [fixture.runOf('first')] })), { ok: true });
    const done = await fixture.waitForState((state) => 'first' in state.results, 'the engine never got the job result');
    assert.deepEqual(done.results.first, { echo: 'first', savedKeys: ['first'], isTokenReadable: true, token: '[secret]', quotaByToken: { '[secret]': 1 } });
    assert.deepEqual(done.env, { host: 'feed.example', token: null });
    assert.deepEqual(done.events, ['start', 'action', 'run-result']);
    assert.equal('job:feed' in await fixture.storeNow(), false, 'a run the engine started answers the engine, not the panels');
    assert.deepEqual(await engines.panelAction(boardAction({ error: 'that question is gone' })), { ok: false, error: 'that question is gone' });
    assert.equal((await fixture.packData.set('worker', 'host:engine', {})).ok, false, 'a panel cannot overwrite the engine state');
  } finally {
    await fixture.cleanUp(engines);
  }
});

test('a failed engine call keeps the saved state, shows its error in the store, and after a growing wait gets a start event that starts the lost run again, as does a Glimmervoid restart', async () => {
  const fixture = await engineFixture();
  let engines = fixture.newEngines();
  try {
    engines.sync();
    fs.writeFileSync(fixture.holdPath, '');
    assert.deepEqual(await engines.panelAction(boardAction({ want: [fixture.runOf('lost', true)] })), { ok: true });
    await engines.stop();
    engines = fixture.newEngines();
    engines.sync();
    const restarted = await fixture.waitForState((state) => state.events.length === 3, 'the restarted engine never got its start event');
    assert.deepEqual(restarted.events, ['start', 'action', 'start']);

    fs.writeFileSync(fixture.brokenPath, '');
    fs.rmSync(fixture.holdPath);
    await waitFor(() => fixture.armedTimers.length === 1, 'the lost result never failed the engine', 20_000);
    const firstDelayMs = fixture.armedTimers[0].delayMs;
    assert.ok(firstDelayMs >= 30_000 && firstDelayMs <= 60_000, `first retry after ${firstDelayMs}`);
    await waitFor(() => fixture.pushedKeys.includes('host:engine-error'));
    const brokenStore = await fixture.storeNow();
    assert.equal(brokenStore['host:engine-error'], 'failed: the engine is broken');
    assert.deepEqual((brokenStore['host:engine'] as EngineStateView).events, ['start', 'action', 'start']);
    fixture.fireNextTimer();
    await waitFor(() => fixture.armedTimers.length === 1);
    assert.ok(fixture.armedTimers[0].delayMs >= 60_000, `second retry after ${fixture.armedTimers[0].delayMs}`);

    fs.rmSync(fixture.brokenPath);
    fixture.fireNextTimer();
    const recovered = await fixture.waitForState((state) => 'lost' in state.results, 'the lost run was never started again');
    assert.equal(recovered.results.lost.echo, 'lost');
    assert.equal('host:engine-error' in await fixture.storeNow(), false);
    fs.writeFileSync(fixture.brokenPath, '');
    assert.equal((await engines.panelAction(boardAction({}))).ok, false);
    assert.ok(fixture.armedTimers[0].delayMs >= 120_000, `a good start event must not reset the growing wait; third retry after ${fixture.armedTimers[0].delayMs}`);
  } finally {
    await fixture.cleanUp(engines);
  }
});

test('an engine that asks for too much is held: one start of a job per gap, a wake no sooner than the gap, a capped waiting list, a capped state, no undeclared job, and a stopped run sends no result', async () => {
  const fixture = await engineFixture();
  const engines = fixture.newEngines();
  try {
    engines.sync();
    fs.writeFileSync(fixture.holdPath, '');
    assert.deepEqual(await engines.panelAction(boardAction({ want: ['a', 'b', 'c'].map((key) => fixture.runOf(key, true)), wakeAtMs: 0 })), { ok: true });
    assert.deepEqual(fixture.armedTimers.map(({ delayMs }) => delayMs), [ENGINE_WAKE_GAP_MS, ENGINE_WAKE_GAP_MS]);
    assert.deepEqual(await engines.panelAction(boardAction({ stop: ['a', 'b'] })), { ok: true });
    fs.rmSync(fixture.holdPath);
    await waitFor(() => fixture.armedTimers.length === 1, 'the stopped runs never freed their slots', 20_000);
    assert.equal(fixture.fireNextTimer(), ENGINE_WAKE_GAP_MS);
    const done = await fixture.waitForState((state) => 'c' in state.results, 'the waiting run never ran');
    assert.deepEqual(Object.keys(done.results), ['c']);
    assert.deepEqual(await engines.panelAction(boardAction({ wakeAtMs: fixture.clock.nowMs + 30 * HOUR_MS })), { ok: true });
    assert.deepEqual([fixture.fireNextTimer(), fixture.armedTimers[0].delayMs], [24 * HOUR_MS, 6 * HOUR_MS]);

    const tooMany = Array.from({ length: ENGINE_WAITING_RUNS_MAX }, (_, index) => fixture.runOf(`many-${index}`, true));
    fs.writeFileSync(fixture.holdPath, '');
    await engines.panelAction(boardAction({ want: tooMany }));
    const overWaiting = await engines.panelAction(boardAction({ start: [fixture.runOf('one-more'), fixture.runOf('two-more')] }));
    assert.match(overWaiting.ok ? '' : overWaiting.error, /33 runs waiting; at most 32 may wait/);
    const undeclared = await engines.panelAction(boardAction({ start: [{ run: 'job:other', key: 'x' }] }));
    assert.match(undeclared.ok ? '' : undeclared.error, /started job:other, which the pack does not declare/);
    const tooLarge = await engines.panelAction(boardAction({ fill: 4 * 1024 * 1024 }));
    assert.match(tooLarge.ok ? '' : tooLarge.error, /would pass 4194304 bytes/);
    assert.equal((await fixture.storeNow())['host:engine'] !== undefined, true);
  } finally {
    await fixture.cleanUp(engines);
  }
});
