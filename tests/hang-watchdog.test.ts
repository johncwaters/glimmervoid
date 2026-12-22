import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import fs, { readFileSync as namedReadFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { execFileSync, setSyncExecObserver } from '../server/child-process-safe.ts';
import {
  BLOCKING_CALL_SLOT_BYTES,
  HangWatchdogStoreFile,
  buildStallTelemetryProperties,
  createBlockingCallSlotWriter,
  createHangDetector,
  readBlockingCallFromBuffer,
  shouldStampHangTick,
} from '../server/core/hang-watchdog-core.ts';
import type { HangObservation } from '../server/core/hang-watchdog-core.ts';
import { startHangWatchdog } from '../server/hang-watchdog.ts';
import type { SyncExecObserver } from '../server/hang-watchdog.ts';
import { packageRoot } from '../server/runtime-paths.ts';
import { createTelemetry } from '../server/telemetry.ts';
import { TELEMETRY_EVENT_SCHEMAS } from '../shared/contracts/telemetry.ts';

function makeStorePath(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(process.env.GLIMMERVOID_HOME ?? os.tmpdir(), prefix));
  return path.join(directory, 'hang-watchdog.json');
}

function spinMainThreadForWatchdogTest(durationMs: number): number {
  const end = Date.now() + durationMs;
  let accumulator = 0;
  while (Date.now() < end) accumulator += Math.sqrt(accumulator + 1);
  return accumulator;
}

function waitForCondition(predicate: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = setInterval(() => {
      if (predicate()) {
        clearInterval(poll);
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(poll);
        reject(new Error(`condition timed out after ${timeoutMs}ms`));
      }
    }, 20);
  });
}

function waitForReady(ready: Promise<void>, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`watchdog worker did not become ready within ${timeoutMs}ms`)), timeoutMs);
    ready.then(() => {
      clearTimeout(timer);
      resolve();
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test('the watchdog worker catches a real main-thread JS spin loop, captures its stack, persists it, and logs on recovery', async function exerciseSpinStall() {
  const storeFilePath = makeStorePath('watchdog-spin-');
  const warnings: string[] = [];
  const observations: Array<{ observation: HangObservation; isPreviousRun: boolean }> = [];
  const watchdog = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    heartbeatIntervalMs: 30,
    checkIntervalMs: 30,
    stallThresholdMs: 120,
    hangThresholdMs: 350,
    fastTickWindowMs: 500,
    slowTickIntervalMs: 300,
    captureDeadlineMs: 600,
    isDebuggerAttached: () => false,
    onObservation: (observation, context) => observations.push({ observation, isPreviousRun: context.isPreviousRun }),
    logger: { warn: (line: string) => warnings.push(line) },
  });
  assert.equal(watchdog.isActive, true);
  assert.equal(fs.readFileSync === namedReadFileSync, true, 'syncBuiltinESMExports must keep named ESM fs imports wrapped');
  try {
    await waitForReady(watchdog.ready);
    const spinResult = spinMainThreadForWatchdogTest(600);
    assert.ok(spinResult > 0);
    await waitForCondition(() => observations.length > 0, 3000);
    const [{ observation, isPreviousRun }] = observations;
    assert.equal(isPreviousRun, false);
    assert.equal(observation.status, 'recovered');
    assert.equal(observation.tier, 'hang');
    assert.ok(observation.durationMs >= 350, `expected hang duration >= 350ms, got ${observation.durationMs}`);
    assert.ok(observation.stackFrames.length > 0, 'expected inspector capture to record JS frames during spin');
    assert.equal(observation.stackFrames[0]?.function, 'spinMainThreadForWatchdogTest', `expected spinning function at top of ${JSON.stringify(observation.stackFrames)}`);
    assert.equal(observation.stackFrames[0]?.filename, 'tests/hang-watchdog.test.ts');
    assert.equal(observation.stackFrames[0]?.in_app, true);
    assert.ok(warnings.some((line) => line.includes('[hang-watchdog]') && line.includes('topFrame=spinMainThreadForWatchdogTest@tests/hang-watchdog.test.ts:')));

    const persisted = HangWatchdogStoreFile.parse(JSON.parse(fs.readFileSync(storeFilePath, 'utf8')));
    assert.equal(persisted.observations.length, 1);
    assert.equal(persisted.observations[0].status, 'recovered');

    const telemetryPayload = buildStallTelemetryProperties(observation);
    assert.equal(telemetryPayload.tier, 'hang');
    assert.equal(telemetryPayload.recovered, true);
    assert.equal(telemetryPayload.top_frame_function, 'spinMainThreadForWatchdogTest');
    assert.equal(telemetryPayload.top_frame_file, 'tests/hang-watchdog.test.ts');
    assert.equal(JSON.stringify(telemetryPayload).includes(packageRoot), false);
  } finally {
    await watchdog.stop();
  }
  assert.equal(watchdog.isActive, false);
});

