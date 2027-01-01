import './helpers/isolate-home.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

import {
  LINKED_HOME_HEADER,
  MACHINE_LINK_PROTOCOL_VERSION,
  MACHINE_UPDATE_BINARY_PLAN_ROUTE,
  MACHINE_UPDATE_BINARY_UPLOAD_ROUTE,
  MACHINE_UPDATE_RELEASE_ROUTE,
  MACHINE_UPDATE_ROUTE,
  MachineEntry,
} from '../shared/contracts/machines.ts';
import type { MachineFeedFrame, MachineView } from '../shared/contracts/machines.ts';
import { STATES } from '../shared/states.ts';
import type { SessionState } from '../shared/states.ts';
import { DEFAULT_TIMER_FNS } from '../shared/timer-deps.ts';
import type { TimerHandle } from '../shared/timer-deps.ts';
import { createBackendUpdateCheck } from '../server/backend/backend-update.ts';
import type { UpdateStatus } from '../server/backend/backend-update.ts';
import { shippedProgramFileNames } from '../server/core/runtime-paths.ts';
import { startBackendIdleRestart } from '../server/idle-restart-wiring.ts';
import { createAnswerHome } from '../server/machines/linked-home-requests.ts';
import { decideMachineProxy, machineFramePath } from '../server/machines/core/machine-proxy-core.ts';
import { cookieHeaderOf } from '../server/machines/machine-client.ts';
import { createMachineUpdateSync } from '../server/machines/machine-update-sync.ts';
import { mountMachineUpdateRoutes, sha256OfFile } from '../server/machines/update-routes.ts';
import type { MachineUpdatePort } from '../server/machines/update-routes.ts';
import { createUpdateApplyLane } from '../server/update-apply.ts';
import { closeServer, listenOnLoopback } from './helpers/http-server.ts';
import { waitFor } from './helpers/wait-for.ts';

const PEER_COOKIE = 'device-1.secret-token-value';
const HOME_ID = '11111111-1111-4111-8111-111111111111';

async function refuseGit(): Promise<never> {
  throw new Error('binary update test must not invoke git');
}

function makeUpdateStatus(latest: string, isAvailable: boolean, current = '1.0.0'): UpdateStatus {
  return {
    updateAvailable: isAvailable, current, latest, currentSha: null, latestSha: null, releaseUrl: null,
    command: 'glimmervoid-update', flavor: 'binary', channel: 'release', reason: null, deprecation: null,
    installedBranch: null, upstream: null, isTreeClean: null, lastCheckAt: 0, platform: process.platform, journalSummary: null, applyRefusal: null,
  };
}

function makeFakeSession(overrides: { state?: SessionState; isSandboxed?: boolean; ephemeral?: boolean } = {}) {
  return {
    state: overrides.state ?? STATES.RUNNING, hasBackgroundWork: false, hasLivePty: true,
    isSandboxed: overrides.isSandboxed ?? false, ephemeral: overrides.ephemeral ?? false,
    _startPending: null, _teardownPending: () => false, _terminal: () => ({ canOutliveServer: () => true }),
  };
}

function writeBinarySet(binDir: string, options: { version: string; relayText: string; fnoxText: string; executableBody?: string }) {
  fs.mkdirSync(binDir, { recursive: true });
  const [mainName, relayName, fnoxName] = shippedProgramFileNames(process.platform);
  const executablePath = path.join(binDir, mainName);
  const scriptBody = options.executableBody ?? `#!/bin/sh\necho ${options.version}\n`;
  fs.writeFileSync(executablePath, scriptBody, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, relayName), options.relayText, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, fnoxName), options.fnoxText, { mode: 0o755 });
  return { executablePath, mainName, relayName, fnoxName };
}

function createFakeRegistry(entry: MachineEntry) {
  const events = new EventEmitter<{ change: [view: MachineView, frame: MachineFeedFrame | null]; removed: [machineId: string] }>();
  let views: MachineView[] = [];
  return {
    events,
    homeId: () => HOME_ID,
    list: () => views,
    emitView(view: MachineView) {
      views = [view];
      events.emit('change', view, null);
    },
    entry,
  };
}

function viewOf(entry: MachineEntry, overrides: { protocol: number; minProtocol?: number; build: string; state?: MachineView['state']; reason?: MachineView['reason'] }): MachineView {
  return {
    entry, state: overrides.state ?? 'connected', reason: overrides.reason ?? null,
    info: { protocol: overrides.protocol, ...(overrides.minProtocol === undefined ? {} : { minProtocol: overrides.minProtocol }), name: entry.name, build: overrides.build, liveSessionCount: 1, memoryAvailableMb: 4096, nextSessionWakeAt: null },
    sessions: [], isPartial: false, problem: null, failedSleep: null,
  };
}

