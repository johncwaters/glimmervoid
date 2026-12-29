import './helpers/isolate-home.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import http from 'node:http';
import { createBackend } from '../server/backend/backend.ts';
import { createBackendUpdateCheck } from '../server/backend/backend-update.ts';
import { createUpdateApplyLane } from '../server/update-apply.ts';
import { startBackendIdleRestart, startIdleRestart } from '../server/idle-restart-wiring.ts';
import type { ImmediateRestartOutcome } from '../server/idle-restart-wiring.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { settleBackendShutdown } from './helpers/lanes.ts';
import { STATES } from '../shared/states.ts';
import type { SessionState } from '../shared/states.ts';
import { glimmervoidHomeDir } from '../server/config-store.ts';
import { sendInstallReport } from '../server/install-report.ts';
import { checkForUpdate } from '../server/update-check.ts';
import type { UpdateCheckStatus } from '../server/update-check.ts';
import type { UpdateDownloadReport, UpdateInstallReport } from '../shared/contracts/update-journal.ts';
import type { UpdateStatus } from '../shared/contracts/control-messages.ts';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

function releaseFetch(tagName: string): typeof fetch {
  return (async () => Response.json({ tag_name: tagName, body: '' })) as typeof fetch;
}

function checkedStatus(latest: string): UpdateCheckStatus {
  return {
    updateAvailable: true,
    current: '1.0.0',
    latest,
    currentSha: null,
    latestSha: null,
    releaseUrl: null,
    command: 'glimmervoid-update',
    flavor: 'binary',
    channel: 'release',
    reason: null,
    deprecation: null,
    installedBranch: null,
    upstream: null,
    isTreeClean: null,
    lastCheckAt: 0,
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('the first check after updating to 1.0.0 reports 2.0.0 even though the saved answer from before the update named 1.0.0', async () => {
  const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-delivery-'));
  const homeDir = glimmervoidHomeDir();
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(homeDir, 'update-check.json'), JSON.stringify({
    lastCheckAt: Date.now(),
    channel: 'release',
    latestVersion: '1.0.0',
    latestSha: null,
    releaseSource: 'github-latest-release',
    reason: null,
    installedVersion: '0.9.0',
    deprecation: null,
  }));
  try {
    const status = await checkForUpdate({ currentVersion: '1.0.0', fetchFn: releaseFetch('v2.0.0'), packageRoot });
    assert.equal(status.latest, '2.0.0');
    assert.equal(status.updateAvailable, true);
  } finally {
    fs.rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('a server with no dashboard tab open checks again every 15 minutes', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let checkCount = 0;
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: '1.0.0',
    platform: 'linux',
    checkForUpdate: async () => {
      checkCount += 1;
      return checkedStatus('1.0.0');
    },
    broadcastControl: () => {},
    logger: { log: () => {} },
  });
  updateCheck.start();
  await settle();
  context.mock.timers.tick(FIFTEEN_MINUTES_MS);
  await settle();
  updateCheck.stop();
  assert.equal(checkCount, 2);
});

async function refuseGit(): Promise<never> {
  throw new Error('a binary install must not run git');
}

test('a release published while 2.0.0 waits for a restart replaces it, so one restart lands 3.0.0', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-supersede-'));
  const installDirectory = path.join(root, 'bin');
  fs.mkdirSync(installDirectory, { recursive: true });
  const versionFile = path.join(root, 'installed-version.txt');
  const publishedVersionFile = path.join(root, 'published-version.txt');
  fs.writeFileSync(versionFile, '1.0.0');
  fs.writeFileSync(publishedVersionFile, '2.0.0');
  const executablePath = path.join(installDirectory, 'glimmervoid');
  fs.writeFileSync(executablePath, `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(installDirectory, 'glimmervoid-update'), `#!/bin/sh\ncp ${JSON.stringify(publishedVersionFile)} ${JSON.stringify(versionFile)}\n`, { mode: 0o755 });
  const installRecordPath = path.join(root, 'update-install.json');
  const downloadReports: UpdateDownloadReport[] = [];
  let latestRelease = '2.0.0';
  const statusFor = (): UpdateStatus => ({ ...checkedStatus(latestRelease), platform: 'darwin', journalSummary: null, applyRefusal: null });
  const lane = createUpdateApplyLane({
    gitWorkspace: { fetchOrigin: refuseGit, mergeFastForwardTo: refuseGit, probeWorktreeDirty: refuseGit, removeWorktreeByPath: refuseGit, resetKeepTo: refuseGit, stageDetachedWorktree: refuseGit },
    packageRoot: path.join(root, 'snapshot'),
    journalPath: path.join(root, 'update-journal.json'),
    getUpdateStatus: statusFor,
    getUpdateChannel: () => 'release',
    installRecordPath,
    reportDownload: (report) => downloadReports.push(report),
    broadcastControl: () => {},
    logger: { log: () => {}, warn: () => {} },
    platform: 'darwin',
    standaloneExecutablePath: executablePath,
  });
  lane.startAfterListening({ listening: true, once: () => {}, removeListener: () => {} });
  try {
    const firstStaged = await lane.applyUpdate();
    assert.equal(firstStaged.ok, true, firstStaged.message);

    latestRelease = '3.0.0';
    fs.writeFileSync(publishedVersionFile, '3.0.0');
    const secondStaged = await lane.applyUpdate();
    assert.equal(secondStaged.ok, true, secondStaged.message);
    assert.equal(lane.getJournal().state, 'staged');
    assert.equal(lane.getJournal().toVersion, '3.0.0');
    assert.equal(fs.readFileSync(versionFile, 'utf8'), '3.0.0');

    const sameAgain = await lane.applyUpdate();
    assert.equal(sameAgain.reason, 'already-staged');

    latestRelease = '4.0.0';
    const notYetPublished = await lane.applyUpdate();
    assert.equal(notYetPublished.ok, false);
    assert.equal(lane.getJournal().state, 'staged', 'a failed newer download lost the update that was ready');
    assert.equal(lane.getJournal().toVersion, '3.0.0');

    await lane.handOffStagedUpdate();
    assert.equal(lane.getJournal().state, 'succeeded');
    assert.deepEqual(downloadReports.map(({ duration_ms: _durationMs, ...report }) => report), [
      { target_version: '2.0.0', outcome: 'ready', failure_kind: 'none', attempt: 1, replaced_waiting: false, kept_waiting: false },
      { target_version: '3.0.0', outcome: 'ready', failure_kind: 'none', attempt: 1, replaced_waiting: true, kept_waiting: false },
      { target_version: '4.0.0', outcome: 'failed', failure_kind: 'binaries-pending', attempt: 1, replaced_waiting: false, kept_waiting: true },
    ]);
    await lane.stop();

    const delivered: { report: UpdateInstallReport; eventId: string }[] = [];
    const startNext = (runningVersion: string, isReceived: boolean) => sendInstallReport({
      filePath: installRecordPath,
      runningVersion,
      deliver: async (report, eventId) => {
        delivered.push({ report, eventId });
        return isReceived;
      },
    });
    await startNext('2.0.0', false);
    await startNext('3.0.0', true);
    await startNext('3.0.0', true);
    assert.deepEqual(delivered.map(({ report }) => [report.outcome, report.failure_kind]), [['failed', 'old-version-running'], ['succeeded', 'none']]);
    assert.equal(delivered[0].eventId, delivered[1].eventId);

    for (const { contents, expected } of [
      { contents: { v: 1, id: delivered[0].eventId, targetVersion: '3.0.0', readyAtMs: 0, fieldFromALaterRelease: true }, expected: 'none' },
      { contents: { v: 1, id: delivered[0].eventId, targetVersion: '3.0.0', readyAtMs: 0, failureKind: 'kind-from-a-later-release' }, expected: 'other' },
    ]) {
      fs.writeFileSync(installRecordPath, JSON.stringify(contents));
      await startNext('3.0.0', true);
      assert.equal(delivered.at(-1)?.report.failure_kind, expected);
    }
  } finally {
    await lane.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a release whose download keeps failing is tried less and less often, not every 15 minutes', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let nowMs = 0;
  let downloadCount = 0;
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: '1.0.0',
    platform: 'linux',
    checkForUpdate: async () => checkedStatus('2.0.0'),
    getBinaryUpdaterPath: () => '/opt/glimmervoid-update',
    downloadUpdate: async () => {
      downloadCount += 1;
      return { ok: false, reason: 'build-failed', message: 'build failed' };
    },
    broadcastControl: () => {},
    logger: { log: () => {} },
    now: () => nowMs,
  });
  updateCheck.start();
  await settle();
  for (let checkNumber = 0; checkNumber < 96; checkNumber += 1) {
    nowMs += FIFTEEN_MINUTES_MS;
    context.mock.timers.tick(FIFTEEN_MINUTES_MS);
    await settle();
  }
  updateCheck.stop();
  assert.equal(downloadCount, 7);
});