test('a timer-callback JS spin and a sync-fs stall both report the real app frame instead of listOnTimeout or watchdog wrappers', async () => {
  const storeFilePath = makeStorePath('watchdog-top-frame-');
  const readTargetPath = path.join(path.dirname(storeFilePath), 'payload.txt');
  fs.writeFileSync(readTargetPath, 'x'.repeat(256 * 1024));
  const warnings: string[] = [];
  const observations: HangObservation[] = [];
  const watchdog = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    heartbeatIntervalMs: 30,
    checkIntervalMs: 30,
    stallThresholdMs: 120,
    hangThresholdMs: 1200,
    captureDeadlineMs: 800,
    isDebuggerAttached: () => false,
    onObservation: (observation) => observations.push(observation),
    logger: { warn: (line: string) => warnings.push(line) },
  });

  function readSlowConfigLoopInWatchdogTest(durationMs: number): number {
    const end = Date.now() + durationMs;
    let totalBytes = 0;
    while (Date.now() < end) totalBytes += fs.readFileSync(readTargetPath, 'utf8').length;
    return totalBytes;
  }

  try {
    await waitForReady(watchdog.ready);
    await new Promise<void>((resolve) => {
      setTimeout(function spinInsideTimerCallback() {
        const end = Date.now() + 500;
        while (Date.now() < end) Math.sqrt(Math.random());
        resolve();
      }, 20);
    });
    await waitForCondition(() => observations.length >= 1, 3000);
    const spinObservation = observations[0];
    assert.equal(spinObservation.stackFrames[0]?.function, 'spinInsideTimerCallback', `expected timer spin frame at top of ${JSON.stringify(spinObservation.stackFrames)}`);
    const spinTelemetry = buildStallTelemetryProperties(spinObservation);
    assert.equal(spinTelemetry.top_frame_function, 'spinInsideTimerCallback');
    assert.equal(spinTelemetry.top_frame_file, 'tests/hang-watchdog.test.ts');
    assert.ok(warnings.some((line) => line.includes('topFrame=spinInsideTimerCallback@tests/hang-watchdog.test.ts:')), `expected spin topFrame warning in ${JSON.stringify(warnings)}`);

    const bytesRead = readSlowConfigLoopInWatchdogTest(500);
    assert.ok(bytesRead > 0);
    await waitForCondition(() => observations.length >= 2, 3000);
    const syncFsObservation = observations[1];
    assert.equal(syncFsObservation.blockingCall?.api, 'fs.readFileSync');
    const syncFsTelemetry = buildStallTelemetryProperties(syncFsObservation);
    assert.equal(syncFsTelemetry.top_frame_function, 'readSlowConfigLoopInWatchdogTest', `expected app caller over watchdog wrapper in ${JSON.stringify(syncFsObservation.stackFrames)}`);
    assert.equal(syncFsTelemetry.top_frame_file, 'tests/hang-watchdog.test.ts');
    assert.ok(warnings.some((line) => line.includes('topFrame=readSlowConfigLoopInWatchdogTest@tests/hang-watchdog.test.ts:')), `expected sync-fs caller warning in ${JSON.stringify(warnings)}`);

    const wrappedObservation: HangObservation = {
      ...syncFsObservation,
      stackFrames: [
        { platform: 'node:javascript', function: 'readFileSync', filename: 'node:fs', lineno: 433, colno: 22, in_app: false },
        { platform: 'node:javascript', function: 'trackBlockingCall', filename: 'server/hang-watchdog.ts', lineno: 88, colno: 35, in_app: true },
        { platform: 'node:javascript', function: 'wrappedSyncFs', filename: 'server/hang-watchdog.ts', lineno: 109, colno: 32, in_app: true },
        { platform: 'node:javascript', function: 'loadAppConfig', filename: 'server/config-store.ts', lineno: 40, colno: 12, in_app: true },
      ],
    };
    const wrappedTelemetry = buildStallTelemetryProperties(wrappedObservation);
    assert.equal(wrappedTelemetry.top_frame_function, 'loadAppConfig');
    assert.equal(wrappedTelemetry.top_frame_file, 'server/config-store.ts');
    assert.equal(wrappedTelemetry.top_frame_line, 40);

    const execShimObservation: HangObservation = {
      ...syncFsObservation,
      stackFrames: [
        { platform: 'node:javascript', function: 'execFileSync', filename: 'node:child_process', lineno: 951, colno: 3, in_app: false },
        { platform: 'node:javascript', function: 'trackBlockingCall', filename: 'server/hang-watchdog.ts', lineno: 98, colno: 12, in_app: true },
        { platform: 'node:javascript', function: 'wrappedSyncExec', filename: 'server/hang-watchdog.ts', lineno: 326, colno: 12, in_app: true },
        { platform: 'node:javascript', function: 'execFileSync', filename: 'server/child-process-safe.ts', lineno: 205, colno: 34, in_app: true },
        { platform: 'node:javascript', function: 'probeGitVersion', filename: 'server/git/git-workspace.ts', lineno: 907, colno: 10, in_app: true },
      ],
    };
    const execShimTelemetry = buildStallTelemetryProperties(execShimObservation);
    assert.equal(execShimTelemetry.top_frame_function, 'probeGitVersion');
    assert.equal(execShimTelemetry.top_frame_file, 'server/git/git-workspace.ts');

    const wrapperOnlyTelemetry = buildStallTelemetryProperties({
      ...syncFsObservation,
      stackFrames: [
        { platform: 'node:javascript', function: 'wrappedSyncFs', filename: 'server/hang-watchdog.ts', lineno: 117, colno: 12, in_app: true },
      ],
    });
    assert.equal(wrapperOnlyTelemetry.top_frame_function, undefined);
  } finally {
    await watchdog.stop();
  }
});