function createTestUpdateHarness(root: string, options: {
  initialVersion: string; releaseLatest: string; isReleaseAvailable: boolean;
  isBackgroundDownloadOn?: boolean; executableDir?: string; updaterBody?: string;
}) {
  fs.mkdirSync(root, { recursive: true });
  const binDir = options.executableDir ?? path.join(root, 'bin');
  const versionFile = path.join(root, 'version.txt');
  fs.writeFileSync(versionFile, options.initialVersion);
  const files = writeBinarySet(binDir, {
    version: options.initialVersion,
    relayText: `relay-${options.initialVersion}`,
    fnoxText: 'shared-fnox-bytes',
    executableBody: `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`,
  });
  let isReleaseAvailable = options.isReleaseAvailable;
  let releaseLatest = options.releaseLatest;
  let checkCount = 0;
  let applyCount = 0;
  let restartCount = 0;
  let isBlockerActive = false;
  const nextReleaseFile = path.join(root, 'next-release.txt');
  fs.writeFileSync(nextReleaseFile, releaseLatest);
  fs.writeFileSync(
    path.join(binDir, 'glimmervoid-update'),
    options.updaterBody ?? `#!/bin/sh\ncp ${JSON.stringify(nextReleaseFile)} ${JSON.stringify(versionFile)}\n`,
    { mode: 0o755 },
  );
  const lane = createUpdateApplyLane({
    gitWorkspace: { fetchOrigin: refuseGit, mergeFastForwardTo: refuseGit, probeWorktreeDirty: refuseGit, removeWorktreeByPath: refuseGit, resetKeepTo: refuseGit, stageDetachedWorktree: refuseGit },
    packageRoot: path.join(root, 'snapshot'),
    journalPath: path.join(root, 'update-journal.json'),
    getUpdateStatus: () => makeUpdateStatus(releaseLatest, isReleaseAvailable, options.initialVersion),
    getUpdateChannel: () => 'release',
    broadcastControl: () => {},
    logger: { log: () => {}, warn: () => {} },
    platform: process.platform,
    standaloneExecutablePath: files.executablePath,
  });
  lane.startAfterListening({ listening: true, once: () => {}, removeListener: () => {} });
  const updateCheck = createBackendUpdateCheck({
    config: { checkForUpdates: true, updateChannel: 'release' },
    currentVersion: options.initialVersion,
    platform: process.platform,
    checkForUpdate: async () => {
      checkCount += 1;
      return makeUpdateStatus(releaseLatest, isReleaseAvailable, options.initialVersion);
    },
    getUpdateJournal: lane.getJournal,
    isRestartRequested: lane.isRestartRequested,
    getBinaryUpdaterPath: () => path.join(binDir, 'glimmervoid-update'),
    probeBinaryUpdater: lane.probeBinaryUpdater,
    broadcastControl: () => {},
    logger: { log: () => {} },
    ...(options.isBackgroundDownloadOn ? { downloadUpdate: () => { applyCount += 1; return lane.applyUpdate(); } } : {}),
  });
  const keptSession = makeFakeSession();
  const blockerSession = makeFakeSession({ isSandboxed: true });
  const idleRestart = startBackendIdleRestart({
    allLiveSessions: () => (isBlockerActive ? [keptSession, blockerSession] : [keptSession]),
    keptSessions: () => [keptSession],
    openDashboardCount: () => 1,
    hasTerminalKeeper: () => true,
    isIdleRestartAllowed: () => false,
    getUpdateJournal: lane.getJournal,
    noteRestartRequested: () => lane.noteRestartRequested(),
    broadcastControlFlushed: async () => {},
    requestRestart: async () => { restartCount += 1; },
    log: { log: () => {}, warn: () => {} },
  });
  const port: MachineUpdatePort = {
    checkNow: updateCheck.checkNow,
    applyUpdate: async () => {
      applyCount += 1;
      return lane.applyUpdate();
    },
    installStagedBinaries: lane.installStagedBinaries,
    standaloneExecutablePath: lane.standaloneExecutablePath,
    isStandaloneBinaryInstall: lane.isStandaloneBinaryInstall,
    isAutoSelfUpdateAllowed: lane.isStandaloneBinaryInstall,
    whenIdle: lane.whenIdle,
    getUpdateStatus: updateCheck.getStatus,
    getUpdateJournal: lane.getJournal,
    requestKeeperSafeRestart: idleRestart.requestImmediateRestart,
  };
  return {
    binDir, files, lane, idleRestart, port,
    setReleaseAvailable(isNextAvailable: boolean, nextLatest = releaseLatest) {
      isReleaseAvailable = isNextAvailable;
      releaseLatest = nextLatest;
      fs.writeFileSync(nextReleaseFile, releaseLatest);
    },
    setBlockerActive(isNextBlocked: boolean) { isBlockerActive = isNextBlocked; },
    counts: () => ({ checkCount, applyCount, restartCount }),
    stop: async () => {
      updateCheck.stop();
      idleRestart.stop();
      await lane.stop();
    },
  };
}