test('a download broken by the machine sleeping is tried again at the next check, however often it happens', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let nowMs = 0;
  let downloadCount = 0;
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: '1.0.0',
    platform: 'darwin',
    checkForUpdate: async () => checkedStatus('2.0.0'),
    getBinaryUpdaterPath: () => '/opt/glimmervoid-update',
    downloadUpdate: async () => {
      downloadCount += 1;
      nowMs += 1_000_000;
      return { ok: false, reason: 'install failed', message: 'the connection was gone after the sleep' };
    },
    broadcastControl: () => {},
    logger: { log: () => {} },
    now: () => nowMs,
  });
  updateCheck.start();
  await settle();
  for (let checkNumber = 0; checkNumber < 5; checkNumber += 1) {
    nowMs += FIFTEEN_MINUTES_MS;
    context.mock.timers.tick(FIFTEEN_MINUTES_MS);
    await settle();
  }
  updateCheck.stop();
  assert.equal(downloadCount, 6);
});

test('a ready update restarts the server only once no agent is open and no dashboard is connected', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  let nowMs = 0;
  let sessionStates: SessionState[] = [STATES.IDLE];
  let openDashboardCount = 0;
  let restartCount = 0;
  const idleRestart = startIdleRestart({
    liveSessions: () => sessionStates.map((state) => ({ state, hasBackgroundWork: false })),
    openDashboardCount: () => openDashboardCount,
    restartOntoReadyUpdate: () => { restartCount += 1; return true; },
    now: () => nowMs,
    log: { log: () => {} },
  });
  async function passQuietMinutes(minutes: number): Promise<void> {
    for (let tickNumber = 0; tickNumber < minutes * 4; tickNumber += 1) {
      nowMs += 15_000;
      context.mock.timers.tick(15_000);
      await settle();
    }
  }
  await passQuietMinutes(20);
  assert.equal(restartCount, 0, 'an idle agent was restarted away');
  sessionStates = [STATES.DONE];
  openDashboardCount = 1;
  await passQuietMinutes(20);
  assert.equal(restartCount, 0, 'the server restarted under an open dashboard');
  openDashboardCount = 0;
  await passQuietMinutes(19);
  assert.equal(restartCount, 0, 'the server restarted before 20 minutes with nobody there');
  await passQuietMinutes(1);
  assert.equal(restartCount, 1);
  idleRestart.stop();

  await verifyKeeperSafeImmediateRestart(context);
});