test('the watchdog reads a blocked sync call from shared memory and overlapping watchdogs do not clobber each other', async () => {
  const storeFilePathA = makeStorePath('watchdog-sync-a-');
  const storeFilePathB = makeStorePath('watchdog-sync-b-');
  const observationsB: HangObservation[] = [];
  let registeredObserver: SyncExecObserver | null = null;
  const watchdogA = startHangWatchdog({
    storeFilePath: storeFilePathA,
    packageRoot,
    env: {},
    heartbeatIntervalMs: 30,
    checkIntervalMs: 30,
    stallThresholdMs: 100,
    hangThresholdMs: 400,
    captureDeadlineMs: 800,
    isDebuggerAttached: () => false,
    registerSyncExecObserver: (observer) => { registeredObserver = observer; },
    logger: { warn: () => {} },
  });
  const watchdogB = startHangWatchdog({
    storeFilePath: storeFilePathB,
    packageRoot,
    env: {},
    heartbeatIntervalMs: 30,
    checkIntervalMs: 30,
    stallThresholdMs: 100,
    hangThresholdMs: 400,
    captureDeadlineMs: 150,
    isDebuggerAttached: () => false,
    registerSyncExecObserver: (observer) => { registeredObserver = observer; },
    onObservation: (observation) => observationsB.push(observation),
    logger: { warn: () => {} },
  });
  try {
    await waitForReady(watchdogA.ready);
    await waitForReady(watchdogB.ready);
    await watchdogA.stop();
    assert.ok(registeredObserver !== null, 'stopping older watchdog must not clear active replacement observer');
    const observeSyncExec: SyncExecObserver = registeredObserver;
    observeSyncExec('/usr/bin/git', () => spinMainThreadForWatchdogTest(300));
    await waitForCondition(() => observationsB.length > 0, 3000);
    const [observation] = observationsB;
    assert.equal(observation.blockingCall?.api, 'child_process.execFileSync:git');
    assert.equal(observation.blockingCall?.label, 'git');
    const telemetryPayload = buildStallTelemetryProperties(observation);
    assert.equal(telemetryPayload.blocking_call, 'child_process.execFileSync:git');
  } finally {
    await watchdogA.stop();
    await watchdogB.stop();
  }
  assert.equal(registeredObserver, null, 'stopping the active owner must clear the sync exec observer');
});

