import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';

import { POWER_CHECK_INTERVAL_MS } from '../../server/machines/core/machine-power-core.ts';
import { clock } from '../../shared/clock.ts';
import type { ServerMessageOf } from '../../shared/contracts/control-messages.ts';
import { MACHINE_LINK_PROTOCOL_VERSION } from '../../shared/contracts/machines.ts';
import { dashboardClient, openRecordingSocket, waitForMessage } from './dashboard-ws.ts';
import { restartHomeBackend } from './linked-pair.ts';
import { LINK_DEADLINE_MS, openDashboard, openViewer, PAGE_FETCH } from './machine-frames.ts';
import { editConfig, listMachines, startDesktopProcess, stopDesktopProcess } from './machine-pair.ts';
import type { LinkedPair, Machine } from './machine-pair.ts';
import { installPowerSwitch } from './power-switch.ts';
import { installFakeClaude, runningParent, verbsOf } from './placed-children.ts';
import { waitFor } from './wait-for.ts';

const SECRET_ARGUMENT = 'token-that-stays-home';
const QUICK_CHECK_INTERVAL_MS = 250;
const CHECK_EFFECT_MS = 600;
const HOUR_MS = 3_600_000;
const NO_POWER = { wakeCommand: null, sleepCommand: null, wakeDeadlineSeconds: null, idleSleepMinutes: null };

const settle = (waitMs: number) => new Promise((resolve) => setTimeout(resolve, waitMs));

function setPower(home: Machine, power: Partial<Record<keyof typeof NO_POWER, unknown>>): void {
  editConfig(home, (config) => { Object.assign(config.machines?.find(({ id }) => id === 'desk-top') ?? assert.fail('the desktop is not linked'), NO_POWER, power); });
}

function advanceableTime(testContext: TestContext): { advance: (ms: number) => void } {
  const realNow = performance.now.bind(performance);
  let skippedMs = 0;
  testContext.mock.method(performance, 'now', () => realNow() + skippedMs);
  return { advance: (ms) => { skippedMs += ms; } };
}

function quickPowerChecks(testContext: TestContext): { waitForCheck: () => Promise<void> } {
  const realSetInterval = globalThis.setInterval;
  let checkCount = 0;
  testContext.mock.method(globalThis, 'setInterval', (callback: () => void, intervalMs: number) => {
    if (intervalMs !== POWER_CHECK_INTERVAL_MS) return realSetInterval(callback, intervalMs);
    return realSetInterval(() => {
      callback();
      checkCount += 1;
    }, QUICK_CHECK_INTERVAL_MS);
  });
  return {
    waitForCheck: async () => {
      const countBefore = checkCount;
      await waitFor(() => checkCount > countBefore, 'a power check ran', LINK_DEADLINE_MS);
      await settle(CHECK_EFFECT_MS);
    },
  };
}

async function askToWake(testContext: TestContext, home: Machine): Promise<ServerMessageOf<'wake-machine-result'>> {
  const control = await openRecordingSocket<ServerMessageOf<'wake-machine-result'>>(await dashboardClient(home.localPort), '/control');
  testContext.after(() => control.ws.terminate());
  control.ws.send(JSON.stringify({ type: 'wake-machine', requestId: 'wake-1', machineId: 'desk-top', wakeCommand: ['touch', path.join(home.folder, 'from-a-browser')] }));
  return waitForMessage(control, (frame) => frame.type === 'wake-machine-result', 'the wake is answered');
}