function createFakeRestartSession(overrides: {
  state?: SessionState;
  hasLivePty?: boolean;
  isSandboxed?: boolean;
  ephemeral?: boolean;
  startPending?: Promise<unknown> | null;
  teardownPending?: boolean;
  canOutliveServer?: boolean;
} = {}) {
  return {
    state: overrides.state ?? STATES.RUNNING,
    hasBackgroundWork: false,
    hasLivePty: overrides.hasLivePty ?? true,
    isSandboxed: overrides.isSandboxed ?? false,
    ephemeral: overrides.ephemeral ?? false,
    _startPending: overrides.startPending ?? null,
    _teardownPending: () => overrides.teardownPending ?? false,
    _terminal: () => ({ canOutliveServer: () => overrides.canOutliveServer ?? true }),
  };
}

function createDiskBackedUpdateLane(root: string) {
  const installDirectory = path.join(root, 'bin');
  fs.mkdirSync(installDirectory, { recursive: true });
  const versionFile = path.join(root, 'installed-version.txt');
  fs.writeFileSync(versionFile, '1.0.0');
  const executablePath = path.join(installDirectory, 'glimmervoid');
  fs.writeFileSync(executablePath, `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(installDirectory, 'glimmervoid-update'), `#!/bin/sh\nprintf '2.0.0' > ${JSON.stringify(versionFile)}\n`, { mode: 0o755 });
  const lane = createUpdateApplyLane({
    gitWorkspace: { fetchOrigin: refuseGit, mergeFastForwardTo: refuseGit, probeWorktreeDirty: refuseGit, removeWorktreeByPath: refuseGit, resetKeepTo: refuseGit, stageDetachedWorktree: refuseGit },
    packageRoot: path.join(root, 'snapshot'),
    journalPath: path.join(root, 'update-journal.json'),
    getUpdateStatus: () => ({ ...checkedStatus('2.0.0'), platform: 'linux', journalSummary: null, applyRefusal: null }),
    getUpdateChannel: () => 'release',
    broadcastControl: () => {},
    logger: { log: () => {}, warn: () => {} },
    platform: 'linux',
    standaloneExecutablePath: executablePath,
  });
  lane.startAfterListening({ listening: true, once: () => {}, removeListener: () => {} });
  return lane;
}

async function verifyImmediateRestartEdgeCases(context: test.TestContext, lane: ReturnType<typeof createUpdateApplyLane>, root: string): Promise<void> {
  const keptSession = createFakeRestartSession();
  let blocker: ReturnType<typeof createFakeRestartSession> | null = createFakeRestartSession({ state: STATES.DORMANT, hasLivePty: false, startPending: Promise.resolve() });
  let nowMs = 0;
  let restartCount = 0;
  const idleFallthroughHandle = startBackendIdleRestart({
    allLiveSessions: () => (blocker ? [blocker] : []),
    keptSessions: () => (blocker ? [blocker] : []),
    openDashboardCount: () => 0,
    hasTerminalKeeper: () => true,
    isIdleRestartAllowed: () => true,
    getUpdateJournal: lane.getJournal,
    noteRestartRequested: () => {},
    broadcastControlFlushed: async () => {},
    requestRestart: async () => { restartCount += 1; },
    now: () => nowMs,
    log: { log: () => {}, warn: () => {} },
  });
  assert.equal(idleFallthroughHandle.requestImmediateRestart(), 'waiting-for-idle');
  for (let tickIndex = 0; tickIndex < 84; tickIndex += 1) {
    nowMs += 15_000;
    context.mock.timers.tick(15_000);
    await settle();
  }
  assert.equal(restartCount, 0, 'waiting-for-idle must not fall through to 20-minute idle restart over a transitioning session');
  blocker = null;
  nowMs += 15_000;
  context.mock.timers.tick(15_000);
  await settle();
  assert.equal(restartCount, 1);
  idleFallthroughHandle.stop();

  let flushBlocker: ReturnType<typeof createFakeRestartSession> | null = null;
  let flushRelease: () => void = () => {};
  let toctouRestarts = 0;
  let toctouNoted = 0;
  let shouldRejectNextRestart = true;
  let simulatedJournal: { state: string; waiting: unknown } = { state: 'staged', waiting: null };
  const toctouHandle = startBackendIdleRestart({
    allLiveSessions: () => (flushBlocker ? [keptSession, flushBlocker] : [keptSession]),
    keptSessions: () => [keptSession],
    openDashboardCount: () => 1,
    hasTerminalKeeper: () => true,
    isIdleRestartAllowed: () => false,
    getUpdateJournal: () => simulatedJournal,
    noteRestartRequested: () => { toctouNoted += 1; },
    broadcastControlFlushed: () => new Promise<void>((resolve) => {
      flushRelease = resolve;
    }),
    requestRestart: async () => {
      if (shouldRejectNextRestart) {
        shouldRejectNextRestart = false;
        throw new Error('transient restart failure');
      }
      toctouRestarts += 1;
    },
    log: { log: () => {}, warn: () => {} },
  });
  assert.equal(toctouHandle.requestImmediateRestart(), 'restarting');
  flushBlocker = createFakeRestartSession({ state: STATES.DORMANT, hasLivePty: false, ephemeral: true });
  flushRelease();
  await settle();
  assert.equal(toctouRestarts, 0, 'TOCTOU blocker arriving during flush must abort restart');
  assert.equal(toctouNoted, 0);
  assert.equal(toctouHandle.isImmediateRestartPending(), true);

  simulatedJournal = { state: 'running', waiting: { toVersion: '2.0.0' } };
  context.mock.timers.tick(15_000);
  await settle();
  assert.equal(toctouHandle.isImmediateRestartPending(), true, 'superseding download over staged update must not disarm pending restart');
  assert.equal(toctouRestarts, 0);

  simulatedJournal = { state: 'staged', waiting: null };
  flushBlocker = null;
  context.mock.timers.tick(15_000);
  flushRelease();
  await settle();
  assert.equal(toctouRestarts, 0);
  assert.equal(toctouHandle.requestImmediateRestart(), 'restarting', 'rejected requestRestart must clear isRestarting for retry');
  flushRelease();
  await settle();
  assert.equal(toctouRestarts, 1);
  toctouHandle.stop();

  const previousConfig = process.env.GLIMMERVOID_CONFIG;
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ checkForUpdates: false, projects: [], repoRoots: [] }));
  let server: http.Server | null = null;
  let backend: ReturnType<typeof createBackend> | null = null;
  try {
    process.env.GLIMMERVOID_CONFIG = configPath;
    server = http.createServer();
    backend = createBackend(server, { staticDir: null });
    server.on('request', backend.app);
    await listenOnLoopback(server);
    assert.equal(backend.requestKeeperSafeRestart(), 'not-ready');
  } finally {
    if (backend) await settleBackendShutdown(backend);
    if (server) {
      server.closeAllConnections();
      await closeServer(server);
    }
    if (previousConfig === undefined) delete process.env.GLIMMERVOID_CONFIG;
    if (previousConfig !== undefined) process.env.GLIMMERVOID_CONFIG = previousConfig;
  }
}