test('clean stop right after recovery does not strand the stall as unrecovered and exits without waiting for captureDeadlineMs', async () => {
  const storeFilePath = makeStorePath('watchdog-stop-race-');
  const watchdog = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    heartbeatIntervalMs: 30,
    checkIntervalMs: 30,
    stallThresholdMs: 100,
    hangThresholdMs: 600,
    captureDeadlineMs: 1200,
    isDebuggerAttached: () => false,
    logger: { warn: () => {} },
  });
  await waitForReady(watchdog.ready);
  spinMainThreadForWatchdogTest(220);
  await new Promise((resolve) => setTimeout(resolve, 40));
  const stopStartedAt = Date.now();
  await watchdog.stop();
  const stopElapsedMs = Date.now() - stopStartedAt;
  assert.ok(stopElapsedMs < 400, `expected stop() to finish without waiting for captureDeadlineMs, took ${stopElapsedMs}ms`);

  const persisted = HangWatchdogStoreFile.parse(JSON.parse(fs.readFileSync(storeFilePath, 'utf8')));
  assert.equal(persisted.observations.length, 1);
  assert.notEqual(persisted.observations[0].status, 'active');

  const nextBootReports: HangObservation[] = [];
  const nextBoot = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    isDebuggerAttached: () => false,
    onObservation: (observation) => nextBootReports.push(observation),
    logger: { warn: () => {} },
  });
  await nextBoot.stop();
  assert.equal(nextBootReports.length, 0);
});

test('unrecovered hangs from a prior run are reported once on next boot even when the PID matches', async () => {
  const storeFilePath = makeStorePath('watchdog-prev-');
  const priorObservation: HangObservation = {
    id: `${process.pid}:1700000000000:1`,
    runId: 'prior-run-same-pid',
    pid: process.pid,
    tier: 'hang',
    status: 'active',
    startedAtMs: 1_700_000_000_000,
    detectedAtMs: 1_700_000_010_000,
    lastTickAtMs: 1_700_000_040_000,
    durationMs: 40_000,
    recoveredAtMs: null,
    blockingCall: { api: 'fs.readFileSync', label: '/home/alice/secret/file.txt', ageMs: 39_500 },
    stackFrames: [{
      platform: 'node:javascript',
      function: 'loadState',
      filename: 'server/example.ts',
      lineno: 42,
      colno: 5,
      in_app: true,
    }],
    sampleCount: 12,
  };
  const sleepEndedObservation: HangObservation = {
    ...priorObservation,
    id: `${process.pid}:1700000050000:2`,
    status: 'ended-by-sleep',
  };
  fs.writeFileSync(storeFilePath, JSON.stringify({ version: 1, observations: [priorObservation, sleepEndedObservation] }, null, 2));

  const reportedFirst: Array<{ observation: HangObservation; isPreviousRun: boolean }> = [];
  const warnings: string[] = [];
  const firstBoot = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    isDebuggerAttached: () => false,
    onObservation: (observation, context) => reportedFirst.push({ observation, isPreviousRun: context.isPreviousRun }),
    logger: { warn: (line: string) => warnings.push(line) },
  });
  await firstBoot.stop();

  assert.equal(reportedFirst.length, 1);
  assert.equal(reportedFirst[0].isPreviousRun, true);
  assert.equal(reportedFirst[0].observation.status, 'reported-unrecovered');
  assert.equal(reportedFirst[0].observation.blockingCall?.api, 'fs.readFileSync');
  assert.ok(warnings.some((line) => line.includes('[hang-watchdog]') && line.includes('fs.readFileSync(file.txt)')));
  assert.equal(warnings.some((line) => line.includes('/home/alice')), false);

  const telemetryPayload = buildStallTelemetryProperties(reportedFirst[0].observation);
  assert.equal(telemetryPayload.recovered, false);
  assert.equal(telemetryPayload.blocking_call, 'fs.readFileSync');
  assert.equal(JSON.stringify(telemetryPayload).includes('alice'), false);
  assert.equal(JSON.stringify(telemetryPayload).includes('secret'), false);

  const reportedSecond: HangObservation[] = [];
  const secondBoot = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    isDebuggerAttached: () => false,
    onObservation: (observation) => reportedSecond.push(observation),
    logger: { warn: () => {} },
  });
  await secondBoot.stop();
  assert.equal(reportedSecond.length, 0);
});