async function startPeerUpdateServer(options: {
  update: () => MachineUpdatePort;
  currentVersion?: string;
  isRemoteRequest?: () => boolean;
  onPut?: (fileName: string) => void;
  uploadIdleTimeoutMs?: number;
  uploadMaxDurationMs?: number;
}) {
  const app = express();
  app.use((request, _response, next) => {
    if (request.method === 'PUT' && request.path.startsWith(`${MACHINE_UPDATE_ROUTE}/binary/`)) {
      const fileName = request.path.split('/').at(-1) ?? '';
      options.onPut?.(fileName);
    }
    next();
  });
  const isRemoteRequest = options.isRemoteRequest ?? (() => true);
  const deviceIdOf = (request: http.IncomingMessage) => (request.headers.cookie === cookieHeaderOf(PEER_COOKIE) ? 'device-1' : null);
  const answerHome = createAnswerHome({ isRemoteRequest, deviceIdOf });
  const routes = mountMachineUpdateRoutes(app, {
    answerHome, isRemoteRequest, deviceIdOf, update: options.update, currentVersion: options.currentVersion,
    diskHeadroomMarginBytes: 0, uploadIdleTimeoutMs: options.uploadIdleTimeoutMs, uploadMaxDurationMs: options.uploadMaxDurationMs, log: { log: () => {}, warn: () => {} },
  });
  const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000 }, app);
  const port = await listenOnLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    stop: async () => { routes.stop(); server.closeAllConnections(); await closeServer(server); },
  };
}