async function verifyKeeperSafeImmediateRestart(context: test.TestContext): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-keeper-restart-'));
  const lane = createDiskBackedUpdateLane(root);
  const broadcasts: string[] = [];
  let restartCount = 0;
  const keptSession = createFakeRestartSession();
  let blocker = createFakeRestartSession({ isSandboxed: true });
  let includeBlockerInKept = true;
  let hasTerminalKeeper = true;
  const idleRestart = startBackendIdleRestart({
    allLiveSessions: () => [keptSession, blocker],
    keptSessions: () => (includeBlockerInKept ? [keptSession, blocker] : [keptSession]),
    openDashboardCount: () => 1,
    hasTerminalKeeper: () => hasTerminalKeeper,
    isIdleRestartAllowed: () => false,
    getUpdateJournal: lane.getJournal,
    noteRestartRequested: () => lane.noteRestartRequested(),
    broadcastControlFlushed: async (message) => { broadcasts.push(message.type); },
    requestRestart: async () => { restartCount += 1; },
    log: { log: () => {}, warn: () => {} },
  });
  try {
    const beforeStage: ImmediateRestartOutcome = idleRestart.requestImmediateRestart();
    assert.equal(beforeStage, 'not-ready');
    assert.equal((await lane.applyUpdate()).ok, true);

    for (const scenario of [
      { session: createFakeRestartSession({ isSandboxed: true }), kept: true, keeper: true },
      { session: createFakeRestartSession({ ephemeral: true }), kept: true, keeper: true },
      { session: createFakeRestartSession({ state: STATES.DORMANT, hasLivePty: false, ephemeral: true }), kept: false, keeper: true },
      { session: createFakeRestartSession(), kept: false, keeper: true },
      { session: createFakeRestartSession({ state: STATES.DORMANT, hasLivePty: false, startPending: Promise.resolve() }), kept: true, keeper: true },
      { session: createFakeRestartSession({ teardownPending: true }), kept: true, keeper: true },
      { session: createFakeRestartSession({ canOutliveServer: false }), kept: true, keeper: true },
      { session: createFakeRestartSession(), kept: true, keeper: false },
    ]) {
      blocker = scenario.session;
      includeBlockerInKept = scenario.kept;
      hasTerminalKeeper = scenario.keeper;
      assert.equal(idleRestart.requestImmediateRestart(), 'waiting-for-idle');
      assert.equal(idleRestart.isImmediateRestartPending(), true);
      context.mock.timers.tick(15_000);
      await settle();
      assert.equal(restartCount, 0);
    }

    hasTerminalKeeper = true;
    includeBlockerInKept = false;
    blocker = createFakeRestartSession({ state: STATES.DONE, hasLivePty: false, canOutliveServer: false });
    context.mock.timers.tick(15_000);
    await settle();
    assert.equal(restartCount, 1);
    assert.equal(idleRestart.isImmediateRestartPending(), false);
    assert.deepEqual(broadcasts, ['restarting']);

    context.mock.timers.tick(15_000);
    await settle();
    assert.equal(restartCount, 1);

    await verifyImmediateRestartEdgeCases(context, lane, root);
  } finally {
    idleRestart.stop();
    await lane.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('on Windows an update overwrites a copy of each running program, and a failed one puts the running programs back', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-windows-'));
  const installDirectory = path.join(root, 'bin');
  fs.mkdirSync(installDirectory, { recursive: true });
  const executablePath = path.join(installDirectory, 'glimmervoid.exe');
  const relayPath = path.join(installDirectory, 'glimmervoid-relay.exe');
  const updaterPath = path.join(installDirectory, 'glimmervoid-update.exe');
  fs.writeFileSync(executablePath, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  fs.writeFileSync(relayPath, 'relay 1.0.0');
  const runningInodes = [executablePath, relayPath].map((programPath) => fs.statSync(programPath).ino);
  const writeUpdater = (exitCode: number) => fs.writeFileSync(updaterPath, `#!/bin/sh\nprintf '#!/bin/sh\\necho 2.0.0\\n' > glimmervoid.exe\nprintf 'relay 2.0.0' > glimmervoid-relay.exe\nexit ${exitCode}\n`, { mode: 0o755 });
  const lane = createUpdateApplyLane({
    gitWorkspace: { fetchOrigin: refuseGit, mergeFastForwardTo: refuseGit, probeWorktreeDirty: refuseGit, removeWorktreeByPath: refuseGit, resetKeepTo: refuseGit, stageDetachedWorktree: refuseGit },
    packageRoot: path.join(root, 'snapshot'),
    journalPath: path.join(root, 'update-journal.json'),
    getUpdateStatus: () => ({ ...checkedStatus('2.0.0'), platform: 'win32', journalSummary: null, applyRefusal: null }),
    getUpdateChannel: () => 'release',
    broadcastControl: () => {},
    logger: { log: () => {}, warn: () => {} },
    platform: 'win32',
    standaloneExecutablePath: executablePath,
  });
  try {
    writeUpdater(1);
    assert.equal((await lane.applyUpdate()).ok, false);
    assert.deepEqual([executablePath, relayPath].map((programPath) => fs.statSync(programPath).ino), runningInodes);
    assert.equal(fs.readFileSync(relayPath, 'utf8'), 'relay 1.0.0');

    writeUpdater(0);
    const staged = await lane.applyUpdate();
    assert.equal(staged.ok, true, staged.message);
    assert.equal(fs.readFileSync(relayPath, 'utf8'), 'relay 2.0.0');
    const setAsideInodes = fs.readdirSync(installDirectory).filter((fileName) => fileName.includes('.running-')).map((fileName) => fs.statSync(path.join(installDirectory, fileName)).ino);
    assert.deepEqual(setAsideInodes.toSorted(), runningInodes.toSorted());

    lane.startAfterListening({ listening: true, once: () => {}, removeListener: () => {} });
    await lane.whenIdle();
    assert.deepEqual(fs.readdirSync(installDirectory).toSorted(), ['glimmervoid-relay.exe', 'glimmervoid-update.exe', 'glimmervoid.exe']);
  } finally {
    await lane.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