test('detector discards sleep gaps, throttles hang ticks after 60s, and respects disable guards', async () => {
  const detector = createHangDetector({
    checkIntervalMs: 1000,
    stallThresholdMs: 3000,
    hangThresholdMs: 10_000,
    fastTickWindowMs: 60_000,
    slowTickIntervalMs: 30_000,
  }, 10_000, 0);

  assert.equal(detector.onTick(13_000, 3000).kind, 'stall-detected');
  assert.equal(detector.onTick(20_000, 10_000).kind, 'escalated-to-hang');
  assert.equal(detector.onTick(21_000, 11_000).kind, 'hang-tick');
  assert.equal(shouldStampHangTick({ nowMs: 79_000, hangStartedAtMs: 20_000, lastStampedAtMs: 78_000, fastTickWindowMs: 60_000, slowTickIntervalMs: 30_000 }), true);
  assert.equal(shouldStampHangTick({ nowMs: 85_000, hangStartedAtMs: 20_000, lastStampedAtMs: 79_000, fastTickWindowMs: 60_000, slowTickIntervalMs: 30_000 }), false);
  assert.equal(shouldStampHangTick({ nowMs: 109_000, hangStartedAtMs: 20_000, lastStampedAtMs: 79_000, fastTickWindowMs: 60_000, slowTickIntervalMs: 30_000 }), true);

  const wallJumpWithPausedMonotonic = detector.onTick(51_000, 11_100);
  assert.equal(wallJumpWithPausedMonotonic.kind, 'ended-by-sleep');
  assert.equal(detector.onHeartbeat(51_200, 11_300).kind, 'none');

  const slotBuffer = new SharedArrayBuffer(BLOCKING_CALL_SLOT_BYTES);
  const writer = createBlockingCallSlotWriter(slotBuffer);
  writer.publish('fs.statSync', '/var/log/very/deep/path/file.json', 1000);
  assert.deepEqual(readBlockingCallFromBuffer(slotBuffer, 1250), { api: 'fs.statSync', label: '/var/log/very/deep/path/file.json', ageMs: 250 });
  writer.clear();
  assert.equal(readBlockingCallFromBuffer(slotBuffer, 1300), null);

  const disabledByEnv = startHangWatchdog({
    storeFilePath: makeStorePath('watchdog-off-'),
    packageRoot,
    env: { GLIMMERVOID_HANG_WATCHDOG: '0' },
    isDebuggerAttached: () => false,
  });
  assert.equal(disabledByEnv.isActive, false);
  await disabledByEnv.stop();

  const disabledByDebugger = startHangWatchdog({
    storeFilePath: makeStorePath('watchdog-dbg-'),
    packageRoot,
    env: {},
    isDebuggerAttached: () => true,
  });
  assert.equal(disabledByDebugger.isActive, false);
  await disabledByDebugger.stop();
});

test('real execFileSync blocking syscall is captured via setSyncExecObserver and emitted through privacy-scrubbed telemetry', async () => {
  const storeFilePath = makeStorePath('watchdog-exec-');
  const sentBodies: string[] = [];
  const telemetry = createTelemetry({
    config: {},
    env: {},
    fetchFn: (_input, init) => {
      sentBodies.push(String(init?.body));
      return Promise.resolve(new Response('{}', { status: 200 }));
    },
    stateFilePath: path.join(path.dirname(storeFilePath), 'telemetry.json'),
    packageRoot,
    version: '9.9.9',
    installFlavor: 'clone',
    isDevInstall: true,
    logger: { warn: () => {}, log: () => {} },
  });
  const observations: HangObservation[] = [];
  const watchdog = startHangWatchdog({
    storeFilePath,
    packageRoot,
    env: {},
    heartbeatIntervalMs: 30,
    checkIntervalMs: 30,
    stallThresholdMs: 100,
    hangThresholdMs: 500,
    captureDeadlineMs: 140,
    isDebuggerAttached: () => false,
    registerSyncExecObserver: setSyncExecObserver,
    onObservation: (observation) => {
      observations.push(observation);
      telemetry.capture('server_event_loop_stall', buildStallTelemetryProperties(observation));
    },
    logger: { warn: () => {} },
  });
  try {
    await waitForReady(watchdog.ready);
    execFileSync(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)']);
    await waitForCondition(() => observations.length > 0, 3000);
    await telemetry.flush();
    const [observation] = observations;
    assert.match(observation.blockingCall?.api ?? '', /^child_process\.execFileSync:node/);
    assert.equal(sentBodies.length, 1);
    const [sentEvent] = JSON.parse(sentBodies[0]).batch;
    assert.equal(sentEvent.event, 'server_event_loop_stall');
    assert.equal(sentEvent.properties.recovered, true);
    assert.match(sentEvent.properties.blocking_call, /^child_process\.execFileSync:node/);
    assert.equal(sentBodies[0].includes(packageRoot), false);
    assert.equal(TELEMETRY_EVENT_SCHEMAS.server_event_loop_stall.safeParse({
      tier: 'stall',
      duration_ms: 350,
      recovered: true,
      blocking_call: '/home/alice/secret',
    }).success, false);
    assert.equal(TELEMETRY_EVENT_SCHEMAS.server_event_loop_stall.safeParse({
      tier: 'stall',
      duration_ms: 350,
      recovered: true,
      extra_path: '/home/alice/secret',
    }).success, false);
  } finally {
    await watchdog.stop();
    await telemetry.stop();
  }
});