function registerMachinePowerTests(linkedPair: () => LinkedPair): void {
  const viewOf = async (testContext: TestContext) => (await listMachines(testContext, linkedPair().home)).find(({ entry }) => entry.id === 'desk-top') ?? assert.fail('the desktop is not linked');
  const waitForState = (testContext: TestContext, wantedState: string) => waitFor(async () => (await viewOf(testContext)).state === wantedState, `the desktop is ${wantedState}`, LINK_DEADLINE_MS);

  async function withPowerSwitch(testContext: TestContext) {
    const pair = linkedPair();
    const power = installPowerSwitch(pair.home, pair.desktop, SECRET_ARGUMENT);
    await waitForState(testContext, 'connected');
    await stopDesktopProcess(pair.desktopProcess);
    await waitForState(testContext, 'unreachable');
    testContext.after(async () => {
      setPower(pair.home, {});
      await power.stopStarted();
      pair.desktopProcess = await startDesktopProcess(pair.desktop);
      await waitForState(testContext, 'connected');
    });
    return { ...power, home: pair.home, dashboard: await openDashboard(testContext, pair.home.localPort) };
  }

  test('work sent to a machine that is off turns it on once and then runs, and a wake that fails says why and starts nothing', async (testContext) => {
    const { home, dashboard, ranCommands, commandOf, brokenCommands } = await withPowerSwitch(testContext);
    const agentLogPath = installFakeClaude(linkedPair().desktop);
    fs.rmSync(agentLogPath, { force: true });
    const post = verbsOf(runningParent(linkedPair(), testContext).parent, linkedPair());
    const warned = testContext.mock.method(console, 'warn', () => {});
    const waitUntilWakeable = (canWake: boolean) => waitFor(() => dashboard.changes().at(-1)?.machine.canWake === canWake, `the dashboard hears canWake ${canWake}`, LINK_DEADLINE_MS);

    for (const { power, reason } of [
      { power: { wakeCommand: brokenCommands.exits, wakeDeadlineSeconds: 60 }, reason: /its wake command exited with code 3/ },
      { power: { wakeCommand: brokenCommands.hangs, wakeDeadlineSeconds: 2 }, reason: /it did not link within 2 s/ },
      { power: { wakeCommand: [path.join(home.folder, SECRET_ARGUMENT)], wakeDeadlineSeconds: 60 }, reason: /its wake command could not start \(ENOENT\)/ },
    ]) {
      setPower(home, power);
      await waitFor(async () => (await viewOf(testContext)).entry.wakeDeadlineSeconds === power.wakeDeadlineSeconds, 'the edited entry applies', LINK_DEADLINE_MS);
      await waitUntilWakeable(true);
      const refused = await post('spawn', { prompt: 'Build the index', machine: 'Desk Top' });
      assert.equal(refused.status, 503, JSON.stringify(refused.body));
      assert.match(refused.body.error, reason);
      await dashboard.waitForFrame((frame) => frame.type === 'machine-changed' && frame.machine.reason?.code === 'wake-failed' && reason.test(frame.machine.reason.detail ?? '') && frame.machine.canWake, 'the machine line says why');
    }
    assert.ok(!brokenCommands.isHanging(), 'a command past its deadline is killed');
    assert.equal(ranCommands().length, 2, 'each command that could start ran once');

    setPower(home, { wakeCommand: commandOf('wake'), wakeDeadlineSeconds: 90 });
    await waitFor(async () => (await viewOf(testContext)).entry.wakeDeadlineSeconds === 90, 'the edited entry applies', LINK_DEADLINE_MS);
    const [spawned, woken] = await Promise.all([post('spawn', { prompt: 'Build the index', name: 'woken', machine: 'Desk Top' }), askToWake(testContext, home)]);
    assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
    assert.equal(woken.ok, true, JSON.stringify(woken));
    assert.deepEqual(ranCommands().slice(2), ['wake'], 'two askers share one wake');
    assert.ok(!fs.existsSync(path.join(home.folder, 'from-a-browser')), 'a browser cannot name the command');
    assert.ok(dashboard.changes().some(({ machine }) => machine.state === 'waking'));
    assert.deepEqual((await post('close', { child: 'woken agent', discard: true })).body, { ok: true, closed: spawned.body.sessionId });

    const shown = JSON.stringify([dashboard.received, await viewOf(testContext), warned.mock.calls.map((call) => call.arguments)]);
    assert.ok(!shown.includes(SECRET_ARGUMENT), 'no argument leaves this machine or reaches the log');
  });

  test('an idle machine is put to sleep, not while a session works or a view is open, and a scheduled wake turns it on again, across a restart of the home server', async (testContext) => {
    const pair = linkedPair();
    const { home, dashboard, ranCommands, commandOf } = await withPowerSwitch(testContext);
    installFakeClaude(pair.desktop);
    const dueAt = Date.now() + 5 * HOUR_MS;
    fs.writeFileSync(path.join(pair.desktop.folder, 'wakes.json'), JSON.stringify({ version: 2, lastWakeNumber: 1, wakes: [{ id: 'w1', sessionId: 'desktop-renderer', schedule: { kind: 'at', fireAt: dueAt }, text: 'nightly check', setAt: Date.now(), nextFireAt: dueAt, status: 'pending', origin: 'agent' }] }));
    const time = advanceableTime(testContext);
    const { waitForCheck } = quickPowerChecks(testContext);
    setPower(home, { wakeCommand: commandOf('wake'), wakeDeadlineSeconds: 120, sleepCommand: commandOf('sleep'), idleSleepMinutes: 1 });
    await waitFor(async () => (await viewOf(testContext)).entry.idleSleepMinutes === 1, 'the edited entry applies', LINK_DEADLINE_MS);
    const post = verbsOf(runningParent(pair, testContext).parent, pair);
    const spawned = await post('spawn', { prompt: 'Build the index', name: 'busy', machine: 'Desk Top' });
    assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
    assert.equal((await viewOf(testContext)).info?.nextSessionWakeAt, dueAt);

    const assertStaysOn = async (label: string) => {
      await waitForCheck();
      time.advance(61_000);
      await waitForCheck();
      assert.deepEqual(ranCommands(), ['wake'], label);
    };
    await assertStaysOn('a machine with a live child stays on');
    const viewer = await openViewer(testContext, home.localPort, null);
    const framePath = (await viewer.askForPath('desk-top')).path ?? '';
    const { token } = JSON.parse((await viewer.load(`${framePath}control-token`, PAGE_FETCH)).text);
    const view = new WebSocket(`ws://127.0.0.1:${home.localPort}${framePath}control?token=${encodeURIComponent(token)}`, { origin: 'null' });
    testContext.after(() => view.terminate());
    await new Promise((resolve, reject) => { view.once('open', resolve); view.once('error', reject); });
    assert.equal((await post('close', { child: 'busy agent', discard: true })).status, 200);
    await assertStaysOn('a machine with an open view stays on');
    view.terminate();
    const alertCount = dashboard.alerts().length;
    await waitForCheck();
    assert.deepEqual(ranCommands(), ['wake'], 'a machine is not slept before its idle time');
    time.advance(61_000);
    await waitForState(testContext, 'asleep');
    await waitFor(() => ranCommands().at(-1) === 'sleep-done', 'the machine is off', LINK_DEADLINE_MS);
    await dashboard.waitForHeader('asleep', null);
    await waitForCheck();
    const asleep = await viewOf(testContext);
    assert.deepEqual([asleep.state, asleep.problem, asleep.sessions.length > 0], ['asleep', null, true], 'it sleeps quietly and its rows stay');
    assert.equal(dashboard.alerts().length, alertCount);

    await restartHomeBackend(pair, { whileStopped: () => {} });
    await waitForCheck();
    assert.equal((await viewOf(testContext)).state, 'asleep', 'it still sleeps after a restart of the home server');
    const nowMs = testContext.mock.method(clock, 'nowMs', () => dueAt - 180_000);
    await waitForCheck();
    assert.equal((await viewOf(testContext)).state, 'asleep', 'it is not woken long before its session is due');
    nowMs.mock.mockImplementation(() => dueAt - 121_000);
    await waitForState(testContext, 'connected');
    assert.deepEqual(ranCommands(), ['wake', 'sleep', 'sleep-done', 'wake']);
  });

  test('a sleep that fails says why on the line of a machine that stays usable, until a later sleep works or its fields change', async (testContext) => {
    const { home, dashboard, ranCommands, commandOf, repairSleep } = await withPowerSwitch(testContext);
    installFakeClaude(linkedPair().desktop);
    testContext.mock.method(console, 'warn', () => {});
    const time = advanceableTime(testContext);
    const { waitForCheck } = quickPowerChecks(testContext);
    const post = verbsOf(runningParent(linkedPair(), testContext).parent, linkedPair());
    const power = { wakeCommand: commandOf('wake'), wakeDeadlineSeconds: 120, sleepCommand: commandOf('sleep-when-repaired'), idleSleepMinutes: 1 };
    const headersSince = (frameCount: number) => dashboard.changes().slice(frameCount).map(({ machine }) => machine);
    const reasonShown = () => dashboard.changes().at(-1)?.machine.reason ?? null;
    const idleUntilRan = async (command: string) => {
      const ranCount = ranCommands().length;
      await waitForCheck();
      time.advance(61_000);
      await waitFor(() => ranCommands().slice(ranCount).includes(command), `${command} ran`, LINK_DEADLINE_MS);
    };
    const exitReason = { code: 'sleep-failed', detail: 'its sleep command exited with code 3' };

    setPower(home, power);
    await waitFor(async () => (await viewOf(testContext)).entry.idleSleepMinutes === 1, 'the edited entry applies', LINK_DEADLINE_MS);
    assert.equal((await askToWake(testContext, home)).ok, true);
    const alertCount = dashboard.alerts().length;
    await idleUntilRan('sleep-when-repaired');
    await waitFor(() => reasonShown()?.code === 'sleep-failed', 'the line says that the sleep failed', LINK_DEADLINE_MS);
    assert.deepEqual(dashboard.changes().at(-1)?.machine, {
      id: 'desk-top', name: 'Desk Top', state: 'connected', reason: exitReason,
      isPartial: false, canWake: false, negotiatedProtocol: MACHINE_LINK_PROTOCOL_VERSION,
    });
    const spawned = await post('spawn', { prompt: 'Build the index', name: 'after', machine: 'Desk Top' });
    assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
    assert.equal((await post('close', { child: 'after agent', discard: true })).status, 200);

    const frameCount = dashboard.changes().length;
    await idleUntilRan('sleep-when-repaired');
    await settle(12_000);
    assert.ok(headersSince(frameCount).every(({ state, reason }) => state === 'connected' && reason?.detail === exitReason.detail), 'a retry that fails the same way changes nothing on the line');

    repairSleep();
    await idleUntilRan('sleep-done');
    await waitForState(testContext, 'asleep');
    await waitFor(() => dashboard.changes().at(-1)?.machine.state === 'asleep', 'the line reads asleep', LINK_DEADLINE_MS);
    assert.ok(headersSince(frameCount).every(({ state }) => state === 'connected' || state === 'asleep'), 'a retry that works reads asleep at once');
    assert.equal(reasonShown(), null);
    assert.equal((await askToWake(testContext, home)).ok, true);

    setPower(home, { ...power, sleepCommand: commandOf('idles') });
    await idleUntilRan('idles');
    time.advance(60_000);
    await waitFor(() => reasonShown()?.detail === 'its sleep command ended, but the machine stayed on', 'a sleep that did nothing says so', LINK_DEADLINE_MS);
    assert.equal((await viewOf(testContext)).state, 'connected');
    setPower(home, { ...power, sleepCommand: commandOf('idles'), idleSleepMinutes: 2 });
    await waitFor(() => reasonShown() === null, 'an edit of the sleep fields clears the note', LINK_DEADLINE_MS);
    assert.equal(dashboard.alerts().length, alertCount);
    assert.ok(!JSON.stringify(dashboard.received).includes(SECRET_ARGUMENT));
  });
}

export { registerMachinePowerTests };