test('main self-updates immediately when a linked machine is newer, avoids looping when no release exists, and waits for unkept sessions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-self-update-sync-'));
  const harness = createTestUpdateHarness(root, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false, isBackgroundDownloadOn: true });
  const entry = MachineEntry.parse({ id: 'pop-os', name: 'pop-os', url: 'http://127.0.0.1:1' });
  const registry = createFakeRegistry(entry);
  let nowMs = 1_000;
  const notices: string[] = [];
  const sync = createMachineUpdateSync({
    registry,
    readDeviceCookie: async () => PEER_COOKIE,
    ownBuild: '1.0.0+aaaa1111',
    ownVersion: '1.0.0',
    now: () => nowMs,
    update: () => harness.port,
    onNoticeChanged: (machineId) => { notices.push(sync.noticeOf(machineId)?.state ?? 'cleared'); },
    log: { log: () => {}, warn: () => {} },
  });
  try {
    const aheadPeer = viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '1.0.0+bbbb2222' });
    registry.emitView(aheadPeer);
    await waitFor(() => harness.counts().checkCount === 1 && sync.noticeOf('pop-os')?.state === 'idle', 'no-release check settles to idle');
    assert.equal(harness.counts().applyCount, 0);

    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '9.9.9+rotated1' }));
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: 18, build: '1.0.0+matched' }));
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '9.9.9+rotated2' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.counts().checkCount, 1, 'rotating build or protocol toggles must not bypass the 15-minute cooldown');

    nowMs += 15 * 60_000 + 1;
    harness.setBlockerActive(true);
    harness.setReleaseAvailable(true, '2.0.0');
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '2.0.0+cccc3333' }));
    await waitFor(() => sync.noticeOf('pop-os')?.state === 'waiting-for-idle', 'production background-download path stages and waits for unkept session');
    assert.equal(harness.counts().restartCount, 0);
    assert.ok(notices.includes('syncing') && notices.includes('waiting-for-idle'));

    harness.setBlockerActive(false);
    assert.equal(harness.idleRestart.requestImmediateRestart(), 'restarting');
    await waitFor(() => harness.counts().restartCount === 1, 'keeper-safe restart runs once blocker clears');
  } finally {
    sync.stop();
    await harness.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a machine that linked back is never updated from here and never updates this one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-link-back-update-sync-'));
  const harness = createTestUpdateHarness(root, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true });
  const entry = MachineEntry.parse({ id: 'main', name: 'main', url: 'http://127.0.0.1:1' });
  const registry = createFakeRegistry(entry);
  const credentialReads: string[] = [];
  const notices: string[] = [];
  const sync = createMachineUpdateSync({
    registry,
    isLinkBack: (machineId) => machineId === 'main',
    readDeviceCookie: async (machineId) => { credentialReads.push(machineId); return PEER_COOKIE; },
    ownBuild: '1.0.0+aaaa1111',
    ownVersion: '1.0.0',
    update: () => harness.port,
    onNoticeChanged: (machineId) => { notices.push(machineId); },
    log: { log: () => {}, warn: () => {} },
  });
  try {
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '2.0.0+ahead' }));
    registry.emitView(viewOf(entry, { protocol: MACHINE_LINK_PROTOCOL_VERSION - 1, minProtocol: 18, build: '0.9.0+behind' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.counts().checkCount, 0);
    assert.deepEqual([credentialReads, notices], [[], []]);
  } finally {
    sync.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('main triggers peer release update over the paired link and falls back to SHA-256 delta binary push skipping unchanged fnox', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-peer-sync-'));
  const peerReleaseRoot = path.join(root, 'peer-release');
  const peerBinaryRoot = path.join(root, 'peer-binary');
  const mainBinDir = path.join(root, 'main-bin');
  const mainFiles = writeBinarySet(mainBinDir, { version: '2.0.0', relayText: 'relay-2.0.0-new', fnoxText: 'shared-fnox-bytes' });

  const peerRelease = createTestUpdateHarness(peerReleaseRoot, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true, isBackgroundDownloadOn: true });
  const peerBinary = createTestUpdateHarness(peerBinaryRoot, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true, updaterBody: '#!/bin/sh\nexit 0\n' });
  const uploadedFileNames: string[] = [];
  const releaseServer = await startPeerUpdateServer({ update: () => peerRelease.port });
  const binaryServer = await startPeerUpdateServer({ update: () => peerBinary.port, onPut: (name) => uploadedFileNames.push(name) });
  const unsupportedServer = http.createServer(express());
  const unsupportedPort = await listenOnLoopback(unsupportedServer);

  const releaseEntry = MachineEntry.parse({ id: 'peer-rel', name: 'peer-rel', url: releaseServer.url });
  const binaryEntry = MachineEntry.parse({ id: 'peer-bin', name: 'peer-bin', url: binaryServer.url });
  const unsupportedEntry = MachineEntry.parse({ id: 'peer-404', name: 'peer-404', url: `http://127.0.0.1:${unsupportedPort}` });
  const registry = createFakeRegistry(releaseEntry);
  const sync = createMachineUpdateSync({
    registry,
    readDeviceCookie: async () => PEER_COOKIE,
    ownBuild: '2.0.0+aaaa1111',
    ownVersion: '2.0.0',
    update: () => ({
      ...peerRelease.port,
      standaloneExecutablePath: () => mainFiles.executablePath,
      isStandaloneBinaryInstall: () => true,
    }),
    onNoticeChanged: () => {},
    log: { log: () => {}, warn: () => {} },
  });
  try {
    registry.emitView(viewOf(releaseEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+11110000', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('peer-rel')?.state === 'restarting', 'peer release update joins background download and restarts');
    await waitFor(() => peerRelease.counts().restartCount === 1, 'peer release server restarted');

    peerBinary.setBlockerActive(true);
    registry.emitView(viewOf(binaryEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+22220000', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('peer-bin')?.state === 'waiting-for-idle', 'release-binaries-pending falls back to binary push and waits for unkept session');
    assert.deepEqual(uploadedFileNames.toSorted(), [mainFiles.mainName, mainFiles.relayName].toSorted(), 'unchanged glimmervoid-fnox must be skipped by SHA-256 delta');
    assert.equal(peerBinary.counts().restartCount, 0);
    assert.equal(fs.readFileSync(path.join(peerBinary.binDir, mainFiles.relayName), 'utf8'), 'relay-2.0.0-new');
    assert.equal(fs.readdirSync(peerBinary.binDir).filter((name) => name.startsWith('.glimmervoid-incoming-')).length, 0);

    peerBinary.setBlockerActive(false);
    assert.equal(peerBinary.idleRestart.requestImmediateRestart(), 'restarting');
    await waitFor(() => peerBinary.counts().restartCount === 1, 'peer binary server restarts once blocker clears');

    registry.emitView(viewOf(binaryEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: 18, build: '2.0.0+aaaa1111' }));
    assert.equal(sync.noticeOf('peer-bin'), null, 'matching protocol clears update notice');

    registry.emitView(viewOf(unsupportedEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+33330000', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('peer-404')?.state === 'idle', 'HTTP 404 from peer settles cleanly to idle instead of failed');
  } finally {
    sync.stop();
    unsupportedServer.closeAllConnections();
    await closeServer(unsupportedServer);
    await releaseServer.stop();
    await binaryServer.stop();
    await peerRelease.stop();
    await peerBinary.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('update routes enforce pairing, remote listener, allowlist, platform/arch, SHA-256, version rollback, and browser frame proxy refusal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-security-'));
  const harness = createTestUpdateHarness(root, { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false });
  let isRemote = true;
  const server = await startPeerUpdateServer({ update: () => harness.port, isRemoteRequest: () => isRemote });
  const headers = { cookie: cookieHeaderOf(PEER_COOKIE), 'content-type': 'application/json', [LINKED_HOME_HEADER]: HOME_ID };
  const [mainName, relayName] = shippedProgramFileNames(process.platform);
  const originalMain = fs.readFileSync(path.join(harness.binDir, mainName), 'utf8');
  const originalRelay = fs.readFileSync(path.join(harness.binDir, relayName), 'utf8');
  try {
    const secret = crypto.randomBytes(32);
    const framePrefix = machineFramePath(secret, 'pop-os', { kind: 'local' }).slice(0, -1);
    for (const blockedPath of ['/machine-link/update/release', '/machine-link/update/binary/plan', '/%6dachine-link/update/release']) {
      const decision = decideMachineProxy(
        { url: `${framePrefix}${blockedPath}`, listener: 'local', isOwner: true, isUpgrade: false, fetchMode: 'cors', fetchDest: 'empty' },
        { secretOf: () => secret, isDeviceTrusted: () => true },
      );
      assert.deepEqual(decision, { action: 'refuse' }, `browser frame proxy must refuse ${blockedPath}`);
    }

    const unauthenticated = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/release`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(unauthenticated.status, 404);

    isRemote = false;
    const onLocalListener = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/release`, { method: 'POST', headers, body: '{}' });
    assert.equal(onLocalListener.status, 404);
    isRemote = true;

    const wrongArch = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: 'nonexistent-arch', targetVersion: '2.0.0', files: [{ fileName: mainName, sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
    });
    assert.equal((await wrongArch.json() as { outcome: string }).outcome, 'ineligible');

    const nonSemverTarget = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0+canary', files: [{ fileName: mainName, sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
    });
    assert.equal(nonSemverTarget.status, 400, 'non-semver targetVersion must fail closed');

    const forwardCompatRelease = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/release`, {
      method: 'POST', headers,
      body: JSON.stringify({ requestedVersion: '3.0.0', futureOptionalField: true }),
    }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
    assert.equal(forwardCompatRelease.outcome, 'no-release', 'additive request fields and mismatched requestedVersion must be tolerated cleanly');

    const cellarHarness = createTestUpdateHarness(path.join(root, 'homebrew'), {
      initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false,
      executableDir: path.join(root, 'homebrew', 'Cellar', 'glimmervoid', '1.0.0', 'bin'),
    });
    const cellarServer = await startPeerUpdateServer({ update: () => cellarHarness.port });
    try {
      const cellarPlan = await fetch(`${cellarServer.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
        method: 'POST', headers,
        body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: mainName, sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
      }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
      assert.equal(cellarPlan.outcome, 'ineligible', 'Homebrew Cellar install must refuse binary push');
    } finally {
      await cellarServer.stop();
      await cellarHarness.stop();
    }

    const evilName = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: '../evil', sizeBytes: 10, sha256: 'a'.repeat(64) }] }),
    });
    assert.equal(evilName.status, 400);

    const brokenBinDir = path.join(root, 'broken-bin');
    writeBinarySet(brokenBinDir, { version: '2.0.0', relayText: 'relay-broken', fnoxText: 'shared-fnox-bytes', executableBody: '#!/bin/sh\nexit 1\n' });
    const brokenMainPath = path.join(brokenBinDir, mainName);
    const brokenRelayPath = path.join(brokenBinDir, relayName);
    const planReply = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/plan`, {
      method: 'POST', headers,
      body: JSON.stringify({
        platform: process.platform, arch: process.arch, targetVersion: '2.0.0',
        files: [
          { fileName: mainName, sizeBytes: fs.statSync(brokenMainPath).size, sha256: await sha256OfFile(brokenMainPath) },
          { fileName: relayName, sizeBytes: fs.statSync(brokenRelayPath).size, sha256: await sha256OfFile(brokenRelayPath) },
        ],
      }),
    }).then((response) => response.json() as Promise<{ ok: true; sessionId: string; neededFiles: string[] }>);
    assert.equal(planReply.ok, true);

    const corruptPut = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/${planReply.sessionId}/${mainName}`, {
      method: 'PUT',
      headers: { cookie: cookieHeaderOf(PEER_COOKIE), [LINKED_HOME_HEADER]: HOME_ID, 'content-type': 'application/octet-stream' },
      body: 'tampered-bytes',
    });
    assert.equal(corruptPut.status, 400);

    for (const [fileName, filePath] of [[mainName, brokenMainPath], [relayName, brokenRelayPath]] as const) {
      const uploadReply = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/${planReply.sessionId}/${fileName}`, {
        method: 'PUT',
        headers: { cookie: cookieHeaderOf(PEER_COOKIE), [LINKED_HOME_HEADER]: HOME_ID, 'content-type': 'application/octet-stream' },
        body: fs.readFileSync(filePath),
      });
      assert.equal(uploadReply.status, 200);
    }

    const commitReply = await fetch(`${server.url}${MACHINE_UPDATE_ROUTE}/binary/${planReply.sessionId}/commit`, {
      method: 'POST', headers, body: JSON.stringify({ targetVersion: '2.0.0' }),
    }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
    assert.equal(commitReply.ok, false);
    assert.equal(commitReply.outcome, 'failed');
    assert.equal(harness.counts().restartCount, 0);
    assert.equal(fs.readFileSync(path.join(harness.binDir, mainName), 'utf8'), originalMain, 'failed --version smoke check must roll back main binary');
    assert.equal(fs.readFileSync(path.join(harness.binDir, relayName), 'utf8'), originalRelay, 'failed --version smoke check must roll back relay binary');
    assert.equal(fs.readdirSync(harness.binDir).filter((name) => name.startsWith('.glimmervoid-incoming-')).length, 0);
  } finally {
    await server.stop();
    await harness.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('failure recovery: stalled and trickled PUTs time out on requestTimeout:0, over-cap clears receivedNames, downgrade and overshoot are refused, restart timeout and flips recover, and self-update handles bursts and opaque builds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glimmervoid-update-failure-recovery-'));
  const routeHarness = createTestUpdateHarness(path.join(root, 'routes'), { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: false });
  const server = await startPeerUpdateServer({ update: () => routeHarness.port, currentVersion: '1.0.0', uploadIdleTimeoutMs: 100, uploadMaxDurationMs: 240 });
  const newerPeerHarness = createTestUpdateHarness(path.join(root, 'newer-peer'), { initialVersion: '3.0.0', releaseLatest: '3.0.0', isReleaseAvailable: false });
  const newerPeerServer = await startPeerUpdateServer({ update: () => newerPeerHarness.port, currentVersion: '3.0.0' });
  const overshootHarness = createTestUpdateHarness(path.join(root, 'overshoot'), { initialVersion: '1.0.0', releaseLatest: '3.0.0', isReleaseAvailable: true });
  await overshootHarness.port.checkNow();
  assert.equal((await overshootHarness.port.applyUpdate()).ok, true);
  const overshootServer = await startPeerUpdateServer({ update: () => overshootHarness.port, currentVersion: '1.0.0' });
  const headers = { cookie: cookieHeaderOf(PEER_COOKIE), 'content-type': 'application/json', [LINKED_HOME_HEADER]: HOME_ID };
  const [, relayName] = shippedProgramFileNames(process.platform);
  const payload = Buffer.from('good-relay-bytes');
  const payloadHash = crypto.createHash('sha256').update(payload).digest('hex');

  let releaseCalls = 0;
  let binaryPlanCalls = 0;
  const pendingFlip: { release: (() => void) | null } = { release: null };
  const peerServer = http.createServer((request, response) => {
    if (request.url === MACHINE_UPDATE_BINARY_PLAN_ROUTE) {
      binaryPlanCalls += 1;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, outcome: 'ineligible', detail: 'unexpected fallback' }));
      return;
    }
    if (request.url === MACHINE_UPDATE_RELEASE_ROUTE) {
      releaseCalls += 1;
      if (releaseCalls <= 3) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, outcome: 'restarting', detail: null }));
        return;
      }
      pendingFlip.release = () => {
        if (!response.writableEnded && !response.destroyed) {
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, outcome: 'no-release', detail: null }));
        }
      };
      return;
    }
    response.writeHead(404).end();
  });
  const peerPort = await listenOnLoopback(peerServer);
  const selfHarness = createTestUpdateHarness(path.join(root, 'self'), { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true });
  const burstHarness = createTestUpdateHarness(path.join(root, 'burst'), { initialVersion: '1.0.0', releaseLatest: '2.0.0', isReleaseAvailable: true });
  let nowMs = 10_000;
  const scheduledTimers = new Map<TimerHandle, { at: number; callback: () => void; isCleared: boolean }>();
  const stuckEntry = MachineEntry.parse({ id: 'stuck-peer', name: 'stuck-peer', url: `http://127.0.0.1:${peerPort}` });
  const aheadEntry = MachineEntry.parse({ id: 'ahead-1', name: 'ahead-1', url: 'http://127.0.0.1:1' });
  const opaqueEntry = MachineEntry.parse({ id: 'opaque-1', name: 'opaque-1', url: 'http://127.0.0.1:2' });
  const flipEntry = MachineEntry.parse({ id: 'flip-peer', name: 'flip-peer', url: `http://127.0.0.1:${peerPort}` });
  const viewsById = new Map<string, MachineView>();
  const registryEvents = new EventEmitter<{ change: [view: MachineView, frame: MachineFeedFrame | null]; removed: [machineId: string] }>();
  const emitView = (view: MachineView) => { viewsById.set(view.entry.id, view); registryEvents.emit('change', view, null); };
  const sync = createMachineUpdateSync({
    registry: { events: registryEvents, homeId: () => HOME_ID, list: () => [...viewsById.values()] },
    readDeviceCookie: async () => PEER_COOKIE,
    ownBuild: '2.0.0+new',
    ownVersion: '2.0.0',
    now: () => nowMs,
    setTimeoutFn: (callback, delayMs) => {
      const handle = DEFAULT_TIMER_FNS.setTimeoutFn(() => {}, 0);
      DEFAULT_TIMER_FNS.clearTimeoutFn(handle);
      scheduledTimers.set(handle, { at: nowMs + delayMs, callback, isCleared: false });
      return handle;
    },
    clearTimeoutFn: (handle) => {
      const matched = scheduledTimers.get(handle);
      if (matched) matched.isCleared = true;
    },
    update: () => selfHarness.port,
    onNoticeChanged: () => {},
    log: { log: () => {}, warn: () => {} },
  });

  const burstViews = new Map<string, MachineView>();
  const burstEvents = new EventEmitter<{ change: [view: MachineView, frame: MachineFeedFrame | null]; removed: [machineId: string] }>();
  const emitBurst = (view: MachineView) => { burstViews.set(view.entry.id, view); burstEvents.emit('change', view, null); };
  const burstSync = createMachineUpdateSync({
    registry: { events: burstEvents, homeId: () => HOME_ID, list: () => [...burstViews.values()] },
    readDeviceCookie: async () => PEER_COOKIE,
    ownBuild: '1.0.0+old',
    ownVersion: '1.0.0',
    now: () => nowMs,
    update: () => burstHarness.port,
    onNoticeChanged: () => {},
    log: { log: () => {}, warn: () => {} },
  });

  let stalledSocket: net.Socket | null = null;
  let trickleSocket: net.Socket | null = null;
  let trickleTimer: TimerHandle | null = null;
  try {
    const stalledPlan = await fetch(`${server.url}${MACHINE_UPDATE_BINARY_PLAN_ROUTE}`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: relayName, sizeBytes: 1024, sha256: 'a'.repeat(64) }] }),
    }).then((response) => response.json() as Promise<{ ok: true; sessionId: string }>);
    stalledSocket = net.connect(server.port, '127.0.0.1');
    await new Promise<void>((resolve) => stalledSocket?.once('connect', resolve));
    const timeoutReply = new Promise<string>((resolve) => {
      let received = '';
      stalledSocket?.on('data', (chunk) => { received += chunk.toString('utf8'); });
      stalledSocket?.once('close', () => resolve(received));
    });
    stalledSocket.write(
      `PUT ${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${stalledPlan.sessionId}/${relayName} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${server.port}\r\nCookie: ${cookieHeaderOf(PEER_COOKIE)}\r\n` +
      `${LINKED_HOME_HEADER}: ${HOME_ID}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1024\r\n\r\npartial`,
    );
    const stalledReplyText = await timeoutReply;
    assert.match(stalledReplyText, /^HTTP\/1\.1 408 /, 'stalled PUT on requestTimeout:0 server must time out with 408 and close socket');
    assert.match(stalledReplyText, /\r\nConnection: close\r\n/i);
    await waitFor(() => fs.readdirSync(routeHarness.binDir).filter((name) => name.startsWith('.glimmervoid-incoming-')).length === 0, 'stalled PUT cleans incoming dir');

    const tricklePlan = await fetch(`${server.url}${MACHINE_UPDATE_BINARY_PLAN_ROUTE}`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: relayName, sizeBytes: 1024, sha256: 'a'.repeat(64) }] }),
    }).then((response) => response.json() as Promise<{ ok: true; sessionId: string }>);
    trickleSocket = net.connect(server.port, '127.0.0.1');
    await new Promise<void>((resolve) => trickleSocket?.once('connect', resolve));
    const trickleReply = new Promise<string>((resolve) => {
      let received = '';
      trickleSocket?.on('data', (chunk) => { received += chunk.toString('utf8'); });
      trickleSocket?.once('close', () => resolve(received));
    });
    trickleSocket.write(
      `PUT ${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${tricklePlan.sessionId}/${relayName} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${server.port}\r\nCookie: ${cookieHeaderOf(PEER_COOKIE)}\r\n` +
      `${LINKED_HOME_HEADER}: ${HOME_ID}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1024\r\n\r\n`,
    );
    const dripByte = () => {
      if (!trickleSocket || trickleSocket.destroyed) return;
      trickleSocket.write('x');
      trickleTimer = DEFAULT_TIMER_FNS.setTimeoutFn(dripByte, 35);
    };
    dripByte();
    const trickleReplyText = await trickleReply;
    if (trickleTimer !== null) DEFAULT_TIMER_FNS.clearTimeoutFn(trickleTimer);
    trickleTimer = null;
    assert.match(trickleReplyText, /^HTTP\/1\.1 408 /, '1-byte trickle exceeding uploadMaxDurationMs must time out with 408');
    await waitFor(() => fs.readdirSync(routeHarness.binDir).filter((name) => name.startsWith('.glimmervoid-incoming-')).length === 0, 'trickle PUT cleans incoming dir');

    const downgradePlan = await fetch(`${newerPeerServer.url}${MACHINE_UPDATE_BINARY_PLAN_ROUTE}`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: relayName, sizeBytes: payload.length, sha256: payloadHash }] }),
    }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string; detail: string | null }>);
    assert.equal(downgradePlan.ok, false);
    assert.equal(downgradePlan.outcome, 'ineligible', 'peer must refuse binary downgrade below its running version');

    const overshootReply = await fetch(`${overshootServer.url}${MACHINE_UPDATE_RELEASE_ROUTE}`, {
      method: 'POST', headers,
      body: JSON.stringify({ requestedVersion: '2.0.0' }),
    }).then((response) => response.json() as Promise<{ ok: boolean; outcome: string }>);
    assert.equal(overshootReply.outcome, 'no-release', 'staged 3.0.0 must not overshoot an exact requestedVersion 2.0.0 peer release call');
    assert.equal(overshootHarness.counts().restartCount, 0);

    const overCapPlan = await fetch(`${server.url}${MACHINE_UPDATE_BINARY_PLAN_ROUTE}`, {
      method: 'POST', headers,
      body: JSON.stringify({ platform: process.platform, arch: process.arch, targetVersion: '2.0.0', files: [{ fileName: relayName, sizeBytes: payload.length, sha256: payloadHash }] }),
    }).then((response) => response.json() as Promise<{ ok: true; sessionId: string }>);
    assert.equal((await fetch(`${server.url}${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${overCapPlan.sessionId}/${relayName}`, { method: 'PUT', headers: { cookie: cookieHeaderOf(PEER_COOKIE), [LINKED_HOME_HEADER]: HOME_ID }, body: payload })).status, 200);
    assert.equal((await fetch(`${server.url}${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${overCapPlan.sessionId}/${relayName}`, { method: 'PUT', headers: { cookie: cookieHeaderOf(PEER_COOKIE), [LINKED_HOME_HEADER]: HOME_ID }, body: Buffer.alloc(payload.length + 64, 65) })).status, 413);
    assert.equal((await fetch(`${server.url}${MACHINE_UPDATE_BINARY_UPLOAD_ROUTE}/${overCapPlan.sessionId}/commit`, { method: 'POST', headers, body: JSON.stringify({ targetVersion: '2.0.0' }) })).status, 400);

    emitView(viewOf(stuckEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+old', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => sync.noticeOf('stuck-peer')?.state === 'restarting', 'peer enters restarting');
    const recoveryTimer = [...scheduledTimers.values()].find((entry) => !entry.isCleared);
    assert.ok(recoveryTimer);
    nowMs = recoveryTimer.at + 1;
    recoveryTimer.callback();
    assert.equal(sync.noticeOf('stuck-peer')?.state, 'failed');
    const retryTimer = [...scheduledTimers.values()].filter((entry) => !entry.isCleared && entry !== recoveryTimer).at(-1);
    assert.ok(retryTimer);
    nowMs = retryTimer.at + 1;
    retryTimer.callback();
    await waitFor(() => releaseCalls === 2 && sync.noticeOf('stuck-peer')?.state === 'restarting', 'restart timeout overwrites cooldown so scheduled retry executes');
    emitView(viewOf(stuckEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION, minProtocol: 18, build: '2.0.0+briefly-ok' }));
    emitView(viewOf(stuckEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+old', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => releaseCalls === 3, 'clearing restarting record must not leave orphaned Infinity cooldown');

    selfHarness.setBlockerActive(true);
    emitView(viewOf(aheadEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '2.0.0+ahead' }));
    await waitFor(() => sync.noticeOf('ahead-1')?.state === 'waiting-for-idle', 'self-update stages 2.0.0 and waits for idle');
    const checksAfterStage = selfHarness.counts().checkCount;
    selfHarness.setReleaseAvailable(true, '3.0.0');
    emitView(viewOf(aheadEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 2, minProtocol: 18, build: '3.0.0+newer' }));
    await waitFor(() => selfHarness.counts().checkCount > checksAfterStage && selfHarness.port.getUpdateJournal().toVersion === '3.0.0', 'same peer upgrading 2.0.0 to 3.0.0 while waiting-for-idle re-checks and stages 3.0.0');

    const checksBeforeOpaque = selfHarness.counts().checkCount;
    selfHarness.setReleaseAvailable(false, '3.0.0');
    emitView(viewOf(opaqueEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 3, minProtocol: 18, build: '3.0.0-rc-1+deadbeef' }));
    await waitFor(() => selfHarness.counts().checkCount === checksBeforeOpaque + 1 && sync.noticeOf('opaque-1')?.state === 'idle', 'unparseable or hyphenated peer build fails closed into checkNow');
    emitView(viewOf(opaqueEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 3, minProtocol: 18, build: '3.0.0-rc-1+deadbeef' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(selfHarness.counts().checkCount, checksBeforeOpaque + 1, 'opaque peer build stays bounded by finite cooldown');

    nowMs += 15 * 60_000 + 1;
    burstHarness.setBlockerActive(true);
    await burstHarness.port.checkNow();
    assert.equal((await burstHarness.port.applyUpdate()).ok, true);
    burstHarness.setReleaseAvailable(true, '3.0.0');
    const burstBefore = burstHarness.counts().checkCount;
    const burstPeerA = MachineEntry.parse({ id: 'burst-a', name: 'burst-a', url: 'http://127.0.0.1:3' });
    const burstPeerB = MachineEntry.parse({ id: 'burst-b', name: 'burst-b', url: 'http://127.0.0.1:4' });
    emitBurst(viewOf(burstPeerA, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '2.0.0+a' }));
    emitBurst(viewOf(burstPeerB, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 2, minProtocol: 18, build: '3.0.0+b' }));
    await waitFor(() => burstHarness.counts().checkCount > burstBefore && burstHarness.port.getUpdateJournal().toVersion === '3.0.0', 'concurrent 2.0.0 and 3.0.0 burst does not drop 3.0.0');

    emitView(viewOf(flipEntry, { protocol: 20, minProtocol: 18, build: '1.0.0+flip', state: 'incompatible', reason: { code: 'update-that-machine' } }));
    await waitFor(() => pendingFlip.release !== null, 'flip peer request is in flight');
    emitView(viewOf(flipEntry, { protocol: MACHINE_LINK_PROTOCOL_VERSION + 1, minProtocol: 18, build: '3.0.0+flipped' }));
    pendingFlip.release?.();
    await waitFor(() => sync.noticeOf('flip-peer')?.direction === 'update-this-machine' && sync.noticeOf('flip-peer')?.state === 'waiting-for-idle', 'flipped direction runs immediately and aborts stale peer run');
    assert.equal(binaryPlanCalls, 0, 'aborted direction-flipped peer release run must never fall back to binary push');
    assert.doesNotMatch(sync.noticeOf('flip-peer')?.detail ?? '', /Peer did not answer/);
  } finally {
    if (trickleTimer !== null) DEFAULT_TIMER_FNS.clearTimeoutFn(trickleTimer);
    stalledSocket?.destroy();
    trickleSocket?.destroy();
    sync.stop();
    burstSync.stop();
    peerServer.closeAllConnections();
    await closeServer(peerServer);
    await server.stop();
    await newerPeerServer.stop();
    await overshootServer.stop();
    await routeHarness.stop();
    await newerPeerHarness.stop();
    await overshootHarness.stop();
    await selfHarness.stop();
    await burstHarness.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
